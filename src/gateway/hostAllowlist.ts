// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// Gateway-wide Host check against DNS rebinding. A page on a foreign domain
// that re-resolves to 127.0.0.1 reaches the loopback listener with its own name
// in the Host header; only loopback names and one configured host get through.
//
// Loopback names pass with any port: an SSH tunnel (`127.0.0.1:8797` on a
// laptop to `127.0.0.1:8798` on the host) forwards its own local port. A host
// set in NEON_GATEWAY_ALLOWED_HOST passes as well, with its port when it names
// one (`mc.example.org:8443`), with any port otherwise. A request without a
// Host header is refused: every HTTP/1.1 client sends one.
//
// This is DNS-rebinding protection, not access control: any client that can
// reach the port may send a loopback name in its Host header. Routes that must
// stay on this machine check the socket peer instead (operatorRoutes.ts).

export const NEON_GATEWAY_ALLOWED_HOST_ENV = "NEON_GATEWAY_ALLOWED_HOST";

const loopbackHostNames: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

export interface INeonGatewayHostPolicy {
  allows(hostHeader: string | undefined): boolean;
}

interface IParsedHost {
  readonly name: string;
  readonly port?: string;
}

export function resolveNeonGatewayHostPolicy(env: Readonly<Record<string, string | undefined>> = process.env): INeonGatewayHostPolicy {
  const configured = parseHost(env[NEON_GATEWAY_ALLOWED_HOST_ENV]);

  return {
    allows: (hostHeader) => {
      const host = parseHost(hostHeader);
      if (!host) {
        return false;
      }
      if (loopbackHostNames.has(host.name)) {
        return true;
      }

      return configured !== undefined && host.name === configured.name && (configured.port === undefined || host.port === configured.port);
    }
  };
}

/**
 * One line for the startup log and Doctor when NEON_GATEWAY_ALLOWED_HOST is set
 * but names no host (a scheme, a path, a list, a bare IPv6 address): the policy
 * then allows loopback names only, and every request under that name gets 421.
 * The value itself stays out of the line.
 */
export function describeNeonGatewayAllowedHostProblem(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const raw = env[NEON_GATEWAY_ALLOWED_HOST_ENV];
  if (raw === undefined || raw.trim() === "" || parseHost(raw)) {
    return undefined;
  }

  return `${NEON_GATEWAY_ALLOWED_HOST_ENV} is set but is not a host name (expected name, name:port or [v6]:port, without scheme, path or list); only loopback names are allowed.`;
}

// `name[:port]` or `[v6]:port`, lowercased. Anything else (userinfo, paths,
// spaces, a non-numeric port) is not a host.
function parseHost(raw: string | undefined): IParsedHost | undefined {
  const value = raw?.trim().toLowerCase();
  if (!value) {
    return undefined;
  }

  const match = /^(\[[0-9a-f:.]{2,45}\]|[a-z0-9.-]{1,253})(?::(\d{1,5}))?$/u.exec(value);
  if (!match?.[1]) {
    return undefined;
  }

  return { name: match[1], ...(match[2] ? { port: match[2] } : {}) };
}
