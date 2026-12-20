// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { createNeonServiceAuditSnapshot, type INeonServiceAuditSnapshot } from "../doctor/serviceAudit.js";
import { resolveNeonServiceAuditTargets } from "../doctor/serviceAuditTargets.js";
import { NEON_NODE_RUNNER_SERVICE_LABEL } from "../nodes/neonNodeRunnerService.js";
import { resolveNeonRuntimeServiceInstalledLabel } from "../runtime/neonRuntimeService.js";

// Whether the service behind a log source runs on this host, from the Doctor
// service audit (launchd on macOS, the systemd user manager on Linux), the one
// owner of that answer. The audit asks about the services Neonika installs
// (serviceAuditTargets.ts); the runtime label comes from the runtime-service
// manifest under the config root. Cached briefly: the log view polls, the
// audit spawns launchctl/systemctl.

export type TNeonLogServiceRole = "runtime" | "node-runner";
export type TNeonLogServiceState = "running" | "idle" | "not-loaded" | "unknown";

export interface INeonLogServiceStates {
  /** Supervisor of this host; unknown when the audit could not run here. */
  readonly manager: "launchd" | "systemd" | "unknown";
  /** `idle`: loaded but not running right now. `unknown`: the audit cannot tell. */
  stateOf(role: TNeonLogServiceRole): TNeonLogServiceState;
}

/** The audit fields the log view reads. */
export type TNeonLogServiceAudit = Pick<INeonServiceAuditSnapshot, "manager" | "notInstalled" | "errors" | "partial"> & {
  readonly services: readonly { readonly name: string; readonly running: boolean; readonly loaded: boolean }[];
};

const cacheTtlMs = 30_000;
const unknownStates: INeonLogServiceStates = { manager: "unknown", stateOf: () => "unknown" };
const cache = new Map<string, { readonly atMs: number; readonly value: Promise<INeonLogServiceStates> }>();

export function readNeonLogServiceStates(
  configRoot: string,
  platform: NodeJS.Platform = process.platform,
  nowMs: number = Date.now()
): Promise<INeonLogServiceStates> {
  const key = `${platform}\u0000${configRoot}`;
  const cached = cache.get(key);
  if (cached && nowMs - cached.atMs < cacheTtlMs) {
    return cached.value;
  }

  const value = loadServiceStates(configRoot, platform);
  cache.set(key, { atMs: nowMs, value });
  return value;
}

/**
 * Pure projection of an audit onto the log roles. A label the audit found is
 * running, idle (loaded, not running) or not loaded; a label it asked about
 * and the supervisor does not know is not loaded; anything else (not audited
 * on this platform, or a partial or failed audit) is unknown.
 */
export function projectNeonLogServiceStates(
  audit: TNeonLogServiceAudit,
  labels: Readonly<Partial<Record<TNeonLogServiceRole, string>>>
): INeonLogServiceStates {
  if (audit.manager === "unsupported") {
    return unknownStates;
  }

  const byName = new Map<string, TNeonLogServiceState>(
    audit.services.map((service) => [service.name, service.running ? "running" : service.loaded ? "idle" : "not-loaded"])
  );
  const notInstalled = new Set(audit.notInstalled);
  // A failed or partial discovery cannot tell "not loaded" from "not seen".
  const trusted = audit.errors.length === 0 && !audit.partial;

  return {
    manager: audit.manager,
    stateOf: (role) => {
      const label = labels[role];
      if (label === undefined) {
        return "unknown";
      }
      const state = byName.get(label);
      if (state !== undefined) {
        return state;
      }
      return trusted && notInstalled.has(label) ? "not-loaded" : "unknown";
    }
  };
}

async function loadServiceStates(configRoot: string, platform: NodeJS.Platform): Promise<INeonLogServiceStates> {
  try {
    const runtime = await resolveNeonRuntimeServiceInstalledLabel(configRoot, platform);
    if (runtime === undefined) {
      return unknownStates;
    }
    const targets = await resolveNeonServiceAuditTargets({ platform, configRoot });
    const audit = await createNeonServiceAuditSnapshot({ platform, targets });
    // The node runner is audited only as this install's LaunchAgent; on Linux it
    // is started by hand, and another install's runner is not this one's.
    const labels = targets.services.includes(NEON_NODE_RUNNER_SERVICE_LABEL)
      ? { runtime: runtime.label, "node-runner": NEON_NODE_RUNNER_SERVICE_LABEL }
      : { runtime: runtime.label };
    return projectNeonLogServiceStates(audit, labels);
  } catch {
    return unknownStates;
  }
}
