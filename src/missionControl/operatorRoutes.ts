// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import type { IncomingMessage } from "node:http";

import { isLoopbackRemoteAddress } from "../gateway/httpMutationAuth.js";
import { createNeonNodeDeviceOverviewSnapshot } from "../nodes/neonNodeDeviceOverview.js";
import { createNeonApprovalInboxSnapshot } from "./approvalInbox.js";
import {
  createNeonLogCatalogSnapshot,
  isNeonLogServiceId,
  parseNeonLogTailLines,
  readNeonLogTail,
  resolveNeonLogLocations
} from "./logTail.js";

// GET routes of the Mission Control operator views: approvals, devices and
// service logs. All read-only; decisions stay with the owner-checked channels
// (Discord buttons, CLI) and no revoke path exists.
//
// They show service logs, device sessions and approval previews, so they
// answer direct loopback peers only, whatever address the server binds. The
// older device-session and delivery-queue routes carry the same material
// (device fingerprints and the accepting operator, reply previews) and get the
// same lock; their payload stays with the gateway handlers.
//
// The check reads the socket peer, not the Host header, which any client can
// forge. A request with forwarding headers is refused too, because a local
// reverse proxy makes its socket peer loopback. A proxy that sends none of
// these headers is indistinguishable from a local client: do not put these
// routes behind one.

export interface INeonOperatorViewRequest {
  readonly projectRoot: string;
  readonly requestUrl: URL;
  readonly request: IncomingMessage;
}

export interface INeonOperatorViewResponse {
  readonly statusCode: number;
  readonly payload: unknown;
}

const proxyHintHeaders = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "via", "cf-connecting-ip", "true-client-ip"] as const;
const operatorViewPaths: ReadonlySet<string> = new Set(["/api/neon-approvals", "/api/neon-nodes/devices", "/api/neon-logs"]);
const loopbackOnlyPaths: ReadonlySet<string> = new Set([...operatorViewPaths, "/api/neon-nodes/device-sessions", "/api/neon-delivery/queue"]);

/**
 * The answer for an operator view route, a 403 for any loopback-only route a
 * non-loopback peer asks for, or undefined when the gateway's own handler
 * should answer.
 */
export async function resolveNeonOperatorViewResponse(input: INeonOperatorViewRequest): Promise<INeonOperatorViewResponse | undefined> {
  const pathname = input.requestUrl.pathname;
  if (!loopbackOnlyPaths.has(pathname)) {
    return undefined;
  }

  if (!isDirectLoopbackPeer(input.request)) {
    return { statusCode: 403, payload: { error: "loopback-only" } };
  }

  if (!operatorViewPaths.has(pathname)) {
    return undefined;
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
    return { statusCode: 200, payload: await createNeonLogCatalogSnapshot(await resolveNeonLogLocations(projectRoot)) };
  }

  if (!isNeonLogServiceId(service)) {
    return { statusCode: 400, payload: { error: "unknown-log-service" } };
  }

  const lines = parseNeonLogTailLines(params.get("lines"));
  if (lines === undefined) {
    return { statusCode: 400, payload: { error: "invalid-log-lines" } };
  }

  return { statusCode: 200, payload: await readNeonLogTail(await resolveNeonLogLocations(projectRoot), { service, lines }) };
}

function isDirectLoopbackPeer(request: IncomingMessage): boolean {
  const forwarded = proxyHintHeaders.some((header) => request.headers[header] !== undefined);
  return !forwarded && isLoopbackRemoteAddress(request.socket.remoteAddress);
}
