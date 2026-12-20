// @vitest-environment jsdom
// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { render } from "lit";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { i18n, tCount } from "../../i18n/index.js";
import { approvalBadgeTone, filterApprovals, renderApprovalInbox, type ApprovalInbox } from "./approvals.js";
import { contactLabel, currentSession, renderDeviceOverview, type DeviceOverview } from "./devices.js";
import {
  filterLogLines,
  liveLogSources,
  renderLogTail,
  resolveLogSource,
  staleLogSources,
  type LogCatalog,
  type LogTail,
  type LogViewHandlers,
  type LogViewState,
} from "./logs.js";
import { renderUsage, type UsageViewData } from "./usage.js";

// Fixtures follow the JSON the gateway returns (shapes from
// src/missionControl/*.ts, src/nodes/neonNodeDeviceOverview.ts and
// /api/neon-usage).
const NOW = Date.parse("2026-11-08T12:00:00.000Z");
const noop = (): void => undefined;

function mount(template: ReturnType<typeof renderUsage>): HTMLElement {
  const host = document.createElement("div");
  render(template, host);
  return host;
}

function text(host: HTMLElement): string {
  return (host.textContent ?? "").replace(/\s+/g, " ").trim();
}

// Times render in the viewer's zone; pin one so the expectations hold on any host.
beforeAll(() => {
  vi.stubEnv("TZ", "Europe/Berlin");
  i18n.setLocale("de");
});

afterAll(() => {
  i18n.setLocale("en");
  vi.unstubAllEnvs();
});

const inbox: ApprovalInbox = {
  state: "ready",
  generatedAt: "2026-11-08T12:00:00.000Z",
  totals: { items: 3, open: 1, expired: 1, done: 1 },
  sources: [
    { source: "delivery", state: "ready", items: 1 },
    { source: "runner-service", state: "unreadable", items: 0 },
    { source: "node-action", state: "ready", items: 1 },
    { source: "plan", state: "ready", items: 1 },
  ],
  items: [
    {
      id: "delivery:dq-1",
      source: "delivery",
      state: "open",
      status: "pending",
      subject: "discord",
      preview: "Antwort an den Kanal",
      agentId: "main",
      createdAt: "2026-11-08T11:58:00.000Z",
    },
    {
      id: "plan:planExpiredBBBBBBBBB",
      source: "plan",
      state: "expired",
      status: "pending",
      subject: "discord",
      preview: "Plan: erst lesen, dann bauen",
      createdAt: "2026-11-07T11:00:00.000Z",
      expiresAt: "2026-11-07T11:30:00.000Z",
    },
    {
      id: "node-action:node-action-1",
      source: "node-action",
      state: "done",
      status: "approve",
      subject: "file.write",
      deviceId: "studio-mac",
      createdAt: "2026-11-06T13:36:05.223Z",
      decidedAt: "2026-11-06T13:36:05.230Z",
    },
  ],
};

describe("approval inbox view", () => {
  it("filters by state and maps outcomes to badge tones", () => {
    expect(filterApprovals(inbox.items, "open").map((item) => item.id)).toEqual(["delivery:dq-1"]);
    expect(filterApprovals(inbox.items, "all")).toHaveLength(3);
    expect(inbox.items.map(approvalBadgeTone)).toEqual(["pending", "idle", "done"]);
    expect(approvalBadgeTone({ ...inbox.items[2]!, status: "reject" })).toBe("error");
  });

  it("renders open items in German with counts, previews and unreadable sources", () => {
    const host = mount(renderApprovalInbox(inbox, "open", noop, noop, "de", NOW));
    const content = text(host);

    expect(content).toContain("Freigaben");
    expect(content).toContain("1 offen · 1 abgelaufen · 1 erledigt");
    expect(content).toContain("Antwort an den Kanal");
    expect(content).toContain("wartet");
    expect(content).toContain("Runner-Dienst nicht lesbar");
    expect(host.querySelectorAll("tbody tr[data-approval]")).toHaveLength(1);
    expect(content).not.toContain("approvals.");
  });

  it("shows decided items with their decision and an empty open filter honestly", () => {
    const done = text(mount(renderApprovalInbox(inbox, "done", noop, noop, "de", NOW)));
    expect(done).toContain("Geräteaktion");
    expect(done).toContain("freigegeben");
    expect(done).toContain("studio-mac");

    const empty = text(mount(renderApprovalInbox({ ...inbox, items: [] }, "open", noop, noop, "de", NOW)));
    expect(empty).toContain("Nichts offen");
  });

  it("labels an expired item as expired, not as still waiting", () => {
    const host = mount(renderApprovalInbox(inbox, "expired", noop, noop, "de", NOW));
    const content = text(host);
    expect(host.querySelector("tbody .badge")?.textContent?.trim()).toBe("abgelaufen");
    expect(host.querySelector("tbody td:last-child")?.textContent?.trim()).toBe("gestern");
    expect(content).not.toContain("wartet");
    expect(content).not.toContain("läuft ab");
  });
});

