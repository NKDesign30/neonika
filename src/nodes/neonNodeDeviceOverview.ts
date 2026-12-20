// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { redactNeonOperatorLabel, redactNeonOperatorTimestamp } from "../missionControl/operatorText.js";
import { readFileTailLines } from "../text/fileTail.js";
import {
  readNeonNodeDeviceSessionAuthority,
  type INeonNodeDeviceSessionBlockedScope,
  type INeonNodeDeviceSessionSummary,
  type TNeonNodeDeviceSessionScope,
  type TNeonNodeDeviceSessionState
} from "./neonNodeDeviceSessions.js";
import { resolveNeonNodeTransportPaths } from "./neonNodeTransport.js";

// Read-only device/pairing overview for Mission Control
// (GET /api/neon-nodes/devices): device sessions grouped per device with scopes,
// expiry and the last transport poll.
//
// Last contact comes from a bounded tail of node-transport-polls.jsonl. That
// file is append-only and grows with every poll (hundreds of MB on a busy host),
// so reading it whole is not an option; a device without a poll inside the
// window reports no contact rather than a guessed one. Fingerprints, token
// issue ids and the accepting operator stay out of the projection; the names a
// device reports about itself (display name, id, role) and the session ids pass
// the operator redaction, timestamps leave as ISO or redacted.

export type TNeonNodeDeviceOverviewState = "empty" | "active" | "inactive";
export type TNeonNodeDeviceContactWindowState = "read" | "missing" | "unreadable";

export interface INeonNodeDeviceOverviewSession {
  readonly sessionId: string;
  readonly state: TNeonNodeDeviceSessionState;
  readonly role: string;
  readonly grantedScopes: readonly TNeonNodeDeviceSessionScope[];
  readonly blockedScopes: readonly INeonNodeDeviceSessionBlockedScope[];
  readonly acceptedAt: string;
  readonly expiresAt: string;
  readonly lastContactAt?: string;
}

export interface INeonNodeDeviceOverviewDevice {
  readonly deviceId: string;
  readonly displayName: string;
  readonly state: TNeonNodeDeviceSessionState;
  readonly lastContactAt?: string;
  /** Newest active session first, then expired ones, newest first. */
  readonly sessions: readonly INeonNodeDeviceOverviewSession[];
}

export interface INeonNodeDeviceContactWindow {
  readonly state: TNeonNodeDeviceContactWindowState;
  readonly polls: number;
  /** Oldest poll inside the window; contact before it is not visible here. */
  readonly since?: string;
  readonly truncated: boolean;
}

export interface INeonNodeDeviceOverviewSnapshot {
  readonly state: TNeonNodeDeviceOverviewState;
  readonly generatedAt: string;
  readonly totals: {
    readonly devices: number;
    readonly activeDevices: number;
    readonly sessions: number;
    readonly activeSessions: number;
    readonly expiredSessions: number;
  };
  readonly contactWindow: INeonNodeDeviceContactWindow;
  readonly devices: readonly INeonNodeDeviceOverviewDevice[];
}

export interface ICreateNeonNodeDeviceOverviewOptions {
  readonly now?: () => Date;
  /** Bytes read from the end of the poll log. */
  readonly contactWindowBytes?: number;
}

const defaultContactWindowBytes = 2 * 1024 * 1024;
const contactWindowMaxLines = 50_000;

export async function createNeonNodeDeviceOverviewSnapshot(
  projectRoot: string,
  options: ICreateNeonNodeDeviceOverviewOptions = {}
): Promise<INeonNodeDeviceOverviewSnapshot> {
  const now = options.now ?? (() => new Date());
  const [authority, contacts] = await Promise.all([
    readNeonNodeDeviceSessionAuthority(projectRoot, { now }),
    readLastContacts(projectRoot, options.contactWindowBytes ?? defaultContactWindowBytes)
  ]);
  const devices = groupSessionsByDevice(authority.sessions, contacts.lastContactBySession);
  const activeSessions = authority.sessions.filter((session) => session.state === "active").length;
  const activeDevices = devices.filter((device) => device.state === "active").length;

  return {
    state: devices.length === 0 ? "empty" : activeDevices > 0 ? "active" : "inactive",
    generatedAt: authority.generatedAt,
    totals: {
      devices: devices.length,
      activeDevices,
      sessions: authority.sessions.length,
      activeSessions,
      expiredSessions: authority.sessions.length - activeSessions
    },
    contactWindow: contacts.window,
    devices
  };
}

