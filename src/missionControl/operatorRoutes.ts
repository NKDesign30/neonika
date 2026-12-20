// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import type { IncomingMessage } from "node:http";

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
// They show service logs, device sessions and approval previews. Who may ask
// is decided for every route before this point (gateway/peerAccess.ts): a
// direct loopback client, or a remote one with the gateway token.

export interface INeonOperatorViewRequest {
  readonly projectRoot: string;
  readonly requestUrl: URL;
  readonly request: IncomingMessage;
}

export interface INeonOperatorViewResponse {
  readonly statusCode: number;
  readonly payload: unknown;
}

const operatorViewPaths: ReadonlySet<string> = new Set(["/api/neon-approvals", "/api/neon-nodes/devices", "/api/neon-logs"]);

/** The answer for an operator view route, or undefined when the path is not one. */
export async function resolveNeonOperatorViewResponse(input: INeonOperatorViewRequest): Promise<INeonOperatorViewResponse | undefined> {
  const pathname = input.requestUrl.pathname;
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
