// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// Neonika Doctor — read-only audit of the host service supervisor.
//
// The heartbeat check only sees daemons that write a heartbeat file. A
// LaunchAgent that cannot even exec its program (exit 126) or a runtime that
// the supervisor respawned a thousand times never writes one, so the doctor
// stayed green. This audit asks the supervisor itself about the services
// Neonika installs: launchd on macOS, the systemd user manager on Linux. The
// caller names them (see serviceAuditTargets.ts); nothing is discovered by
// prefix. It only reads; it never loads, unloads, kickstarts, restarts or edits
// a job. Command failures are reported by command and exit code, never with
// captured output, and no file paths are emitted.

import { execFile, type ExecFileException } from "node:child_process";
import { homedir, uptime } from "node:os";
import { join } from "node:path";

import type { INeonDoctorCheck, TNeonDoctorState } from "./neonDoctor.js";
import { inspectNeonLaunchdServices } from "./serviceAuditLaunchd.js";
import {
  formatNeonServiceExit,
  NEON_SERVICE_AUDIT_TIMEOUT_MS,
  NEON_SERVICE_COMMAND_TIMEOUT_MS,
  NEON_SERVICE_CRASH_LOOP_FAIL_RESTARTS,
  NEON_SERVICE_CRASH_LOOP_WARN_RESTARTS,
  type INeonServiceAuditEntry,
  type INeonServiceInspection,
  type TNeonServiceCommandRunner,
  type TNeonServiceManager
} from "./serviceAuditRuntime.js";
import { inspectNeonSystemdServices } from "./serviceAuditSystemd.js";

const COMMAND_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const DOCTOR_DETAIL_LIMIT = 20;
const CHILD_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const VERDICT_RANK: Readonly<Record<TNeonDoctorState, number>> = { fail: 0, warn: 1, pass: 2 };

export interface INeonServiceAuditTotals {
  readonly pass: number;
  readonly warn: number;
  readonly fail: number;
}

/** The services to audit and why a name may be a fallback. */
export interface INeonServiceAuditTargets {
  /** launchd labels on macOS, user units on Linux. */
  readonly services: readonly string[];
  /** Leak-safe reasons a target fell back to its default name. */
  readonly errors: readonly string[];
}

export interface INeonServiceAuditSnapshot {
  readonly generatedAt: string;
  readonly platform: string;
  readonly manager: TNeonServiceManager | "unsupported";
  readonly state: TNeonDoctorState;
  readonly totals: INeonServiceAuditTotals;
  /** Every service the audit asked about. */
  readonly targets: readonly string[];
  /** Targets the supervisor does not know: neither loaded nor defined. */
  readonly notInstalled: readonly string[];
  readonly thresholds: {
    readonly crashLoopWarnRestarts: number;
    readonly crashLoopFailRestarts: number;
  };
  readonly services: readonly INeonServiceAuditEntry[];
  /** Discovery failures, named by command and exit code only. */
  readonly errors: readonly string[];
  /** True when the audit deadline stopped commands; some services are then unjudged. */
  readonly partial: boolean;
}

export interface ICreateNeonServiceAuditOptions {
  readonly targets: INeonServiceAuditTargets;
  readonly now?: () => Date;
  readonly platform?: NodeJS.Platform;
  /** launchd GUI domain owner; defaults to the current user. */
  readonly uid?: number;
  /** Defaults to ~/Library/LaunchAgents. */
  readonly launchAgentsDir?: string;
  /** Injected by tests; production spawns the supervisor CLIs with a timeout. */
  readonly runner?: TNeonServiceCommandRunner;
  /** Host uptime for restart rates; defaults to os.uptime(). */
  readonly hostUptimeSeconds?: number;
  /** Budget for the whole audit; defaults to NEON_SERVICE_AUDIT_TIMEOUT_MS. */
  readonly auditTimeoutMs?: number;
}

interface IDeadlineRunner {
  readonly runner: TNeonServiceCommandRunner;
  /** Commands skipped or cut short because the audit budget ran out. */
  readonly stopped: () => number;
}

/**
 * The children get no caller environment, only a fixed search path and
 * locale. On Linux `systemctl --user` finds its manager through
 * XDG_RUNTIME_DIR and fails without it, so that one variable is passed on,
 * or derived from the uid the way pam_systemd sets it.
 */
export function resolveNeonServiceAuditChildEnv(
  platform: NodeJS.Platform | string,
  env: Readonly<Record<string, string | undefined>>,
  uid: number | undefined
): Readonly<Record<string, string>> {
  const base = { PATH: CHILD_PATH, LC_ALL: "C" };

  if (platform !== "linux") {
    return base;
  }

  const runtimeDir = env["XDG_RUNTIME_DIR"]?.trim() || (uid === undefined ? undefined : `/run/user/${uid}`);

  return runtimeDir ? { ...base, XDG_RUNTIME_DIR: runtimeDir } : base;
}

