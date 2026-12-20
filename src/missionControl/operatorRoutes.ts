// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import type { IncomingMessage } from "node:http";

import { isLoopbackRemoteAddress } from "../gateway/httpMutationAuth.js";
import { createNeonNodeDeviceOverviewSnapshot } from "../nodes/neonNodeDeviceOverview.js";
import { createNeonApprovalInboxSnapshot } from "./approvalInbox.js";
import { createNeonLogCatalogSnapshot, isNeonLogServiceId, parseNeonLogTailLines, readNeonLogTail } from "./logTail.js";

// GET routes of the Mission Control operator views: approvals, devices and
// service logs. All read-only; decisions stay with the owner-checked channels
// (Discord buttons, CLI) and no revoke path exists.
//
// They show service logs, device sessions and approval previews, so they
// answer direct loopback peers only, whatever address the server binds. A
// request relayed by a local reverse proxy (forwarding headers) is refused as
// well, because its socket peer is loopback too.

export interface INeonOperatorViewRequest {
  readonly projectRoot: string;
  readonly requestUrl: URL;
  readonly request: IncomingMessage;
}

export interface INeonOperatorViewResponse {
  readonly statusCode: number;
  readonly payload: unknown;
}

const proxyHintHeaders = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip"] as const;
const operatorViewPaths: ReadonlySet<string> = new Set(["/api/neon-approvals", "/api/neon-nodes/devices", "/api/neon-logs"]);

/** The answer for an operator view route, or undefined when the path is not one. */
export async function resolveNeonOperatorViewResponse(input: INeonOperatorViewRequest): Promise<INeonOperatorViewResponse | undefined> {
  const pathname = input.requestUrl.pathname;
  if (!operatorViewPaths.has(pathname)) {
    return undefined;
  }

  if (!isDirectLoopbackPeer(input.request)) {
    return { statusCode: 403, payload: { error: "loopback-only" } };
  }

  if (pathname === "/api/neon-approvals") {
    return { statusCode: 200, payload: await createNeonApprovalInboxSnapshot(input.projectRoot) };
  }

  if (pathname === "/api/neon-nodes/devices") {
    return { statusCode: 200, payload: await createNeonNodeDeviceOverviewSnapshot(input.projectRoot) };
  }

  return await resolveLogResponse(input.projectRoot, input.requestUrl.searchParams);
}

// Without `service` the catalog; the request names a source id, never a path
// or a unit.
async function resolveLogResponse(projectRoot: string, params: URLSearchParams): Promise<INeonOperatorViewResponse> {
  const service = params.get("service");

  if (service === null) {
    return { statusCode: 200, payload: await createNeonLogCatalogSnapshot(projectRoot) };
  }

  if (!isNeonLogServiceId(service)) {
    return { statusCode: 400, payload: { error: "unknown-log-service" } };
  }

  const lines = parseNeonLogTailLines(params.get("lines"));
  if (lines === undefined) {
    return { statusCode: 400, payload: { error: "invalid-log-lines" } };
  }

  return { statusCode: 200, payload: await readNeonLogTail(projectRoot, { service, lines }) };
}

function isDirectLoopbackPeer(request: IncomingMessage): boolean {
  const forwarded = proxyHintHeaders.some((header) => request.headers[header] !== undefined);
  return !forwarded && isLoopbackRemoteAddress(request.socket.remoteAddress);
}
