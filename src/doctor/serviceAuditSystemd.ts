// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// Neonika Doctor service audit — systemd (the units Neonika installs in the
// user manager, named by the caller).
//
// Neonika's runtime unit lives in the user manager, so every call carries
// `--user`. The user manager reports the same Service properties as the system
// manager, NRestarts included (checked against systemd 252). It is reached
// through XDG_RUNTIME_DIR, which the command runner has to pass on.
//
// One `systemctl show` call reads every unit; systemd prints one block per
// argument, in argument order. The property set follows OpenClaw
// `src/daemon/systemd-runtime.ts` (MIT, see THIRD_PARTY_NOTICES.md).

import {
  classifyNeonServiceRuntime,
  computeNeonServiceRestartRate,
  describeNeonServiceCommandFailure,
  inspectionFailedNeonServiceEntry,
  parseNeonServiceNonNegativeInteger,
  parseNeonServicePositiveInteger,
  type INeonServiceExit,
  type INeonServiceInspection,
  type INeonServiceRuntime,
  type TNeonServiceCommandRunner
} from "./serviceAuditRuntime.js";

const SYSTEMCTL = "systemctl";
const USER_SCOPE = "--user";
const SERVICE_SUFFIX = ".service";
const TEMPLATE_SUFFIX = "@.service";
const PROPERTIES = [
  "Id",
  "LoadState",
  "UnitFileState",
  "ActiveState",
  "SubState",
  "Result",
  "NRestarts",
  "ExecMainCode",
  "ExecMainStatus",
  "MainPID",
  "Restart",
  "Type",
  "ExecMainStartTimestamp"
] as const;
/** `ExecMainCode` values from waitid(2): the child exited, was killed or dumped core. */
const CLD_EXITED = 1;
const CLD_KILLED = 2;
const CLD_DUMPED = 3;

export interface INeonSystemdClock {
  readonly nowMs: number;
  readonly hostUptimeSeconds: number | null;
}

export interface IInspectNeonSystemdServicesOptions extends INeonSystemdClock {
  readonly runner: TNeonServiceCommandRunner;
  /** The user units to judge, e.g. `neonika.service`; every other unit is ignored. */
  readonly units: readonly string[];
}

export async function inspectNeonSystemdServices(
  options: IInspectNeonSystemdServicesOptions
): Promise<INeonServiceInspection> {
  const { runner } = options;
  const audited = new Set(options.units);

  if (audited.size === 0) {
    return { entries: [], errors: [] };
  }

  const [units, unitFiles] = await Promise.all([
    runner(SYSTEMCTL, [
      USER_SCOPE,
      "list-units",
      "--type=service",
      "--all",
      "--no-legend",
      "--plain",
      "--no-pager",
      ...options.units
    ]),
    runner(SYSTEMCTL, [USER_SCOPE, "list-unit-files", "--type=service", "--no-legend", "--no-pager", ...options.units])
  ]);
  const errors: string[] = [];

  if (units.exitCode !== 0) {
    errors.push(describeNeonServiceCommandFailure("systemctl --user list-units", units));
  }

  // list-unit-files exits 1 with empty output when no unit file matches.
  const noUnitFiles = unitFiles.exitCode === 1 && unitFiles.stdout.trim() === "";

  if (unitFiles.exitCode !== 0 && !noUnitFiles) {
    errors.push(describeNeonServiceCommandFailure("systemctl --user list-unit-files", unitFiles));
  }

  const names = [
    ...new Set([
      ...readFirstColumn(units.exitCode === 0 ? units.stdout : ""),
      // Alias files would show their target a second time.
      ...readFirstColumn(unitFiles.exitCode === 0 ? unitFiles.stdout : "", "alias")
    ])
  ]
    .filter((name) => audited.has(name) && name.endsWith(SERVICE_SUFFIX) && !name.endsWith(TEMPLATE_SUFFIX))
    .sort();

  if (names.length === 0) {
    return { entries: [], errors };
  }

  // --timestamp=unix (systemd >= 247) prints `@<epoch seconds>` instead of a locale date.
  const shown = await runner(SYSTEMCTL, [
    USER_SCOPE,
    "show",
    "--no-pager",
    "--timestamp=unix",
    `--property=${PROPERTIES.join(",")}`,
    ...names
  ]);

  if (shown.exitCode !== 0) {
    return { entries: [], errors: [...errors, describeNeonServiceCommandFailure("systemctl --user show", shown)] };
  }

  const blocks = parseSystemctlShow(shown.stdout);

  if (blocks.length !== names.length) {
    return {
      entries: [],
      errors: [...errors, `systemctl --user show returned ${blocks.length} block(s) for ${names.length} unit(s)`]
    };
  }

  return {
    entries: names.map((name, index) => {
      const block = blocks[index];

      return block
        ? classifyNeonServiceRuntime(parseSystemdUnit(name, block, options))
        : inspectionFailedNeonServiceEntry("systemd", name, "systemctl --user show returned no block");
    }),
    errors
  };
}