function createNeonServiceCommandRunner(childEnv: Readonly<Record<string, string>>): TNeonServiceCommandRunner {
  return (file, args, options) =>
    new Promise((resolve) => {
      execFile(
        file,
        [...args],
        {
          encoding: "utf8",
          env: childEnv,
          maxBuffer: COMMAND_MAX_BUFFER_BYTES,
          timeout: options?.timeoutMs ?? NEON_SERVICE_COMMAND_TIMEOUT_MS,
          windowsHide: true
        },
        (error: ExecFileException | null, stdout: string) => {
          if (!error) {
            resolve({ exitCode: 0, stdout, failure: null });
            return;
          }

          if (typeof error.code === "number") {
            resolve({ exitCode: error.code, stdout, failure: null });
            return;
          }

          resolve({ exitCode: null, stdout: "", failure: error.killed ? "timeout" : "spawn" });
        }
      );
    });
}

export async function createNeonServiceAuditSnapshot(
  options: ICreateNeonServiceAuditOptions
): Promise<INeonServiceAuditSnapshot> {
  const platform = options.platform ?? process.platform;
  const now = options.now?.() ?? new Date();
  const budgetMs = options.auditTimeoutMs ?? NEON_SERVICE_AUDIT_TIMEOUT_MS;
  const runner =
    options.runner ??
    createNeonServiceCommandRunner(resolveNeonServiceAuditChildEnv(platform, process.env, options.uid ?? process.getuid?.()));
  const deadline = createDeadlineRunner(runner, budgetMs);
  const { manager, inspection } = await inspectPlatform(platform, now, deadline.runner, options);
  const stopped = deadline.stopped();
  const targets = [...new Set(options.targets.services)];
  const found = new Set(inspection.entries.map((entry) => entry.name));

  return assembleSnapshot(now.toISOString(), platform, manager, {
    entries: inspection.entries,
    targets,
    // Absence is only claimed when the supervisor answered every question.
    notInstalled:
      manager === "unsupported" || inspection.errors.length > 0 ? [] : targets.filter((target) => !found.has(target)),
    errors: [
      ...options.targets.errors,
      ...inspection.errors,
      ...(stopped > 0
        ? [`audit deadline of ${budgetMs} ms reached; ${stopped} command(s) skipped or cut short, result is partial`]
        : [])
    ],
    partial: stopped > 0
  });
}

async function inspectPlatform(
  platform: NodeJS.Platform,
  now: Date,
  runner: TNeonServiceCommandRunner,
  options: ICreateNeonServiceAuditOptions
): Promise<{ readonly manager: TNeonServiceManager | "unsupported"; readonly inspection: INeonServiceInspection }> {
  const hostUptimeSeconds = options.hostUptimeSeconds ?? uptime();

  if (platform === "darwin") {
    const uid = options.uid ?? process.getuid?.();

    if (uid === undefined) {
      return { manager: "launchd", inspection: { entries: [], errors: ["launchd: current uid unavailable"] } };
    }

    const launchAgentsDir = options.launchAgentsDir ?? join(homedir(), "Library", "LaunchAgents");

    return {
      manager: "launchd",
      inspection: await inspectNeonLaunchdServices({
        runner,
        uid,
        labels: options.targets.services,
        launchAgentsDir,
        hostUptimeSeconds
      })
    };
  }

  if (platform === "linux") {
    return {
      manager: "systemd",
      inspection: await inspectNeonSystemdServices({
        runner,
        units: options.targets.services,
        nowMs: now.getTime(),
        hostUptimeSeconds
      })
    };
  }

  return { manager: "unsupported", inspection: { entries: [], errors: [] } };
}

/**
 * Bound the whole audit, not just each command: every command gets at most
 * the remaining budget, and once it is spent the rest are skipped. Those
 * services surface as inspection failures, so the result stays honest.
 * Uses the wall clock, not the injected `now`, because it bounds real time.
 */
function createDeadlineRunner(runner: TNeonServiceCommandRunner, budgetMs: number): IDeadlineRunner {
  const deadlineAt = Date.now() + budgetMs;
  let stopped = 0;

  return {
    runner: async (file, args) => {
      const remainingMs = deadlineAt - Date.now();

      if (remainingMs <= 0) {
        stopped += 1;
        return { exitCode: null, stdout: "", failure: "deadline" };
      }

      const timeoutMs = Math.min(NEON_SERVICE_COMMAND_TIMEOUT_MS, remainingMs);
      const result = await runner(file, args, { timeoutMs });

      if (result.failure === "timeout" && timeoutMs < NEON_SERVICE_COMMAND_TIMEOUT_MS) {
        stopped += 1;
      }

      return result;
    },
    stopped: () => stopped
  };
}

