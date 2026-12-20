// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// Neonika Doctor service audit — launchd (the macOS LaunchAgents Neonika
// installs, named by the labels the caller passes in).
//
// Loaded jobs are judged by what launchd reports (`launchctl print`), not by
// the plist on disk, which may have been edited since the job was loaded.
// Only jobs that are not loaded are judged by their plist. A job's identity is
// the plist's Label, never its file name: launchd loads `foo.plist` under
// whatever Label it declares.
//
// Leak safety is structural: from `launchctl print` only an allowlist of
// single-tab root fields is kept, so `arguments` and the `environment` blocks
// are never parsed; a plist is read for its Label and three policy keys only. Reading only
// the root fields follows OpenClaw `src/daemon/launchctl-job.ts` (MIT, see
// THIRD_PARTY_NOTICES.md).

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  classifyNeonServiceRuntime,
  computeNeonServiceRestartRate,
  describeNeonServiceCommandFailure,
  inspectionFailedNeonServiceEntry,
  parseNeonServiceNonNegativeInteger,
  parseNeonServicePositiveInteger,
  type INeonServiceAuditEntry,
  type INeonServiceExit,
  type INeonServiceInspection,
  type INeonServiceRuntime,
  type TNeonServiceAutoRestart,
  type TNeonServiceCommandRunner
} from "./serviceAuditRuntime.js";

const LAUNCHCTL = "/bin/launchctl";
const PLUTIL = "/usr/bin/plutil";
const PS = "/bin/ps";
const PLIST_SUFFIX = ".plist";
const BINARY_PLIST_MAGIC = "bplist";
const INSPECTION_CONCURRENCY = 6;
/** The only `launchctl print` root fields this module reads. */
const PRINT_FIELDS = new Set([
  "state",
  "pid",
  "runs",
  "last exit code",
  "last exit status",
  "last terminating signal",
  "properties"
]);

interface ILaunchdPlistPolicy {
  readonly runAtLoad: boolean;
  readonly keepAlive: TNeonServiceAutoRestart;
  readonly disabled: boolean;
}

/** A plist's policy, or a leak-safe reason why it could not be read. */
type TLaunchdPlistPolicyResult = ILaunchdPlistPolicy | string;

export interface IInspectNeonLaunchdServicesOptions {
  readonly runner: TNeonServiceCommandRunner;
  readonly uid: number;
  /** The launchd labels to judge; every other job is ignored. */
  readonly labels: readonly string[];
  readonly launchAgentsDir: string;
  readonly hostUptimeSeconds: number | null;
}

export async function inspectNeonLaunchdServices(
  options: IInspectNeonLaunchdServicesOptions
): Promise<INeonServiceInspection> {
  const { runner, uid, launchAgentsDir, hostUptimeSeconds } = options;
  const audited = new Set(options.labels);
  const list = await runner(LAUNCHCTL, ["list"]);

  if (list.exitCode !== 0) {
    return { entries: [], errors: [describeNeonServiceCommandFailure("launchctl list", list)] };
  }

  const errors: string[] = [];
  const loaded = new Set(parseLaunchctlListLabels(list.stdout).filter((label) => audited.has(label)));
  const [disabledResult, plists] = await Promise.all([
    runner(LAUNCHCTL, ["print-disabled", `gui/${uid}`]),
    readNeonPlists(runner, launchAgentsDir, audited, errors)
  ]);
  const disabled =
    disabledResult.exitCode === 0 ? parseLaunchctlDisabled(disabledResult.stdout) : new Map<string, boolean>();

  if (disabledResult.exitCode !== 0) {
    errors.push(describeNeonServiceCommandFailure("launchctl print-disabled", disabledResult));
  }

  const labels = [...new Set([...loaded, ...plists.keys()])].sort();
  const inspected = await mapWithConcurrency(
    labels,
    INSPECTION_CONCURRENCY,
    async (label): Promise<INeonServiceRuntime | INeonServiceAuditEntry> => {
      const isDisabled = disabled.get(label) ?? false;

      const plist = plists.get(label);

      if (!loaded.has(label) && plist !== undefined) {
        return judgeUnloadedJob(label, plist, isDisabled);
      }

      const printed = await runner(LAUNCHCTL, ["print", `gui/${uid}/${label}`]);

      return printed.exitCode === 0
        ? parseLaunchctlPrint(label, printed.stdout, isDisabled)
        : inspectionFailedNeonServiceEntry(
            "launchd",
            label,
            describeNeonServiceCommandFailure("launchctl print", printed)
          );
    }
  );
  const processAges = await readProcessAges(
    runner,
    inspected.flatMap((item) => (!("verdict" in item) && item.running && item.pid !== null ? [item.pid] : []))
  );
  const entries = inspected.map((item) =>
    "verdict" in item
      ? item
      : classifyNeonServiceRuntime({
          ...item,
          processAgeSeconds: item.running && item.pid !== null ? (processAges.get(item.pid) ?? null) : null,
          restartsPerHour: computeNeonServiceRestartRate(item.restarts, hostUptimeSeconds)
        })
  );

  return { entries, errors };
}