const devices: DeviceOverview = {
  state: "active",
  generatedAt: "2026-11-08T12:00:00.000Z",
  totals: { devices: 2, activeDevices: 1, sessions: 3, activeSessions: 1, expiredSessions: 2 },
  contactWindow: { state: "read", polls: 4300, since: "2026-11-08T05:30:00.000Z", truncated: true },
  devices: [
    {
      deviceId: "studio-mac",
      displayName: "Studio Mac",
      state: "active",
      lastContactAt: "2026-11-08T11:59:00.000Z",
      sessions: [
        {
          sessionId: "device-session-new",
          state: "active",
          role: "node",
          grantedScopes: ["node.heartbeat", "node.status", "file.read"],
          blockedScopes: [{ scope: "file.write", reason: "approval-required" }],
          acceptedAt: "2026-11-03T14:36:36.090Z",
          expiresAt: "2026-12-03T14:36:36.090Z",
          lastContactAt: "2026-11-08T11:59:00.000Z",
        },
        {
          sessionId: "device-session-old",
          state: "expired",
          role: "node",
          grantedScopes: ["node.heartbeat"],
          blockedScopes: [],
          acceptedAt: "2026-08-10T13:33:35.080Z",
          expiresAt: "2026-09-09T13:33:35.080Z",
        },
      ],
    },
    {
      deviceId: "build-box",
      displayName: "Build Box",
      state: "expired",
      sessions: [
        {
          sessionId: "device-session-srv",
          state: "expired",
          role: "node",
          grantedScopes: ["browser.read"],
          blockedScopes: [],
          acceptedAt: "2026-10-28T10:31:56.570Z",
          expiresAt: "2026-11-07T10:31:56.570Z",
        },
      ],
    },
  ],
};

describe("device overview view", () => {
  it("picks the active session and labels contact honestly", () => {
    expect(currentSession(devices.devices[0]!)?.sessionId).toBe("device-session-new");
    expect(contactLabel(devices.devices[0]!, devices, "de", NOW)).toBe("vor 1 Min.");
    expect(contactLabel(devices.devices[1]!, devices, "de", NOW)).toBe("kein Kontakt seit So., 08.11., 06:30");
  });

  it("renders device cards with scopes, blocked scopes and expired session counts", () => {
    const host = mount(renderDeviceOverview(devices, noop, "de", NOW));
    const content = text(host);

    expect(content).toContain("1 von 2 Geräten aktiv · 3 Sessions");
    expect(content).toContain("Kontakt erfasst seit 06:30:00");
    expect(host.querySelectorAll(".nodecard")).toHaveLength(2);
    expect(content).toContain("file.read");
    expect(content).toContain("file.write · gesperrt");
    expect(content).toContain("1 abgelaufene Session");
    expect(content).not.toContain("1 abgelaufene Sessions");
    expect(content).not.toMatch(/fingerprint|devices\./i);
  });
});

