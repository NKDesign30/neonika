// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import {
  buildNeonServiceAuditDoctorCheck,
  classifyNeonServiceRuntime,
  createNeonDoctorSnapshot,
  createNeonServiceAuditSnapshot,
  parseLaunchctlDisabled,
  parseSystemdUnit,
  renderNeonDoctorExplainReport,
  renderNeonServiceAuditReport,
  resolveNeonServiceAuditChildEnv,
  renderNeonNodeRunnerServicePlist,
  resolveNeonNodeRunnerServicePaths,
  resolveNeonServiceAuditTargets,
  type INeonServiceAuditEntry,
  type INeonServiceAuditSnapshot,
  type INeonServiceAuditTargets,
  type INeonServiceCommandResult,
  type INeonServiceRuntime,
  type TNeonServiceCommandRunner
} from "../src/index.js";
import {
  LAUNCHCTL_LIST,
  LAUNCHCTL_PRINT_DISABLED,
  LAUNCHCTL_PRINT_IDLE,
  LAUNCHCTL_PRINT_LOOP,
  LAUNCHCTL_PRINT_MAINTENANCE,
  LAUNCHCTL_PRINT_PERIODIC,
  LAUNCHCTL_PRINT_RUNTIME,
  LAUNCHCTL_PRINT_TUNNEL,
  LAUNCHCTL_PRINT_WORKER,
  LAUNCHD_FIXTURE_LABELS,
  MAC_UPTIME_SECONDS,
  PLIST_BOOTED_OUT_RESIDENT,
  PLIST_FOREIGN_LABEL,
  PLIST_LEGACY_FILE_NAME,
  PLIST_PARKED,
  PLIST_RENAMED_TUNNEL,
  PLIST_RETIRED,
  PS_ELAPSED,
  SERVICE_AUDIT_CANARY,
  SYSTEMCTL_USER_LIST_UNIT_FILES,
  SYSTEMCTL_USER_LIST_UNITS,
  SYSTEMCTL_USER_SHOW,
  SYSTEMD_FIXTURE_UNITS,
  SYSTEMD_UNIT_DISABLED_STOPPED,
  SYSTEMD_UNIT_RUNTIME_AUTO_RESTART,
  SYSTEMD_UNIT_START_LIMIT,
  USER_MANAGER_NOW_MS,
  USER_MANAGER_UPTIME_SECONDS
} from "./fixtures/service-audit-fixtures.js";

const UID = 501;
const NOW = () => new Date("2026-11-08T12:00:00.000Z");
const ok = (stdout: string): INeonServiceCommandResult => ({ exitCode: 0, stdout, failure: null });
const exited = (exitCode: number): INeonServiceCommandResult => ({ exitCode, stdout: "", failure: null });
const targets = (services: readonly string[]): INeonServiceAuditTargets => ({ services, errors: [] });

/** Read-only supervisor verbs; anything else in a call log is a contract breach. */
const READ_ONLY_VERBS = new Set(["list", "print", "print-disabled", "-convert", "-o", "list-units", "list-unit-files", "show"]);
const PS_RUNNING_FIXTURES = "/bin/ps -o pid=,etime= -p 73492,65790,53968";
const SYSTEMD_UNITS_ARGS = SYSTEMD_FIXTURE_UNITS.join(" ");
const SYSTEMD_LIST_UNITS = `systemctl --user list-units --type=service --all --no-legend --plain --no-pager ${SYSTEMD_UNITS_ARGS}`;
const SYSTEMD_LIST_UNIT_FILES = `systemctl --user list-unit-files --type=service --no-legend --no-pager ${SYSTEMD_UNITS_ARGS}`;
const SYSTEMD_SHOW =
  `systemctl --user show --no-pager --timestamp=unix --property=Id,LoadState,UnitFileState,ActiveState,SubState,Result,NRestarts,ExecMainCode,ExecMainStatus,MainPID,Restart,Type,ExecMainStartTimestamp ${SYSTEMD_UNITS_ARGS}`;
const USER_MANAGER_CLOCK = { nowMs: USER_MANAGER_NOW_MS, hostUptimeSeconds: USER_MANAGER_UPTIME_SECONDS } as const;

interface IFakeRunner {
  readonly runner: TNeonServiceCommandRunner;
  readonly calls: string[][];
}

function fakeRunner(responses: Readonly<Record<string, INeonServiceCommandResult>>): IFakeRunner {
  const calls: string[][] = [];
  const runner: TNeonServiceCommandRunner = async (file, args) => {
    calls.push([file, ...args]);
    return responses[[file, ...args].join(" ")] ?? exited(113);
  };

  return { runner, calls };
}

/** The supervisor verb of a call, past the `--user` scope flag. */
function verb(call: readonly string[]): string {
  const args = call.slice(1);
  return (args[0] === "--user" ? args[1] : args[0]) ?? "";
}

