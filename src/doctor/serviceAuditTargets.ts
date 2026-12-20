// Which supervised services the Doctor service audit asks about: the ones
// Neonika installs. On macOS that is the runtime LaunchAgent and the node
// runner; on Linux the runtime unit in the systemd user manager (the node
// runner is started by hand there). Labels come from the runtime-service
// configuration, so a relabelled install is audited under its own label.
//
// Kept apart from serviceAudit.ts on purpose: the node-runner module reaches
// the Doctor through the cutover gate, so importing it from the Doctor's own
// audit would close an import cycle.

import { NEON_NODE_RUNNER_SERVICE_LABEL } from "../nodes/neonNodeRunnerService.js";
import { resolveNeonRuntimeServiceInstalledLabel } from "../runtime/neonRuntimeService.js";
import type { INeonServiceAuditTargets } from "./serviceAudit.js";

export interface IResolveNeonServiceAuditTargetsOptions {
  readonly platform: NodeJS.Platform | string;
  /** Neonika config root whose runtime-service manifest names the installed label. */
  readonly configRoot: string;
}

export async function resolveNeonServiceAuditTargets(
  options: IResolveNeonServiceAuditTargetsOptions
): Promise<INeonServiceAuditTargets> {
  const runtime = await resolveNeonRuntimeServiceInstalledLabel(options.configRoot, options.platform);

  if (runtime === undefined) {
    return { services: [], errors: [] };
  }

  return {
    services: runtime.manager === "launchd" ? [runtime.label, NEON_NODE_RUNNER_SERVICE_LABEL] : [runtime.label],
    errors: runtime.source === "manifest-invalid" ? ["runtime service manifest unreadable; audited the default label"] : []
  };
}
