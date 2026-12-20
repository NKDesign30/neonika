// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// Neonika Doctor service audit — the supervisor-neutral runtime model and the
// verdict rules.
//
// launchd and systemd describe the same facts in different words. Both
// parsers map onto `INeonServiceRuntime` so the rules below exist exactly
// once; the supervisor-specific modules only translate.

import type { TNeonDoctorState } from "./neonDoctor.js";

/** Automatic restarts from which a supervised job counts as crash-looping. */
export const NEON_SERVICE_CRASH_LOOP_WARN_RESTARTS = 5;
export const NEON_SERVICE_CRASH_LOOP_FAIL_RESTARTS = 50;
/**
 * A running process younger than this, after that many restarts, is still
 * inside the loop: launchd's default ThrottleInterval is 10 s, systemd's
 * RestartSec 100 ms, so a looping job never gets old.
 */
export const NEON_SERVICE_LOOP_WINDOW_SECONDS = 120;
/** Sustained restarts per hour of host uptime that flag a running job. */
export const NEON_SERVICE_RESTART_RATE_WARN_PER_HOUR = 6;
const SECONDS_PER_HOUR = 3_600;

/** Ceiling for one supervisor command; the audit deadline can cut it shorter. */
export const NEON_SERVICE_COMMAND_TIMEOUT_MS = 5_000;
/** Ceiling for the whole audit; past it the remaining commands are skipped. */
export const NEON_SERVICE_AUDIT_TIMEOUT_MS = 15_000;

/** SIGTERM is what a deliberate stop, reload or `kickstart -k` delivers. */
const SIGTERM = 15;
const SIGTERM_EXIT_CODE = 128 + SIGTERM;

export type TNeonServiceManager = "launchd" | "systemd";

/** `always`: KeepAlive=true / Restart=always; `conditional`: KeepAlive dict / Restart=on-*. */
export type TNeonServiceAutoRestart = "always" | "conditional" | "none";

export type TNeonServiceAuditReason =
  | "running"
  | "exited-cleanly"
  | "idle"
  | "disabled"
  | "not-loaded-optional"
  | "not-loaded"
  | "not-executable"
  | "crash-loop"
  | "restart-limit"
  | "failed"
  | "restart-pending"
  | "not-running"
  | "failed-last-run"
  | "inspection-failed";

/** 126 not executable, 127 not found; 203 is systemd's EXIT_EXEC. */
const NOT_EXECUTABLE_EXIT_CODES: Readonly<Record<TNeonServiceManager, ReadonlySet<number>>> = {
  launchd: new Set([126, 127]),
  systemd: new Set([126, 127, 203])
};

export interface INeonServiceExit {
  /** `abnormal`: the supervisor lost the exit (abandoned, failed reap, watchdogged); code is -1. */
  readonly kind: "exit" | "signal" | "abnormal";
  readonly code: number;
}

export interface INeonServiceRuntime {
  readonly manager: TNeonServiceManager;
  readonly name: string;
  readonly loaded: boolean;
  readonly disabled: boolean;
  readonly running: boolean;
  /** Supervisor state as reported: launchd `state`, systemd `ActiveState/SubState`. */
  readonly state: string;
  readonly pid: number | null;
  /** launchd only: how often the job was spawned since it was loaded. */
  readonly runs: number | null;
  /** Automatic restarts: launchd runs-1 for auto-restarting jobs, systemd NRestarts. */
  readonly restarts: number;
  readonly lastExit: INeonServiceExit | null;
  /** systemd `Result`; launchd has no equivalent. */
  readonly result: string | null;
  readonly autoRestart: TNeonServiceAutoRestart;
  /** RunAtLoad or KeepAlive (launchd), an enabled unit (systemd). */
  readonly startsAutomatically: boolean;
  /** KeepAlive=true (launchd), an enabled long-running unit (systemd). */
  readonly expectedRunning: boolean;
  readonly failedUnit: boolean;
  readonly restartPending: boolean;
  readonly restartLimitHit: boolean;
  /** Seconds the current process has been running; null when not running or unknown. */
  readonly processAgeSeconds: number | null;
  /** Restarts per hour of host uptime; a lower bound, since jobs can load after boot. */
  readonly restartsPerHour: number | null;
}