/**
 * Elapsed seconds per PID from one `ps` call. launchd reports no load time,
 * so the age of the current process is the only clock a running job has.
 * A PID that exited in between is simply absent.
 */
async function readProcessAges(
  runner: TNeonServiceCommandRunner,
  pids: readonly number[]
): Promise<ReadonlyMap<number, number>> {
  if (pids.length === 0) {
    return new Map();
  }

  const result = await runner(PS, ["-o", "pid=,etime=", "-p", pids.join(",")]);

  // ps exits 1 when any listed PID is gone but still prints the others.
  return result.exitCode === null ? new Map() : parsePsElapsed(result.stdout);
}

/** Parse `ps -o pid=,etime=` lines; etime is `[[dd-]hh:]mm:ss`. */
export function parsePsElapsed(output: string): ReadonlyMap<number, number> {
  const ages = new Map<number, number>();

  for (const match of output.matchAll(/^\s*(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/gm)) {
    const [, pid, days, hours, minutes, seconds] = match;

    if (pid && minutes && seconds) {
      ages.set(
        Number(pid),
        Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3_600 + Number(minutes) * 60 + Number(seconds)
      );
    }
  }

  return ages;
}

/** Parse the label column of `launchctl list` (PID, Status, Label). */
function parseLaunchctlListLabels(output: string): readonly string[] {
  const labels: string[] = [];

  for (const line of output.split("\n")) {
    const label = line.split("\t")[2]?.trim();

    if (label && label !== "Label") {
      labels.push(label);
    }
  }

  return labels;
}

/** Parse `launchctl print-disabled`: label -> disabled. Older macOS prints true/false. */
export function parseLaunchctlDisabled(output: string): ReadonlyMap<string, boolean> {
  const block = output.match(/disabled services = \{\n([\s\S]*?)\n\s*\}/)?.[1] ?? "";
  const disabled = new Map<string, boolean>();

  for (const match of block.matchAll(/^\s*"([^"]+)" => (\w+)\s*$/gm)) {
    const label = match[1];
    const value = match[2];

    if (label && value) {
      disabled.set(label, value === "disabled" || value === "true");
    }
  }

  return disabled;
}

/**
 * Map `launchctl print gui/<uid>/<label>` onto the shared runtime shape.
 *
 * Only single-tab root fields from an allowlist are read; nested blocks such
 * as `arguments` and `environment` are skipped by construction. The one block
 * that matters is `semaphores`, launchd's form of a conditional KeepAlive —
 * `properties` names only an unconditional one.
 */