/** Split `systemctl show` output into one property map per unit, in argument order. */
function parseSystemctlShow(output: string): readonly ReadonlyMap<string, string>[] {
  return output
    .split(/\n\s*\n/)
    .map((block) => {
      const properties = new Map<string, string>();

      for (const line of block.split("\n")) {
        const separator = line.indexOf("=");

        if (separator > 0) {
          properties.set(line.slice(0, separator), line.slice(separator + 1).trim());
        }
      }

      return properties;
    })
    .filter((properties) => properties.size > 0);
}

export function parseSystemdUnit(
  name: string,
  properties: ReadonlyMap<string, string>,
  clock: INeonSystemdClock
): INeonServiceRuntime {
  const loadState = properties.get("LoadState") ?? "unknown";
  const unitFileState = properties.get("UnitFileState") ?? "";
  const activeState = properties.get("ActiveState") ?? "unknown";
  const subState = properties.get("SubState") ?? "unknown";
  const restart = properties.get("Restart") ?? "no";
  const result = properties.get("Result");
  const enabled = unitFileState === "enabled" || unitFileState === "enabled-runtime";
  const masked = loadState === "masked" || unitFileState.startsWith("masked");
  const running = activeState === "active" || activeState === "reloading";
  const restarts = parseNeonServiceNonNegativeInteger(properties.get("NRestarts")) ?? 0;
  const startedAtSeconds = parseNeonServicePositiveInteger(properties.get("ExecMainStartTimestamp")?.replace(/^@/, ""));

  return {
    manager: "systemd",
    name,
    loaded: loadState === "loaded",
    disabled: masked || unitFileState === "disabled",
    running,
    state: `${activeState}/${subState}`,
    pid: parseNeonServicePositiveInteger(properties.get("MainPID")),
    runs: null,
    restarts,
    lastExit: parseSystemdExit(properties),
    result: result && result.length > 0 ? result : null,
    autoRestart: restart === "always" ? "always" : restart === "no" ? "none" : "conditional",
    startsAutomatically: enabled,
    expectedRunning: enabled && properties.get("Type") !== "oneshot",
    failedUnit: activeState === "failed",
    restartPending: subState === "auto-restart" || subState === "auto-restart-queued",
    restartLimitHit: result === "start-limit-hit",
    processAgeSeconds:
      running && startedAtSeconds !== null ? Math.max(0, Math.floor(clock.nowMs / 1_000) - startedAtSeconds) : null,
    restartsPerHour: computeNeonServiceRestartRate(restarts, clock.hostUptimeSeconds)
  };
}

/** First token per line; rows whose second column equals `skipState` are dropped. */
function readFirstColumn(output: string, skipState?: string): readonly string[] {
  const names: string[] = [];

  for (const line of output.split("\n")) {
    // Without --plain systemd marks failed units with a leading bullet.
    const [name, state] = line.replace(/^[\s●*]+/, "").split(/\s+/);

    if (name && (skipState === undefined || state !== skipState)) {
      names.push(name);
    }
  }

  return names;
}

function parseSystemdExit(properties: ReadonlyMap<string, string>): INeonServiceExit | null {
  const code = parseNeonServiceNonNegativeInteger(properties.get("ExecMainCode"));
  const status = parseNeonServiceNonNegativeInteger(properties.get("ExecMainStatus"));

  if (status === null) {
    return null;
  }

  if (code === CLD_EXITED) {
    return { kind: "exit", code: status };
  }

  if (code === CLD_KILLED || code === CLD_DUMPED) {
    return { kind: "signal", code: status };
  }

  // ExecMainCode=0: the current process is still running; its exit is unknown.
  return null;
}