const launchdResponses: Readonly<Record<string, INeonServiceCommandResult>> = {
  "/bin/launchctl list": ok(LAUNCHCTL_LIST),
  [`/bin/launchctl print-disabled gui/${UID}`]: ok(LAUNCHCTL_PRINT_DISABLED),
  [`/bin/launchctl print gui/${UID}/com.neonika.fixture-tunnel`]: ok(LAUNCHCTL_PRINT_TUNNEL),
  [`/bin/launchctl print gui/${UID}/com.neonika.fixture-maintenance`]: ok(LAUNCHCTL_PRINT_MAINTENANCE),
  [`/bin/launchctl print gui/${UID}/com.neonika.fixture-worker`]: ok(LAUNCHCTL_PRINT_WORKER),
  [`/bin/launchctl print gui/${UID}/com.neonika.runtime`]: ok(LAUNCHCTL_PRINT_RUNTIME),
  [`/bin/launchctl print gui/${UID}/com.neonika.fixture-periodic`]: ok(LAUNCHCTL_PRINT_PERIODIC),
  [`/bin/launchctl print gui/${UID}/com.neonika.fixture-idle`]: ok(LAUNCHCTL_PRINT_IDLE),
  [`/bin/launchctl print gui/${UID}/com.neonika.fixture-loop`]: ok(LAUNCHCTL_PRINT_LOOP),
  [PS_RUNNING_FIXTURES]: ok(PS_ELAPSED)
};
const launchdAudit = {
  now: NOW,
  platform: "darwin",
  uid: UID,
  hostUptimeSeconds: MAC_UPTIME_SECONDS,
  targets: targets(LAUNCHD_FIXTURE_LABELS)
} as const;
const userManagerResponses: Readonly<Record<string, INeonServiceCommandResult>> = {
  [SYSTEMD_LIST_UNITS]: ok(SYSTEMCTL_USER_LIST_UNITS),
  [SYSTEMD_LIST_UNIT_FILES]: ok(SYSTEMCTL_USER_LIST_UNIT_FILES),
  [SYSTEMD_SHOW]: ok(SYSTEMCTL_USER_SHOW)
};