const catalog: LogCatalog = {
  state: "ready",
  generatedAt: "2026-11-08T12:00:00.000Z",
  defaultLines: 200,
  maxLines: 500,
  staleAfterMs: 86_400_000,
  services: [
    {
      id: "runtime",
      label: "Runtime",
      stream: "stdout",
      available: true,
      serviceState: "running",
      lastWrittenAt: "2026-11-08T11:59:00.000Z",
      live: true,
    },
    {
      id: "node-runner",
      label: "Node Runner",
      stream: "stdout",
      available: true,
      serviceState: "idle",
      lastWrittenAt: "2026-11-08T03:00:00.000Z",
      live: true,
    },
    {
      id: "runtime-stderr",
      label: "Runtime",
      stream: "stderr",
      available: true,
      serviceState: "not-loaded",
      lastWrittenAt: "2026-07-23T10:00:00.000Z",
      live: false,
    },
    {
      id: "node-runner-stderr",
      label: "Node Runner",
      stream: "stderr",
      available: true,
      serviceState: "running",
      lastWrittenAt: "2026-11-05T16:04:00.000Z",
      live: false,
    },
  ],
};
const tail: LogTail = {
  state: "ready",
  generatedAt: "2026-11-08T12:00:00.000Z",
  service: { id: "runtime", label: "Runtime", stream: "stdout" },
  requestedLines: 200,
  truncated: true,
  lastWrittenAt: "2026-11-08T11:59:00.000Z",
  stale: false,
  lines: [
    { text: "Mission Control server: ready", at: "2026-11-08T11:00:00.000Z" },
    { text: "slow tick", at: "2026-11-08T11:00:05.000Z", level: "warn" },
    { text: "token [REDACTED]", at: "2026-11-08T11:00:09.000Z", level: "error" },
  ],
};
const handlers: LogViewHandlers = {
  onService: noop,
  onLevel: noop,
  onQuery: noop,
  onTogglePause: noop,
  onToggleStale: noop,
  onRefresh: noop,
  onScroll: noop,
};
const liveView: LogViewState = { service: "runtime", level: "all", query: "", paused: false, showStale: false };

describe("log tail view", () => {
  it("offers live sources by default and stale ones only on request", () => {
    expect(liveLogSources(catalog).map((source) => source.id)).toEqual(["runtime", "node-runner"]);
    expect(staleLogSources(catalog).map((source) => source.id)).toEqual(["runtime-stderr", "node-runner-stderr"]);
    expect(resolveLogSource(catalog, "runtime-stderr", false)).toBe("runtime");
    expect(resolveLogSource(catalog, "runtime-stderr", true)).toBe("runtime-stderr");
    expect(resolveLogSource(catalog, "unknown-source", true)).toBe("runtime");
    expect(resolveLogSource({ ...catalog, services: catalog.services.filter((source) => !source.live) }, null, true)).toBeNull();
  });

  it("filters by level and text", () => {
    expect(filterLogLines(tail.lines, "errors", "")).toHaveLength(1);
    expect(filterLogLines(tail.lines, "problems", "")).toHaveLength(2);
    expect(filterLogLines(tail.lines, "all", "TICK").map((line) => line.text)).toEqual(["slow tick"]);
  });

  it("renders a live source in the viewer's time with the filter applied", () => {
    const host = mount(renderLogTail({ catalog, tail }, { ...liveView, level: "problems" }, handlers, "de", NOW));
    const content = text(host);

    expect(content).toContain("Live · Runtime · 2 von 3 Zeilen");
    expect(content).toContain("ältere Zeilen nicht geladen");
    expect(host.querySelectorAll(".logline")).toHaveLength(2);
    expect(host.querySelector(".logline__t")?.textContent).toBe("12:00:05");
    expect([...host.querySelectorAll("option")].map((option) => option.textContent?.trim())).toEqual(["Runtime", "Node Runner"]);
    expect(content).toContain("Veraltete Quellen (2)");
  });

  it("does not call a fresh file live when its service is not running here", () => {
    const stopped: LogCatalog = {
      ...catalog,
      services: catalog.services.map((source) =>
        source.id === "runtime" ? { ...source, serviceState: "not-loaded", live: false } : source,
      ),
    };
    const host = mount(renderLogTail({ catalog: stopped, tail }, { ...liveView, showStale: true }, handlers, "de", NOW));
    const content = text(host);

    expect(content).toContain("Runtime · zuletzt geschrieben vor 1 Min. · läuft nicht auf diesem Host · 3 von 3 Zeilen");
    expect(content).not.toContain("Live");
    expect(content).not.toContain("Veraltet ·");
    expect(host.querySelector(".dot--pulse")).toBeNull();
    expect(content).not.toContain("Pausieren");
  });

  it("keeps the resume button on a paused tail whose source stopped being live", () => {
    const stopped: LogCatalog = {
      ...catalog,
      services: catalog.services.map((source) =>
        source.id === "runtime" ? { ...source, serviceState: "not-loaded", live: false } : source,
      ),
    };
    const host = mount(renderLogTail({ catalog: stopped, tail }, { ...liveView, paused: true, showStale: true }, handlers, "de", NOW));

    expect(text(host)).toContain("Fortsetzen");
  });

  it("labels an old source as stale with its age, never as live", () => {
    const old: LogTail = {
      ...tail,
      service: { id: "runtime-stderr", label: "Runtime", stream: "stderr" },
      lastWrittenAt: "2026-07-23T10:00:00.000Z",
      stale: true,
    };
    const host = mount(renderLogTail({ catalog, tail: old }, { ...liveView, service: "runtime-stderr", showStale: true }, handlers, "de", NOW));
    const content = text(host);

    expect(content).toContain("Veraltet · Runtime · stderr · zuletzt geschrieben vor 4 Monaten · läuft nicht auf diesem Host · 3 von 3 Zeilen");
    expect(content).not.toContain("Live");
    expect(host.querySelector(".dot--pulse")).toBeNull();
    // Nothing to pause on a tail that is not live.
    expect(content).not.toContain("Pausieren");
    expect(host.querySelector("optgroup")?.getAttribute("label")).toBe("Veraltet");
    // Intl puts a no-break space into "vor 4 Monaten"; compare normalised text.
    expect([...host.querySelectorAll("optgroup option")].map((option) => (option.textContent ?? "").replace(/\s+/g, " ").trim())).toEqual([
      "Runtime · stderr · vor 4 Monaten",
      "Node Runner · stderr · vor 3 Tagen",
    ]);
  });

  it("shows an honest empty state when nothing on this host is live", () => {
    const quiet: LogCatalog = { ...catalog, services: catalog.services.filter((source) => !source.live) };
    const content = text(mount(renderLogTail({ catalog: quiet, tail: null }, { ...liveView, service: null }, handlers, "de", NOW)));

    expect(content).toContain("Keine aktive Logquelle auf diesem Host");
    expect(content).toContain("Veraltete Quellen (2)");
    expect(content).not.toContain("Live");
  });

  it("drops time and level columns a source does not carry", () => {
    const bare: LogTail = { ...tail, truncated: false, lines: [{ text: "Recovery cards: 0" }, { text: "Stop: Ctrl+C" }] };
    const host = mount(renderLogTail({ catalog, tail: bare }, liveView, handlers, "de", NOW));

    expect(host.querySelector(".logwrap")?.classList.contains("logwrap--cols-m")).toBe(true);
    expect(host.querySelectorAll(".logline__t, .logline__lvl")).toHaveLength(0);
    expect(host.querySelectorAll(".logline")).toHaveLength(2);
  });

  it("states why a source cannot be read instead of showing an empty log", () => {
    const denied: LogTail = { ...tail, state: "unavailable", reason: "source-unreadable", truncated: false, stale: true, lines: [] };
    const content = text(mount(renderLogTail({ catalog, tail: denied }, liveView, handlers, "de", NOW)));
    expect(content).toContain("Logdatei nicht lesbar");
    expect(content).not.toContain("Veraltet ·");
    expect(content).not.toContain("Live ·");
  });
});