export interface INeonServiceAuditEntry extends INeonServiceRuntime {
  readonly verdict: TNeonDoctorState;
  readonly reason: TNeonServiceAuditReason;
  readonly summary: string;
}

export interface INeonServiceCommandResult {
  /** Null when the command could not be spawned, timed out or was skipped. */
  readonly exitCode: number | null;
  readonly stdout: string;
  /** `deadline`: not run at all because the audit budget was spent. */
  readonly failure: "spawn" | "timeout" | "deadline" | null;
}

export interface INeonServiceCommandOptions {
  readonly timeoutMs: number;
}

export type TNeonServiceCommandRunner = (
  file: string,
  args: readonly string[],
  options?: INeonServiceCommandOptions
) => Promise<INeonServiceCommandResult>;

export interface INeonServiceInspection {
  readonly entries: readonly INeonServiceAuditEntry[];
  /** Discovery failures, named by command and exit code only. */
  readonly errors: readonly string[];
}

/** Decide one service's verdict. Pure; the order of the rules is the contract. */
export function classifyNeonServiceRuntime(runtime: INeonServiceRuntime): INeonServiceAuditEntry {
  const judge = (
    verdict: TNeonDoctorState,
    reason: TNeonServiceAuditReason,
    summary: string
  ): INeonServiceAuditEntry => ({ ...runtime, verdict, reason, summary });

  if (!runtime.loaded) {
    if (runtime.disabled) {
      return judge("pass", "disabled", "Disabled on purpose; not loaded.");
    }

    if (!runtime.startsAutomatically) {
      return judge("pass", "not-loaded-optional", "Not loaded; does not start automatically.");
    }

    return judge("warn", "not-loaded", "Not loaded although it is set to start automatically.");
  }

  const lastExit = runtime.lastExit;
  const exitLabel = lastExit ? formatNeonServiceExit(lastExit) : "none";
  const errorExit = lastExit !== null && !isCleanExit(lastExit);

  if (runtime.restartLimitHit) {
    return judge(
      "fail",
      "restart-limit",
      `Restart limit hit after ${runtime.restarts} automatic restart(s); last exit ${exitLabel}.`
    );
  }

  // Only a supervisor that restarts on its own can loop. A clean last exit
  // means the restarts were deliberate (reload, kickstart); an unknown one —
  // systemd clears it once the new process runs — cannot clear the count.
  const restartsAfterFailures =
    runtime.autoRestart !== "none" &&
    (errorExit || lastExit === null) &&
    runtime.restarts >= NEON_SERVICE_CRASH_LOOP_WARN_RESTARTS;

  // A failed unit that should run has stopped looping because systemd gave up.
  // `Result` keeps the first failure (`exit-code`), not `start-limit-hit`, so
  // the failed state is the only sign; it is worse than a loop still trying.
  if (restartsAfterFailures && (!runtime.running || runtime.restartPending)) {
    return judge(
      runtime.restarts >= NEON_SERVICE_CRASH_LOOP_FAIL_RESTARTS || (runtime.failedUnit && runtime.expectedRunning)
        ? "fail"
        : "warn",
      "crash-loop",
      `Crash loop: down after ${runtime.restarts} automatic restarts, last exit ${exitLabel}.`
    );
  }

  // `runs` and NRestarts count over the whole lifetime. A job that is up again
  // is judged by its rate: a young process or many restarts per hour. Never
  // more than a warning — it is serving right now.
  if (restartsAfterFailures && runtime.running) {
    if (runtime.processAgeSeconds !== null && runtime.processAgeSeconds < NEON_SERVICE_LOOP_WINDOW_SECONDS) {
      return judge(
        "warn",
        "crash-loop",
        `Restarting repeatedly: ${runtime.restarts} automatic restarts, current process up ${runtime.processAgeSeconds} s, last exit ${exitLabel}.`
      );
    }

    if (runtime.restartsPerHour !== null && runtime.restartsPerHour >= NEON_SERVICE_RESTART_RATE_WARN_PER_HOUR) {
      return judge(
        "warn",
        "crash-loop",
        `Restarting repeatedly: ${runtime.restarts} automatic restarts, ${runtime.restartsPerHour} per hour of uptime, last exit ${exitLabel}.`
      );
    }
  }

  if (!runtime.running && lastExit !== null && isNotExecutable(runtime.manager, lastExit)) {
    return judge(
      runtime.startsAutomatically ? "fail" : "warn",
      "not-executable",
      `Program could not be executed or found: last exit ${exitLabel}.`
    );
  }

  if (runtime.failedUnit) {
    return judge(
      runtime.expectedRunning ? "fail" : "warn",
      "failed",
      `Unit failed (${runtime.result ?? "unknown result"}); last exit ${exitLabel}.`
    );
  }

  if (runtime.restartPending) {
    return judge("warn", "restart-pending", `Waiting for an automatic restart; last exit ${exitLabel}.`);
  }

  if (runtime.running) {
    return judge(
      "pass",
      "running",
      runtime.restarts > 0
        ? `Running; ${runtime.restarts} automatic restart(s), last exit ${exitLabel}.`
        : "Running."
    );
  }

  if (runtime.disabled) {
    return judge("pass", "disabled", "Disabled on purpose; loaded but not running.");
  }

  if (runtime.expectedRunning) {
    return judge("warn", "not-running", `Expected to run but stopped; last exit ${exitLabel}.`);
  }

  if (errorExit) {
    return judge("warn", "failed-last-run", `Last run failed: exit ${exitLabel}.`);
  }

  if (lastExit === null) {
    return judge("pass", "idle", "Loaded; has not run yet.");
  }

  return judge("pass", "exited-cleanly", "Last run exited cleanly.");
}