async function withLaunchAgentsDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "neonika-service-audit-"));

  try {
    await writeFile(join(dir, "com.neonika.fixture-parked.plist"), PLIST_PARKED);
    await writeFile(join(dir, "com.neonika.fixture-retired.plist"), PLIST_RETIRED);
    await writeFile(join(dir, "com.neonika.fixture-resident.plist"), PLIST_BOOTED_OUT_RESIDENT);
    // Parked copies next to the real plist are not jobs.
    await writeFile(join(dir, "com.neonika.fixture-retired.plist.moved"), PLIST_RETIRED);
    await writeFile(join(dir, "com.neonika.fixture-dashboard.plist.bak-20260608"), PLIST_RETIRED);

    return await run(dir);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

function entry(snapshot: INeonServiceAuditSnapshot, name: string): INeonServiceAuditEntry {
  const found = snapshot.services.find((service) => service.name === name);
  assert.ok(found, `missing service ${name}`);
  return found;
}

function runtime(overrides: Partial<INeonServiceRuntime>): INeonServiceRuntime {
  return {
    manager: "launchd",
    name: "com.neonika.fixture",
    loaded: true,
    disabled: false,
    running: false,
    state: "not running",
    pid: null,
    runs: 1,
    restarts: 0,
    lastExit: { kind: "exit", code: 0 },
    result: null,
    autoRestart: "none",
    startsAutomatically: false,
    expectedRunning: false,
    failedUnit: false,
    restartPending: false,
    restartLimitHit: false,
    processAgeSeconds: null,
    restartsPerHour: null,
    ...overrides
  };
}

describe("Neonika service audit — launchd", () => {
  it("fails the real loop and the job that cannot exec, not a running job's lifetime restarts", async () => {
    await withLaunchAgentsDir(async (launchAgentsDir) => {
      const { runner, calls } = fakeRunner(launchdResponses);
      const snapshot = await createNeonServiceAuditSnapshot({ ...launchdAudit, launchAgentsDir, runner });

      // 1322 restarts in 39 days of sleep/wake reconnects, up 2 h 12 min: serving.
      const tunnel = entry(snapshot, "com.neonika.fixture-tunnel");
      assert.equal(tunnel.verdict, "pass");
      assert.equal(tunnel.reason, "running");
      assert.equal(tunnel.restarts, 1322);
      assert.equal(tunnel.runs, 1323);
      assert.equal(tunnel.pid, 73492);
      assert.equal(tunnel.autoRestart, "always");
      assert.equal(tunnel.processAgeSeconds, 7_920);
      assert.equal(tunnel.restartsPerHour, 1.42);
      assert.deepEqual(tunnel.lastExit, { kind: "exit", code: 255 });

      const loop = entry(snapshot, "com.neonika.fixture-loop");
      assert.equal(loop.verdict, "fail");
      assert.equal(loop.reason, "crash-loop");
      assert.equal(loop.restarts, 213);

      const maintenance = entry(snapshot, "com.neonika.fixture-maintenance");
      assert.equal(maintenance.verdict, "warn");
      assert.equal(maintenance.reason, "not-executable");
      assert.deepEqual(maintenance.lastExit, { kind: "exit", code: 126 });
      assert.equal(maintenance.runs, 39, "a root field inside a multi-line argument must not win");
      assert.equal(maintenance.startsAutomatically, false);

      const worker = entry(snapshot, "com.neonika.fixture-worker");
      assert.equal(worker.verdict, "pass");
      assert.equal(worker.restarts, 12);
      assert.equal(worker.processAgeSeconds, 844_436);

      const runtimeService = entry(snapshot, "com.neonika.runtime");
      assert.equal(runtimeService.verdict, "pass");
      assert.equal(runtimeService.autoRestart, "conditional");
      assert.equal(runtimeService.restarts, 3);

      const periodic = entry(snapshot, "com.neonika.fixture-periodic");
      assert.equal(periodic.verdict, "pass");
      assert.equal(periodic.reason, "exited-cleanly");
      assert.equal(periodic.restarts, 0, "schedule ticks of a periodic job are not restarts");

      assert.equal(entry(snapshot, "com.neonika.fixture-idle").reason, "idle");

      for (const name of ["com.neonika.fixture-parked", "com.neonika.fixture-retired"]) {
        const parked = entry(snapshot, name);
        assert.equal(parked.verdict, "pass");
        assert.equal(parked.reason, "disabled");
        assert.equal(parked.loaded, false);
      }

      const bootedOut = entry(snapshot, "com.neonika.fixture-resident");
      assert.equal(bootedOut.verdict, "warn");
      assert.equal(bootedOut.reason, "not-loaded");

      assert.equal(snapshot.manager, "launchd");
      assert.equal(snapshot.state, "fail");
      assert.deepEqual(snapshot.totals, { pass: 7, warn: 2, fail: 1 });
      assert.deepEqual(snapshot.errors, []);
      assert.deepEqual(snapshot.targets, [...LAUNCHD_FIXTURE_LABELS]);
      assert.deepEqual(snapshot.notInstalled, ["com.neonika.fixture-legacy"]);
      assert.ok(!snapshot.services.some((service) => service.name.startsWith("com.apple.")));
      assert.ok(!snapshot.services.some((service) => service.name === "com.neonika.fixture-unaudited"), "only audited labels");
      assert.ok(!snapshot.services.some((service) => service.name.includes(".plist")));

      for (const call of calls) {
        assert.ok(READ_ONLY_VERBS.has(verb(call)), `non-read-only call: ${call.join(" ")}`);
      }

      const report = renderNeonServiceAuditReport(snapshot);
      assert.match(report, /^Neonika Service Audit: fail$/m);
      assert.match(report, /^FAIL com\.neonika\.fixture-loop: Crash loop: down after 213 automatic restarts, last exit 1\. \[not running\]$/m);
      assert.doesNotMatch(report, /^\w+ com\.neonika\.fixture-tunnel:/m, "a serving job gets no flagged line");
      assert.match(report, /^WARN com\.neonika\.fixture-maintenance: Program could not be executed or found: last exit 126\./m);
      assert.doesNotMatch(report, /^\w+ com\.neonika\.fixture-(parked|retired):/m);
      assert.match(report, /^Audited: com\.neonika\.fixture-idle, .*com\.neonika\.runtime$/m);
      assert.match(report, /^Not installed: com\.neonika\.fixture-legacy$/m);
    });
  });

  it("never surfaces environment values, arguments or paths", async () => {
    await withLaunchAgentsDir(async (launchAgentsDir) => {
      const { runner } = fakeRunner(launchdResponses);
      const snapshot = await createNeonServiceAuditSnapshot({ ...launchdAudit, launchAgentsDir, runner });
      const serialized = [
        JSON.stringify(snapshot),
        renderNeonServiceAuditReport(snapshot),
        JSON.stringify(buildNeonServiceAuditDoctorCheck(snapshot))
      ].join("\n");

      assert.doesNotMatch(serialized, new RegExp(SERVICE_AUDIT_CANARY));
      assert.doesNotMatch(serialized, /NEONIKA_FIXTURE_TOKEN|\/Users\/|Cellar|relay\.example|=>/);
    });
  });

  it("keeps a running job with many restarts at a warning, from its age or its rate", async () => {
    await withLaunchAgentsDir(async (launchAgentsDir) => {
      const young = await createNeonServiceAuditSnapshot({
        ...launchdAudit,
        launchAgentsDir,
        runner: fakeRunner({ ...launchdResponses, [PS_RUNNING_FIXTURES]: ok("73492    00:41\n") }).runner
      });
      const busy = await createNeonServiceAuditSnapshot({
        ...launchdAudit,
        hostUptimeSeconds: 100 * 3_600,
        launchAgentsDir,
        runner: fakeRunner(launchdResponses).runner
      });
      const unknownAge = await createNeonServiceAuditSnapshot({
        ...launchdAudit,
        launchAgentsDir,
        runner: fakeRunner({ ...launchdResponses, [PS_RUNNING_FIXTURES]: exited(1) }).runner
      });

      const youngTunnel = entry(young, "com.neonika.fixture-tunnel");
      assert.equal(youngTunnel.verdict, "warn");
      assert.equal(youngTunnel.reason, "crash-loop");
      assert.match(youngTunnel.summary, /current process up 41 s/);

      const busyTunnel = entry(busy, "com.neonika.fixture-tunnel");
      assert.equal(busyTunnel.verdict, "warn");
      assert.equal(busyTunnel.restartsPerHour, 13.22);
      assert.match(busyTunnel.summary, /13\.22 per hour of uptime/);

      assert.equal(entry(unknownAge, "com.neonika.fixture-tunnel").verdict, "pass");
      assert.equal(entry(unknownAge, "com.neonika.fixture-tunnel").processAgeSeconds, null);
    });
  });

  it("names a plist by its Label, not by its file name", async () => {
    await withLaunchAgentsDir(async (launchAgentsDir) => {
      await writeFile(join(launchAgentsDir, "fixture-tunnel-renamed.plist"), PLIST_RENAMED_TUNNEL);
      await writeFile(join(launchAgentsDir, "legacy-name.plist"), PLIST_LEGACY_FILE_NAME);
      await writeFile(join(launchAgentsDir, "com.neonika.misnamed.plist"), PLIST_FOREIGN_LABEL);
      const snapshot = await createNeonServiceAuditSnapshot({
        ...launchdAudit,
        targets: targets([...LAUNCHD_FIXTURE_LABELS, "com.neonika.misnamed"]),
        launchAgentsDir,
        runner: fakeRunner(launchdResponses).runner
      });
      const names = snapshot.services.map((service) => service.name);

      assert.equal(names.filter((name) => name === "com.neonika.fixture-tunnel").length, 1);
      assert.equal(entry(snapshot, "com.neonika.fixture-tunnel").loaded, true, "the loaded job, not a phantom");
      assert.equal(entry(snapshot, "com.neonika.fixture-legacy").reason, "not-loaded-optional");
      assert.ok(!names.some((name) => /renamed|legacy-name|misnamed|com\.example/.test(name)));
      assert.equal(snapshot.services.length, 11);
      assert.deepEqual(snapshot.notInstalled, ["com.neonika.misnamed"], "a file name is not a label");
    });
  });

  it("reads binary plists through plutil and judges them like XML", async () => {
    const dir = await mkdtemp(join(tmpdir(), "neonika-service-audit-bplist-"));
    const plistPath = join(dir, "com.neonika.fixture-binary.plist");

    try {
      await writeFile(plistPath, Buffer.from("bplist00 fixture bytes"));
      const { runner, calls } = fakeRunner({
        "/bin/launchctl list": ok("PID\tStatus\tLabel\n"),
        [`/bin/launchctl print-disabled gui/${UID}`]: ok(""),
        [`/usr/bin/plutil -convert xml1 -o - ${plistPath}`]: ok(PLIST_BOOTED_OUT_RESIDENT)
      });
      const snapshot = await createNeonServiceAuditSnapshot({
        platform: "darwin",
        uid: UID,
        launchAgentsDir: dir,
        targets: targets(["com.neonika.fixture-resident"]),
        runner
      });

      // The converted XML declares com.neonika.fixture-resident; the file name does not count.
      assert.equal(entry(snapshot, "com.neonika.fixture-resident").reason, "not-loaded");
      assert.equal(snapshot.services.length, 1);
      assert.ok(calls.some((call) => call[0] === "/usr/bin/plutil"));
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  it("degrades to warn with a leak-safe error when launchctl cannot be asked", async () => {
    const absent = join(tmpdir(), "neonika-service-audit-absent");
    const failed = await createNeonServiceAuditSnapshot({
      platform: "darwin",
      uid: UID,
      launchAgentsDir: absent,
      targets: targets(["com.neonika.runtime"]),
      runner: fakeRunner({ "/bin/launchctl list": exited(1) }).runner
    });
    const timedOut = await createNeonServiceAuditSnapshot({
      platform: "darwin",
      uid: UID,
      launchAgentsDir: absent,
      targets: targets(["com.neonika.runtime"]),
      runner: async () => ({ exitCode: null, stdout: "", failure: "timeout" })
    });

    assert.equal(failed.state, "warn");
    assert.deepEqual(failed.errors, ["launchctl list exited 1"]);
    assert.deepEqual(failed.services, []);
    assert.equal(timedOut.state, "warn");
    assert.deepEqual(timedOut.errors, ["launchctl list timed out"]);
    assert.equal(timedOut.partial, false, "a slow command alone does not make the audit partial");
  });

  it("stops at the audit deadline and returns a partial result that says so", async () => {
    await withLaunchAgentsDir(async (launchAgentsDir) => {
      const { runner: fixtures } = fakeRunner(launchdResponses);
      const budgets: number[] = [];
      // Discovery answers at once; every print takes 30 ms against a 10 ms budget.
      const slowPrints: TNeonServiceCommandRunner = async (file, args, options) => {
        budgets.push(options?.timeoutMs ?? -1);

        if (args[0] === "print") {
          await new Promise((resolve) => setTimeout(resolve, 30));
        }

        return fixtures(file, args);
      };
      const snapshot = await createNeonServiceAuditSnapshot({
        ...launchdAudit,
        launchAgentsDir,
        runner: slowPrints,
        auditTimeoutMs: 10
      });
      const skipped = snapshot.services.filter((service) => /skipped: audit deadline reached/.test(service.summary));

      assert.equal(snapshot.partial, true);
      assert.equal(snapshot.state === "pass", false);
      assert.ok(snapshot.errors.some((error) => /^audit deadline of 10 ms reached; \d+ command\(s\) skipped or cut short, result is partial$/.test(error)));
      assert.ok(skipped.length >= 1, "at least one print never ran");
      assert.ok(skipped.every((service) => service.reason === "inspection-failed" && service.verdict === "warn"));
      assert.equal(snapshot.services.length, 10, "every service still appears, judged or not");
      assert.ok(budgets.every((budget) => budget > 0 && budget <= 10), "each command gets only the remaining budget");
      assert.match(renderNeonServiceAuditReport(snapshot), /^ERROR audit deadline of 10 ms reached/m);
    });
  });

  it("reads both print-disabled vocabularies and ignores later blocks", () => {
    const disabled = parseLaunchctlDisabled(
      ["", "\tdisabled services = {", '\t\t"com.neonika.a" => true', '\t\t"com.neonika.b" => false', "\t}", "", "\tother = {", '\t\t"com.neonika.c" => disabled', "\t}"].join("\n")
    );

    assert.equal(disabled.get("com.neonika.a"), true);
    assert.equal(disabled.get("com.neonika.b"), false);
    assert.equal(disabled.has("com.neonika.c"), false);
    assert.equal(parseLaunchctlDisabled(LAUNCHCTL_PRINT_DISABLED).get("com.example.other"), false);
  });
});

describe("Neonika service audit — classification", () => {
  it("fails a non-executable program that is meant to start at load, warns otherwise", () => {
    const atLoad = classifyNeonServiceRuntime(
      runtime({ lastExit: { kind: "exit", code: 127 }, startsAutomatically: true })
    );
    const scheduled = classifyNeonServiceRuntime(runtime({ lastExit: { kind: "exit", code: 126 } }));

    assert.equal(atLoad.verdict, "fail");
    assert.equal(atLoad.reason, "not-executable");
    assert.equal(scheduled.verdict, "warn");
    assert.equal(scheduled.reason, "not-executable");
  });

  it("does not call deliberate restarts a crash loop", () => {
    const reloaded = classifyNeonServiceRuntime(
      runtime({ running: true, state: "running", autoRestart: "always", restarts: 400, lastExit: { kind: "exit", code: 0 } })
    );
    const terminated = classifyNeonServiceRuntime(
      runtime({ running: true, state: "running", autoRestart: "always", restarts: 400, lastExit: { kind: "signal", code: 15 } })
    );
    const killed = classifyNeonServiceRuntime(
      runtime({ autoRestart: "always", restarts: 400, lastExit: { kind: "signal", code: 9 } })
    );

    assert.equal(reloaded.verdict, "pass");
    assert.equal(terminated.verdict, "pass");
    assert.equal(killed.verdict, "fail");
    assert.equal(killed.reason, "crash-loop");
    assert.match(killed.summary, /last exit signal 9/);
  });

  it("keeps the thresholds at their boundaries for a job that is down", () => {
    const at = (restarts: number): INeonServiceAuditEntry =>
      classifyNeonServiceRuntime(runtime({ autoRestart: "always", restarts, lastExit: { kind: "exit", code: 1 } }));

    assert.notEqual(at(4).reason, "crash-loop");
    assert.equal(at(5).verdict, "warn");
    assert.equal(at(49).verdict, "warn");
    assert.equal(at(50).verdict, "fail");
    assert.equal(at(50).reason, "crash-loop");
  });

  it("never fails a running job, and warns only on a young process or a high rate", () => {
    const running = (overrides: Partial<INeonServiceRuntime>): INeonServiceAuditEntry =>
      classifyNeonServiceRuntime(
        runtime({
          running: true,
          state: "running",
          autoRestart: "always",
          restarts: 5_000,
          lastExit: { kind: "exit", code: 1 },
          ...overrides
        })
      );

    assert.equal(running({ processAgeSeconds: 119 }).verdict, "warn");
    assert.equal(running({ processAgeSeconds: 120, restartsPerHour: 5.99 }).verdict, "pass");
    assert.equal(running({ processAgeSeconds: 3_600, restartsPerHour: 6 }).verdict, "warn");
    assert.equal(running({}).verdict, "pass", "lifetime totals alone say nothing about a rate");
    assert.equal(running({ restartPending: true }).verdict, "fail");
  });

  it("warns on a failed periodic run and on a stopped KeepAlive job", () => {
    const periodic = classifyNeonServiceRuntime(runtime({ lastExit: { kind: "exit", code: 5 } }));
    const stopped = classifyNeonServiceRuntime(
      runtime({ autoRestart: "always", expectedRunning: true, startsAutomatically: true })
    );

    assert.equal(periodic.reason, "failed-last-run");
    assert.equal(periodic.verdict, "warn");
    assert.equal(stopped.reason, "not-running");
    assert.equal(stopped.verdict, "warn");
  });
});

describe("Neonika service audit — systemd user manager", () => {
  it("judges the captured user units and reads them in one show call", async () => {
    const { runner, calls } = fakeRunner(userManagerResponses);
    const snapshot = await createNeonServiceAuditSnapshot({
      now: () => new Date(USER_MANAGER_NOW_MS),
      platform: "linux",
      hostUptimeSeconds: USER_MANAGER_UPTIME_SECONDS,
      targets: targets(SYSTEMD_FIXTURE_UNITS),
      runner
    });

    assert.equal(snapshot.manager, "systemd");
    assert.deepEqual(
      snapshot.services.map((service) => service.name),
      [...SYSTEMD_FIXTURE_UNITS],
      "template units stay out"
    );

    const exec = entry(snapshot, "fixture-exec.service");
    assert.equal(exec.verdict, "fail");
    assert.equal(exec.reason, "not-executable");
    assert.deepEqual(exec.lastExit, { kind: "exit", code: 203 });

    const healthy = entry(snapshot, "fixture-healthy.service");
    assert.equal(healthy.verdict, "pass");
    assert.equal(healthy.pid, 108);
    assert.equal(healthy.processAgeSeconds, 20);

    // Running again, one second into its 40th process: restarting, not down.
    const looping = entry(snapshot, "neonika.service");
    assert.equal(looping.verdict, "warn");
    assert.equal(looping.reason, "crash-loop");
    assert.equal(looping.restarts, 39);
    assert.equal(looping.autoRestart, "conditional");
    assert.equal(looping.processAgeSeconds, 1);
    assert.equal(looping.restartsPerHour, 0.15);

    assert.equal(snapshot.state, "fail");
    assert.deepEqual(snapshot.notInstalled, []);
    assert.equal(calls.filter((call) => verb(call) === "show").length, 1);

    for (const call of calls) {
      assert.equal(call[1], "--user", `not the user manager: ${call.join(" ")}`);
      assert.ok(READ_ONLY_VERBS.has(verb(call)), `non-read-only call: ${call.join(" ")}`);
    }
  });

  it("fails a crash loop the user manager gave up on, though Result still says exit-code", async () => {
    const snapshot = await createNeonServiceAuditSnapshot({
      now: () => new Date(USER_MANAGER_NOW_MS),
      platform: "linux",
      hostUptimeSeconds: USER_MANAGER_UPTIME_SECONDS,
      targets: targets(SYSTEMD_FIXTURE_UNITS),
      runner: fakeRunner(userManagerResponses).runner
    });
    const gaveUp = entry(snapshot, "fixture-gaveup.service");

    assert.equal(gaveUp.result, "exit-code");
    assert.equal(gaveUp.restarts, 5);
    assert.equal(gaveUp.verdict, "fail");
    assert.equal(gaveUp.reason, "crash-loop");
    assert.deepEqual(snapshot.totals, { pass: 1, warn: 1, fail: 2 });
  });

  it("names crash loops between restarts, restart limits and parked units", () => {
    const judge = (properties: Readonly<Record<string, string>>): INeonServiceAuditEntry =>
      classifyNeonServiceRuntime(
        parseSystemdUnit(properties["Id"] ?? "unknown", new Map(Object.entries(properties)), USER_MANAGER_CLOCK)
      );

    const loop = judge(SYSTEMD_UNIT_RUNTIME_AUTO_RESTART);
    assert.equal(loop.verdict, "fail");
    assert.equal(loop.reason, "crash-loop");
    assert.equal(loop.restarts, 94);
    assert.equal(loop.restartPending, true);

    const pending = judge({ ...SYSTEMD_UNIT_RUNTIME_AUTO_RESTART, NRestarts: "1" });
    assert.equal(pending.verdict, "warn");
    assert.equal(pending.reason, "restart-pending");

    const limit = judge(SYSTEMD_UNIT_START_LIMIT);
    assert.equal(limit.verdict, "fail");
    assert.equal(limit.reason, "restart-limit");
    assert.deepEqual(limit.lastExit, { kind: "signal", code: 6 });

    const parked = judge(SYSTEMD_UNIT_DISABLED_STOPPED);
    assert.equal(parked.verdict, "pass");
    assert.equal(parked.reason, "disabled");

    const upAgain = {
      ...SYSTEMD_UNIT_RUNTIME_AUTO_RESTART,
      ActiveState: "active",
      SubState: "running",
      ExecMainCode: "0",
      ExecMainStatus: "0"
    };
    const settled = judge({ ...upAgain, ExecMainStartTimestamp: `@${USER_MANAGER_NOW_MS / 1_000 - 3_600}` });
    const flapping = judge({ ...upAgain, ExecMainStartTimestamp: `@${USER_MANAGER_NOW_MS / 1_000 - 30}` });
    assert.equal(settled.verdict, "pass");
    assert.equal(settled.processAgeSeconds, 3_600);
    assert.equal(flapping.verdict, "warn");
    assert.equal(flapping.reason, "crash-loop");
  });

  it("reports an audited unit that is not installed, not as an error", async () => {
    const snapshot = await createNeonServiceAuditSnapshot({
      platform: "linux",
      targets: targets(["neonika.service"]),
      runner: fakeRunner({
        "systemctl --user list-units --type=service --all --no-legend --plain --no-pager neonika.service": ok(""),
        "systemctl --user list-unit-files --type=service --no-legend --no-pager neonika.service": exited(1)
      }).runner
    });

    assert.equal(snapshot.state, "pass");
    assert.deepEqual(snapshot.errors, []);
    assert.deepEqual(snapshot.services, []);
    assert.deepEqual(snapshot.notInstalled, ["neonika.service"]);
    assert.equal(buildNeonServiceAuditDoctorCheck(snapshot).summary, "None of 1 systemd service(s) installed.");
  });

  it("reaches the user manager through XDG_RUNTIME_DIR and passes nothing else from the caller", () => {
    const caller = { XDG_RUNTIME_DIR: "/run/user/1001", HOME: "/home/ada-lovelace", NEONIKA_FIXTURE_TOKEN: SERVICE_AUDIT_CANARY };

    assert.deepEqual(resolveNeonServiceAuditChildEnv("linux", caller, 1001), {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      LC_ALL: "C",
      XDG_RUNTIME_DIR: "/run/user/1001"
    });
    assert.equal(resolveNeonServiceAuditChildEnv("linux", {}, 1001)["XDG_RUNTIME_DIR"], "/run/user/1001");
    assert.equal(resolveNeonServiceAuditChildEnv("linux", {}, undefined)["XDG_RUNTIME_DIR"], undefined);
    assert.deepEqual(resolveNeonServiceAuditChildEnv("darwin", caller, UID), { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" });
  });

  it("stays neutral on platforms without a supported supervisor", async () => {
    const snapshot = await createNeonServiceAuditSnapshot({ platform: "win32", targets: targets([]), runner: fakeRunner({}).runner });

    assert.equal(snapshot.manager, "unsupported");
    assert.equal(snapshot.state, "pass");
    assert.match(renderNeonServiceAuditReport(snapshot), /not supported on win32/);
  });
});

describe("Neonika service audit — targets", () => {
  it("audits the node runner LaunchAgent only when it starts this install", async () => {
    const base = await mkdtemp(join(tmpdir(), "neonika-service-audit-runner-"));
    try {
      const configRoot = join(base, "config");
      const homeDir = join(base, "home");
      const runnerRoot = join(base, "checkout");
      const paths = resolveNeonNodeRunnerServicePaths(runnerRoot, { homeDir });
      const resolveTargets = async (cliPath: string) =>
        (await resolveNeonServiceAuditTargets({ platform: "darwin", configRoot, homeDir, cliPath })).services;

      assert.deepEqual(await resolveTargets(paths.cliPath), ["com.neonika.runtime"], "no LaunchAgent installed");
      await mkdir(dirname(paths.launchAgentPath), { recursive: true });
      await writeFile(paths.launchAgentPath, renderNeonNodeRunnerServicePlist({ projectRoot: runnerRoot, paths }), "utf8");
      assert.deepEqual(await resolveTargets(paths.cliPath), ["com.neonika.runtime", "com.neon.core.node-runner"]);
      assert.deepEqual(await resolveTargets(join(base, "other", "dist", "src", "cli.js")), ["com.neonika.runtime"], "another install's runner");
    } finally {
      await rm(base, { force: true, recursive: true });
    }
  });

  it("audits the runtime service and node runner Neonika installs, by their configured labels", async () => {
    const configRoot = await mkdtemp(join(tmpdir(), "neonika-service-audit-targets-"));
    const manifestDir = join(configRoot, "state", "runtime-service");
    const manifestPath = join(manifestDir, "manifest.json");
    const homeDir = join(configRoot, "home");
    const runnerPaths = resolveNeonNodeRunnerServicePaths(configRoot, { homeDir });
    await mkdir(dirname(runnerPaths.launchAgentPath), { recursive: true });
    await writeFile(runnerPaths.launchAgentPath, renderNeonNodeRunnerServicePlist({ projectRoot: configRoot, paths: runnerPaths }), "utf8");
    const targetsFor = async (platform: string) =>
      await resolveNeonServiceAuditTargets({ platform, configRoot, homeDir, cliPath: runnerPaths.cliPath });

    try {
      assert.deepEqual(await targetsFor("darwin"), {
        services: ["com.neonika.runtime", "com.neon.core.node-runner"],
        errors: []
      });
      assert.deepEqual(await targetsFor("linux"), {
        services: ["neonika.service"],
        errors: []
      });
      assert.deepEqual(await targetsFor("win32"), { services: [], errors: [] });

      await mkdir(manifestDir, { recursive: true });
      await writeFile(manifestPath, `${JSON.stringify({ version: 1, manager: "launchd", label: "com.neonika.runtime-alt" })}\n`);
      await chmod(manifestPath, 0o600);
      assert.deepEqual(await targetsFor("darwin"), {
        services: ["com.neonika.runtime-alt", "com.neon.core.node-runner"],
        errors: []
      });

      await writeFile(manifestPath, "{ not json");
      assert.deepEqual(await targetsFor("darwin"), {
        services: ["com.neonika.runtime", "com.neon.core.node-runner"],
        errors: ["runtime service manifest unreadable; audited the default label"]
      });
    } finally {
      await rm(configRoot, { force: true, recursive: true });
    }
  });

  it("carries a target error into the snapshot and the Doctor row", async () => {
    const snapshot = await createNeonServiceAuditSnapshot({
      platform: "linux",
      targets: { services: ["neonika.service"], errors: ["runtime service manifest unreadable; audited the default label"] },
      runner: fakeRunner({
        "systemctl --user list-units --type=service --all --no-legend --plain --no-pager neonika.service": ok(""),
        "systemctl --user list-unit-files --type=service --no-legend --no-pager neonika.service": exited(1)
      }).runner
    });

    assert.equal(snapshot.state, "warn");
    assert.ok(buildNeonServiceAuditDoctorCheck(snapshot).details.includes(
      "error=runtime service manifest unreadable; audited the default label"
    ));
  });
});

describe("Neonika service audit — doctor", () => {
  it("adds the service-audit check only when asked and explains the repair", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "neonika-doctor-service-audit-"));
    const env = { NEON_WHATSAPP_PROTO_AUTH_DIR: join(tmpdir(), "neonika-absent-wa-auth") };
    const transcriptProjectsDir = join(projectRoot, "no-transcripts");

    try {
      await withLaunchAgentsDir(async (launchAgentsDir) => {
        const withAudit = await createNeonDoctorSnapshot(projectRoot, {
          now: NOW,
          env,
          transcriptProjectsDir,
          serviceAudit: { ...launchdAudit, launchAgentsDir, runner: fakeRunner(launchdResponses).runner }
        });
        const withoutAudit = await createNeonDoctorSnapshot(projectRoot, { now: NOW, env, transcriptProjectsDir });
        const check = withAudit.checks.find((candidate) => candidate.id === "service-audit");

        assert.ok(check);
        assert.equal(check.state, "fail");
        assert.equal(check.summary, "1 failing, 2 warning across 10 launchd service(s).");
        assert.ok(check.details.includes("fail com.neonika.fixture-loop: crash-loop state=not running restarts=213 lastExit=1"));
        assert.equal(withAudit.totals.fail, withoutAudit.totals.fail + 1);
        assert.equal(withoutAudit.checks.some((candidate) => candidate.id === "service-audit"), false);

        // A failing host job must not repaint the cutover ladder.
        const ids = withAudit.checks.map((candidate) => candidate.id);
        assert.ok(ids.indexOf("service-audit") > ids.indexOf("cutover"));
        assert.ok(ids.indexOf("service-audit") > ids.indexOf("outbound"));
        assert.deepEqual(
          withAudit.checks.find((candidate) => candidate.id === "cutover"),
          withoutAudit.checks.find((candidate) => candidate.id === "cutover")
        );
        assert.match(renderNeonDoctorExplainReport(withAudit), /FAIL Service Audit:[\s\S]*action=Inspect node dist\/src\/cli\.js service-audit/);
      });
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });
});