function groupSessionsByDevice(
  sessions: readonly INeonNodeDeviceSessionSummary[],
  lastContactBySession: ReadonlyMap<string, string>
): readonly INeonNodeDeviceOverviewDevice[] {
  const byDevice = new Map<string, INeonNodeDeviceSessionSummary[]>();
  for (const session of sessions) {
    const list = byDevice.get(session.deviceId) ?? [];
    list.push(session);
    byDevice.set(session.deviceId, list);
  }

  const devices = [...byDevice.entries()].map(([deviceId, deviceSessions]): INeonNodeDeviceOverviewDevice => {
    const ordered = [...deviceSessions].sort(
      (a, b) => rankState(a.state) - rankState(b.state) || b.acceptedAt.localeCompare(a.acceptedAt)
    );
    const projected = ordered.map((session) => projectSession(session, lastContactBySession.get(session.sessionId)));
    const newest = [...deviceSessions].sort((a, b) => b.acceptedAt.localeCompare(a.acceptedAt))[0];
    const lastContactAt = latestIso(projected.map((session) => session.lastContactAt));

    return {
      deviceId: operatorLabel(deviceId),
      displayName: operatorLabel(newest?.displayName ?? deviceId),
      state: projected.some((session) => session.state === "active") ? "active" : "expired",
      ...(lastContactAt ? { lastContactAt } : {}),
      sessions: projected
    };
  });

  return devices.sort(
    (a, b) =>
      rankState(a.state) - rankState(b.state) ||
      (b.lastContactAt ?? "").localeCompare(a.lastContactAt ?? "") ||
      a.displayName.localeCompare(b.displayName)
  );
}

function projectSession(session: INeonNodeDeviceSessionSummary, lastContactAt: string | undefined): INeonNodeDeviceOverviewSession {
  return {
    sessionId: operatorLabel(session.sessionId),
    state: session.state,
    role: operatorLabel(session.requestedRole),
    grantedScopes: session.grantedScopes,
    blockedScopes: session.blockedScopes,
    acceptedAt: redactNeonOperatorTimestamp(session.acceptedAt),
    expiresAt: redactNeonOperatorTimestamp(session.expiresAt),
    ...(lastContactAt ? { lastContactAt } : {})
  };
}

async function readLastContacts(
  projectRoot: string,
  maxBytes: number
): Promise<{ readonly window: INeonNodeDeviceContactWindow; readonly lastContactBySession: ReadonlyMap<string, string> }> {
  const tail = await readFileTailLines(resolveNeonNodeTransportPaths(projectRoot).pollPath, {
    maxLines: contactWindowMaxLines,
    maxBytes
  });
  const lastContactBySession = new Map<string, string>();

  if (tail.state !== "read") {
    return { window: { state: tail.state, polls: 0, truncated: false }, lastContactBySession };
  }

  let since: string | undefined;
  let polls = 0;
  for (const line of tail.lines) {
    const poll = parsePollContact(line);
    if (!poll) {
      continue;
    }
    polls += 1;
    if (since === undefined || poll.heartbeatAt < since) {
      since = poll.heartbeatAt;
    }
    const known = lastContactBySession.get(poll.sessionId);
    if (!known || known < poll.heartbeatAt) {
      lastContactBySession.set(poll.sessionId, poll.heartbeatAt);
    }
  }

  return {
    window: { state: "read", polls, truncated: tail.truncated, ...(since ? { since } : {}) },
    lastContactBySession
  };
}

// Only the two fields the overview needs; the full record parser lives with the
// transport writer.
function parsePollContact(line: string): { readonly sessionId: string; readonly heartbeatAt: string } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const sessionId = record["sessionId"];
  const heartbeatAt = record["heartbeatAt"];
  if (typeof sessionId !== "string" || typeof heartbeatAt !== "string" || !Number.isFinite(Date.parse(heartbeatAt))) {
    return undefined;
  }

  return { sessionId, heartbeatAt: new Date(heartbeatAt).toISOString() };
}

const operatorLabel = redactNeonOperatorLabel;

function latestIso(values: readonly (string | undefined)[]): string | undefined {
  let latest: string | undefined;
  for (const value of values) {
    if (value !== undefined && (latest === undefined || value > latest)) {
      latest = value;
    }
  }
  return latest;
}

function rankState(state: TNeonNodeDeviceSessionState): number {
  return state === "active" ? 0 : 1;
}