function parseLaunchctlPrint(label: string, output: string, disabled: boolean): INeonServiceRuntime {
  const fields = new Map<string, string>();
  let insideBlock = false;
  let hasSemaphores = false;

  for (const line of output.split("\n")) {
    // Skip a root block wholesale up to its `\t}`: a multi-line argument
    // inside `arguments` prints unindented continuation lines that could
    // otherwise pass for root fields.
    if (insideBlock) {
      insideBlock = !/^\t\}\s*$/.test(line);
      continue;
    }

    const match = line.match(/^\t([a-z][a-z ]*[a-z]) = (.+)$/);
    const key = match?.[1];
    const value = match?.[2]?.trim();

    if (!key || !value) {
      continue;
    }

    if (value === "{") {
      insideBlock = true;
      hasSemaphores ||= key === "semaphores";
    } else if (PRINT_FIELDS.has(key) && !fields.has(key)) {
      fields.set(key, value);
    }
  }

  const properties = new Set(
    (fields.get("properties") ?? "")
      .split("|")
      .map((property) => property.trim())
      .filter((property) => property.length > 0)
  );
  const autoRestart: TNeonServiceAutoRestart = properties.has("keepalive")
    ? "always"
    : hasSemaphores
      ? "conditional"
      : "none";
  const state = fields.get("state") ?? "unknown";
  const runs = parseNeonServiceNonNegativeInteger(fields.get("runs"));

  return {
    manager: "launchd",
    name: label,
    loaded: true,
    disabled,
    running: state === "running",
    state,
    pid: parseNeonServicePositiveInteger(fields.get("pid")),
    runs,
    // For periodic jobs `runs` counts schedule ticks, not restarts.
    restarts: autoRestart !== "none" && runs !== null ? Math.max(0, runs - 1) : 0,
    lastExit: parseLaunchdExit(fields),
    result: null,
    autoRestart,
    startsAutomatically: properties.has("runatload") || autoRestart !== "none",
    expectedRunning: autoRestart === "always",
    failedUnit: false,
    restartPending: false,
    restartLimitHit: false,
    processAgeSeconds: null,
    restartsPerHour: null
  };
}

/** The top-level Label, which conventionally opens the plist dict. */
function parseLaunchdPlistLabel(xml: string): string | null {
  return xml.match(/<key>Label<\/key>\s*<string>([^<]+)<\/string>/)?.[1]?.trim() || null;
}

/** Read RunAtLoad, KeepAlive and Disabled from plist XML; every other key is ignored. */
function parseLaunchdPlistPolicy(xml: string): ILaunchdPlistPolicy {
  return {
    runAtLoad: /<key>RunAtLoad<\/key>\s*<true\s*\/>/.test(xml),
    keepAlive: /<key>KeepAlive<\/key>\s*<true\s*\/>/.test(xml)
      ? "always"
      : /<key>KeepAlive<\/key>\s*<dict\s*\/?>/.test(xml)
        ? "conditional"
        : "none",
    disabled: /<key>Disabled<\/key>\s*<true\s*\/>/.test(xml)
  };
}

function judgeUnloadedJob(label: string, policy: TLaunchdPlistPolicyResult, disabled: boolean): INeonServiceAuditEntry {
  if (typeof policy === "string") {
    return inspectionFailedNeonServiceEntry("launchd", label, policy);
  }

  return classifyNeonServiceRuntime({
    manager: "launchd",
    name: label,
    loaded: false,
    disabled: disabled || policy.disabled,
    running: false,
    state: "not loaded",
    pid: null,
    runs: null,
    restarts: 0,
    lastExit: null,
    result: null,
    autoRestart: policy.keepAlive,
    startsAutomatically: policy.runAtLoad || policy.keepAlive !== "none",
    expectedRunning: policy.keepAlive === "always",
    failedUnit: false,
    restartPending: false,
    restartLimitHit: false,
    processAgeSeconds: null,
    restartsPerHour: null
  });
}

