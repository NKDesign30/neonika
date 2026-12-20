// Which supervised services the Doctor service audit asks about: the ones
// this install runs. On macOS that is the runtime LaunchAgent and, when its
// plist starts this install's cli.js, the node runner; on Linux the runtime
// unit in the systemd user manager (the node runner is started by hand there).
// The runtime label comes from the runtime-service configuration, so a
// relabelled install is audited under its own label.
//
// Kept apart from serviceAudit.ts on purpose: the node-runner module reaches
// the Doctor through the cutover gate, so importing it from the Doctor's own
// audit would close an import cycle.

import { readNeonNodeRunnerInstalledService } from "../nodes/neonNodeRunnerService.js";
import { resolveNeonRuntimeServiceInstalledLabel } from "../runtime/neonRuntimeService.js";
import type { INeonServiceAuditTargets } from "./serviceAudit.js";

export interface IResolveNeonServiceAuditTargetsOptions {
  readonly platform: string;
  /** Neonika config root whose runtime-service manifest names the installed label. */
  readonly configRoot: string;
  /** Home holding `Library/LaunchAgents`; the user's home by default. */
  readonly homeDir?: string;
  /** cli.js of this install; the running one by default. */
  readonly cliPath?: string;
}

export async function resolveNeonServiceAuditTargets(
  options: IResolveNeonServiceAuditTargetsOptions
): Promise<INeonServiceAuditTargets> {
  const runtime = await resolveNeonRuntimeServiceInstalledLabel(options.configRoot, options.platform);

  if (runtime === undefined) {
    return { services: [], errors: [] };
  }

  const runner = runtime.manager === "launchd"
    ? await readNeonNodeRunnerInstalledService({
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        ...(options.cliPath ? { cliPath: options.cliPath } : {})
      })
    : undefined;

  return {
    services: runner ? [runtime.label, runner.label] : [runtime.label],
    errors: runtime.source === "manifest-invalid" ? ["runtime service manifest unreadable; audited the default label"] : []
  };
}