const usage: UsageViewData = {
  usage: {
    state: "ready",
    runCount: 100,
    tokens: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
    byAgent: [{ agentId: "main", runCount: 100, tokens: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 } }],
    byChannel: [
      { channel: "cli", runCount: 78, tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
      { channel: "discord", runCount: 22, tokens: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 } },
    ],
  },
  sessions: { totals: { completedRuns: 90, failedRuns: 10, suppressedDeliveries: 22 } },
};

describe("usage view", () => {
  it("renders token sums, breakdowns and run outcomes without a plan card", () => {
    const host = mount(renderUsage(usage, noop, "de"));
    const content = text(host);

    expect(content).toContain("100 Runs · 1.500 Tokens");
    expect(content).toContain("@main");
    expect(content).toContain("discord");
    expect(content).toContain("Abgeschlossen");
    expect(host.querySelector('[role="meter"]')).toBeNull();
    expect(content).not.toContain("usage.");
  });
});

describe("counted nouns", () => {
  afterAll(() => {
    i18n.setLocale("de");
  });

  it("picks singular and plural per locale and falls back to other", () => {
    expect(tCount("devices.sessionCount", 1, "1")).toBe("1 Session");
    expect(tCount("usage.runCount", 4, "4")).toBe("4 Runs");
    i18n.setLocale("en");
    expect(tCount("devices.sessionCount", 1, "1")).toBe("1 session");
    // Slovenian "few" has no string of its own: falls back to the plural.
    i18n.setLocale("sl");
    expect(tCount("devices.sessionCount", 3, "3")).toBe("3 sessions");
  });
});