export function formatNeonServiceExit(exit: INeonServiceExit): string {
  switch (exit.kind) {
    case "exit":
      return String(exit.code);
    case "signal":
      return `signal ${exit.code}`;
    case "abnormal":
      return "abnormal";
  }
}

/** An entry for a service whose state could not be read; never a pass. */
export function inspectionFailedNeonServiceEntry(
  manager: TNeonServiceManager,
  name: string,
  reason: string
): INeonServiceAuditEntry {
  return {
    manager,
    name,
    loaded: true,
    disabled: false,
    running: false,
    state: "unknown",
    pid: null,
    runs: null,
    restarts: 0,
    lastExit: null,
    result: null,
    autoRestart: "none",
    startsAutomatically: false,
    expectedRunning: false,
    failedUnit: false,
    restartPending: false,
    restartLimitHit: false,
    processAgeSeconds: null,
    restartsPerHour: null,
    verdict: "warn",
    reason: "inspection-failed",
    summary: `Could not inspect: ${reason}.`
  };
}

/** Leak-safe: names the command and how it ended, never its output. */
export function describeNeonServiceCommandFailure(command: string, result: INeonServiceCommandResult): string {
  if (result.failure === "timeout") {
    return `${command} timed out`;
  }

  if (result.failure === "deadline") {
    return `${command} skipped: audit deadline reached`;
  }

  if (result.failure === "spawn") {
    return `${command} could not be started`;
  }

  return `${command} exited ${result.exitCode ?? "unknown"}`;
}

/** Restarts per hour of host uptime, rounded to two places; null without a usable uptime. */
export function computeNeonServiceRestartRate(restarts: number, hostUptimeSeconds: number | null): number | null {
  if (hostUptimeSeconds === null || !Number.isFinite(hostUptimeSeconds) || hostUptimeSeconds <= 0) {
    return null;
  }

  // Under an hour of uptime the rate would extrapolate a handful of restarts.
  const hours = Math.max(hostUptimeSeconds / SECONDS_PER_HOUR, 1);

  return Math.round((restarts / hours) * 100) / 100;
}

export function parseNeonServiceNonNegativeInteger(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) {
    return null;
  }

  const parsed = Number(value);

  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function parseNeonServicePositiveInteger(value: string | undefined): number | null {
  const parsed = parseNeonServiceNonNegativeInteger(value);

  return parsed !== null && parsed > 0 ? parsed : null;
}

function isCleanExit(exit: INeonServiceExit): boolean {
  return (
    (exit.kind === "exit" && (exit.code === 0 || exit.code === SIGTERM_EXIT_CODE)) ||
    (exit.kind === "signal" && exit.code === SIGTERM)
  );
}

function isNotExecutable(manager: TNeonServiceManager, exit: INeonServiceExit): boolean {
  return exit.kind === "exit" && NOT_EXECUTABLE_EXIT_CODES[manager].has(exit.code);
}
