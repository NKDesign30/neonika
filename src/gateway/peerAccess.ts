import type { IncomingMessage } from "node:http";

import { authorizeNeonHttpMutation, isLoopbackRemoteAddress } from "./httpMutationAuth.js";

// Which requests the gateway answers for a peer that is not a direct loopback
// client: deny by default. The Host allowlist (hostAllowlist.ts) only stops DNS
// rebinding; any client that reaches the port can send a loopback name. This
// check reads the socket peer instead.
//
// A direct loopback client (loopback socket, no forwarding headers) reaches
// every route, as before. Any other peer reaches only:
// - protocol discovery, which carries no operator data;
// - the two node-runner routes, which check the runner's device session
//   (session id and secret headers) themselves;
// - every other route with the gateway token (NEON_GATEWAY_HTTP_MUTATION_TOKEN,
//   `Authorization: Bearer` or `x-neon-gateway-token`), which the write routes
//   check again.
// Everything else, including routes added later, answers 403 for reads and 401
// for writes. A request that a local reverse proxy relays (forwarding headers)
// counts as remote, because its socket peer is loopback too; a proxy that sends
// none of these headers is indistinguishable from a local client.

const proxyHintHeaders = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "via", "cf-connecting-ip", "true-client-ip"] as const;

/** Routes a remote peer reaches without the gateway token, by method. */
const remoteRoutes: ReadonlyMap<string, string> = new Map([
  ["/api/neon-gateway/protocol", "GET"],
  ["/api/neon-nodes/transport/poll", "GET"],
  ["/api/neon-nodes/transport/results", "POST"]
]);

export type TNeonGatewayPeerAccess =
  | { readonly allowed: true; readonly reason: "loopback" | "remote-route" | "gateway-token" }
  | { readonly allowed: false; readonly statusCode: 401 | 403; readonly error: "loopback-only" | "neon-http-mutation-auth-required" };

export function decideNeonGatewayPeerAccess(
  request: IncomingMessage,
  pathname: string,
  env: NodeJS.ProcessEnv = process.env
): TNeonGatewayPeerAccess {
  if (isNeonDirectLoopbackPeer(request)) {
    return { allowed: true, reason: "loopback" };
  }
  const method = request.method ?? "GET";
  if (remoteRoutes.get(pathname) === method) {
    return { allowed: true, reason: "remote-route" };
  }
  const token = authorizeNeonHttpMutation({
    env,
    headers: request.headers,
    ...(request.socket.remoteAddress ? { remoteAddress: request.socket.remoteAddress } : {})
  });
  if (token.state === "authorized" && token.mode === "configured-token") {
    return { allowed: true, reason: "gateway-token" };
  }
  return method === "GET" || method === "HEAD"
    ? { allowed: false, statusCode: 403, error: "loopback-only" }
    : { allowed: false, statusCode: 401, error: "neon-http-mutation-auth-required" };
}

/** Loopback socket and no forwarding headers: a client on this machine, not one a local proxy relays. */
export function isNeonDirectLoopbackPeer(request: IncomingMessage): boolean {
  const forwarded = proxyHintHeaders.some((header) => request.headers[header] !== undefined);
  return !forwarded && isLoopbackRemoteAddress(request.socket.remoteAddress);
}