/** Returns the plist as XML, or a leak-safe reason why it could not be read. */
async function readPlistXml(runner: TNeonServiceCommandRunner, plistPath: string): Promise<{ readonly xml: string } | string> {
  let content: Buffer;

  try {
    content = await readFile(plistPath);
  } catch (error) {
    return `plist unreadable (${describeFsError(error)})`;
  }

  if (content.subarray(0, BINARY_PLIST_MAGIC.length).toString("latin1") !== BINARY_PLIST_MAGIC) {
    return { xml: content.toString("utf8") };
  }

  const converted = await runner(PLUTIL, ["-convert", "xml1", "-o", "-", plistPath]);

  return converted.exitCode === 0
    ? { xml: converted.stdout }
    : describeNeonServiceCommandFailure("plutil -convert", converted);
}

/**
 * Every `*.plist` in the directory keyed by its Label, kept when the Label
 * is audited. Only the Label and the policy keys leave this function.
 * An unreadable plist falls back to its file name so it still shows up.
 */
async function readNeonPlists(
  runner: TNeonServiceCommandRunner,
  launchAgentsDir: string,
  audited: ReadonlySet<string>,
  errors: string[]
): Promise<ReadonlyMap<string, TLaunchdPlistPolicyResult>> {
  let names: readonly string[];

  try {
    names = await readdir(launchAgentsDir);
  } catch (error) {
    const code = describeFsError(error);

    if (code !== "ENOENT") {
      errors.push(`LaunchAgents directory unreadable (${code})`);
    }

    return new Map();
  }

  // Exact suffix: `*.plist.bak-…`, `*.plist.disabled` and similar parking
  // names are not launchd jobs and stay out of the audit.
  const files = names.filter((name) => name.endsWith(PLIST_SUFFIX)).sort();
  const read = await mapWithConcurrency(files, INSPECTION_CONCURRENCY, async (name) => {
    const xml = await readPlistXml(runner, join(launchAgentsDir, name));
    const fileLabel = name.slice(0, -PLIST_SUFFIX.length);

    return typeof xml === "string"
      ? { label: fileLabel, policy: xml }
      : { label: parseLaunchdPlistLabel(xml.xml) ?? fileLabel, policy: parseLaunchdPlistPolicy(xml.xml) };
  });
  const plists = new Map<string, TLaunchdPlistPolicyResult>();

  // Two files with one Label: launchd loads only one, the first name wins here.
  for (const { label, policy } of read) {
    if (audited.has(label) && !plists.has(label)) {
      plists.set(label, policy);
    }
  }

  return plists;
}

function parseLaunchdExit(fields: ReadonlyMap<string, string>): INeonServiceExit | null {
  const signal = fields.get("last terminating signal");

  if (signal) {
    // macOS strsignal() ends with the number ("Killed: 9"); an unparsed one stays abnormal.
    const number = parseNeonServiceNonNegativeInteger(signal.match(/(\d+)\s*$/)?.[1]);

    return number === null ? { kind: "abnormal", code: -1 } : { kind: "signal", code: number };
  }

  const raw = fields.get("last exit code") ?? fields.get("last exit status");

  if (!raw || raw === "(never exited)") {
    return null;
  }

  // "126", "78: EX_CONFIG", or a parenthesised state such as "(abandoned)".
  const code = raw.match(/^(-?\d+)(?::|$)/)?.[1];

  return code === undefined ? { kind: "abnormal", code: -1 } : { kind: "exit", code: Number(code) };
}

function describeFsError(error: unknown): string {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }

  return "unknown";
}

/** At most `limit` children or reads at a time; results keep the input order. */
async function mapWithConcurrency<TResult>(
  keys: readonly string[],
  limit: number,
  map: (key: string) => Promise<TResult>
): Promise<TResult[]> {
  const results = new Array<TResult>(keys.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < keys.length; index = next++) {
      const key = keys[index];

      if (key !== undefined) {
        results[index] = await map(key);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, keys.length) }, worker));

  return results;
}