export function renderNeonServiceAuditReport(snapshot: INeonServiceAuditSnapshot): string {
  const flagged = sortFlagged(snapshot.services);
  const lines = [
    `Neonika Service Audit: ${snapshot.state}`,
    `Manager: ${snapshot.manager} (${snapshot.platform}), ${snapshot.services.length} service(s)`,
    ...(snapshot.targets.length > 0 ? [`Audited: ${snapshot.targets.join(", ")}`] : []),
    `Totals: pass=${snapshot.totals.pass} warn=${snapshot.totals.warn} fail=${snapshot.totals.fail}`,
    `Crash loop: warn>=${snapshot.thresholds.crashLoopWarnRestarts} fail>=${snapshot.thresholds.crashLoopFailRestarts} automatic restarts`,
    ...flagged.map((entry) => `${entry.verdict.toUpperCase()} ${entry.name}: ${entry.summary} [${entry.state}]`),
    ...snapshot.errors.map((error) => `ERROR ${error}`),
    ...(snapshot.notInstalled.length > 0 ? [`Not installed: ${snapshot.notInstalled.join(", ")}`] : [])
  ];

  if (snapshot.manager === "unsupported") {
    lines.push(`Service audit is not supported on ${snapshot.platform}.`);
  } else if (snapshot.services.length === 0 && snapshot.errors.length === 0) {
    lines.push("None of the audited services is installed.");
  } else if (flagged.length === 0 && snapshot.errors.length === 0) {
    lines.push("All services healthy.");
  }

  return lines.join("\n");
}

export function buildNeonServiceAuditDoctorCheck(snapshot: INeonServiceAuditSnapshot): INeonDoctorCheck {
  const flagged = sortFlagged(snapshot.services);
  const count = snapshot.services.length;
  const summary =
    snapshot.manager === "unsupported"
      ? `Service audit not supported on ${snapshot.platform}.`
      : flagged.length === 0 && snapshot.errors.length === 0
        ? count === 0
          ? `None of ${snapshot.targets.length} ${snapshot.manager} service(s) installed.`
          : `${count} ${snapshot.manager} service(s) healthy.`
        : `${snapshot.totals.fail} failing, ${snapshot.totals.warn} warning across ${count} ${snapshot.manager} service(s).`;

  return {
    id: "service-audit",
    label: "Service Audit",
    state: snapshot.state,
    summary,
    details: [
      ...flagged
        .slice(0, DOCTOR_DETAIL_LIMIT)
        .map(
          (entry) =>
            `${entry.verdict} ${entry.name}: ${entry.reason} state=${entry.state} restarts=${entry.restarts} lastExit=${entry.lastExit ? formatNeonServiceExit(entry.lastExit) : "none"}`
        ),
      ...(flagged.length > DOCTOR_DETAIL_LIMIT ? [`more=${flagged.length - DOCTOR_DETAIL_LIMIT}`] : []),
      ...snapshot.errors.map((error) => `error=${error}`),
      ...(snapshot.notInstalled.length > 0 ? [`notInstalled=${snapshot.notInstalled.join(",")}`] : []),
      `crashLoopRestarts=warn>=${snapshot.thresholds.crashLoopWarnRestarts} fail>=${snapshot.thresholds.crashLoopFailRestarts}`
    ]
  };
}

function assembleSnapshot(
  generatedAt: string,
  platform: string,
  manager: TNeonServiceManager | "unsupported",
  inspection: INeonServiceInspection & {
    readonly targets: readonly string[];
    readonly notInstalled: readonly string[];
    readonly partial: boolean;
  }
): INeonServiceAuditSnapshot {
  const totals = {
    pass: inspection.entries.filter((entry) => entry.verdict === "pass").length,
    warn: inspection.entries.filter((entry) => entry.verdict === "warn").length,
    fail: inspection.entries.filter((entry) => entry.verdict === "fail").length
  };
  // An audit that could not look is not a clean one.
  const state: TNeonDoctorState =
    totals.fail > 0 ? "fail" : totals.warn > 0 || inspection.errors.length > 0 ? "warn" : "pass";

  return {
    generatedAt,
    platform,
    manager,
    state,
    totals,
    targets: inspection.targets,
    notInstalled: inspection.notInstalled,
    thresholds: {
      crashLoopWarnRestarts: NEON_SERVICE_CRASH_LOOP_WARN_RESTARTS,
      crashLoopFailRestarts: NEON_SERVICE_CRASH_LOOP_FAIL_RESTARTS
    },
    services: inspection.entries,
    errors: inspection.errors,
    partial: inspection.partial
  };
}

function sortFlagged(entries: readonly INeonServiceAuditEntry[]): readonly INeonServiceAuditEntry[] {
  return entries
    .filter((entry) => entry.verdict !== "pass")
    .sort((left, right) => VERDICT_RANK[left.verdict] - VERDICT_RANK[right.verdict] || left.name.localeCompare(right.name));
}
