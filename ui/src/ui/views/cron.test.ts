// @vitest-environment jsdom
// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { render, type TemplateResult } from "lit";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { i18n } from "../../i18n/index.js";
import {
  cronBadgeStatus,
  cronCursorLabel,
  cronGateLabel,
  cronStateLabel,
  cronTickSummary,
  renderCronJobTable,
  renderCronProposals,
  type CronJob,
  type CronSnapshot,
} from "./cron.js";

function snapshot(overrides: Partial<CronSnapshot> = {}): CronSnapshot {
  return {
    gate: { enabled: false, reason: "timer-disabled", envKey: "NEON_CRON_TIMER_ENABLED" },
    cursorPresent: false,
    cursor: { ticks: 0, emitted: {} },
    jobs: [],
    daemonStale: false,
    safety: { agentExecuted: false, outboundSent: false, wroteLiveRun: false },
    ...overrides,
  };
}

describe("cron daemon operator copy", () => {
  it("reports a not-running daemon as an idle optional loop", () => {
    const cron = snapshot();
    expect(cronStateLabel(cron)).toBe("not running");
    expect(cronBadgeStatus(cron)).toBe("idle");
    expect(cronTickSummary(cron)).toBe("no ticks yet");
    expect(cronGateLabel(cron)).toBe("shadow");
    expect(cronCursorLabel(cron)).toBe("absent · never ticked");
  });

  it("reports an alive daemon with tick/run counts and an armed gate", () => {
    const cron = snapshot({
      gate: { enabled: true, reason: "timer-enabled", envKey: "NEON_CRON_TIMER_ENABLED" },
      cursorPresent: true,
      cursor: { ticks: 3, lastTickAt: "2026-06-05T13:00:00.000Z", emitted: { demo: "2026-06-05T12:45:00.000Z" } },
      daemon: {
        pid: 4242,
        alive: true,
        gateEnabled: true,
        intervalMs: 900_000,
        startedAt: "2026-06-05T12:00:00.000Z",
        lastTickAt: "2026-06-05T13:00:00.000Z",
        nextTickAt: "2026-06-05T13:15:00.000Z",
        tickCount: 3,
        dueIntentsLastTick: 2,
        catchupIntentsLastTick: 1,
        createdRunsTotal: 6,
        createdWorkspaceNotesTotal: 4,
      },
    });
    expect(cronStateLabel(cron)).toBe("alive");
    expect(cronBadgeStatus(cron)).toBe("ok");
    expect(cronGateLabel(cron)).toBe("armed");
    expect(cronTickSummary(cron)).toBe("3 tick(s) · 2 due last tick · 1 catch-up last tick · 6 shadow run(s) created · 4 workspace note(s)");
    expect(cronCursorLabel(cron)).toBe("present · tick #3 · last 2026-06-05T13:00:00.000Z");
  });

  it("flags a stale daemon as a warning, not a healthy one", () => {
    const cron = snapshot({
      daemonStale: true,
      daemon: {
        pid: 1,
        alive: true,
        gateEnabled: true,
        intervalMs: 900_000,
        startedAt: "2026-06-05T12:00:00.000Z",
        nextTickAt: "2026-06-05T12:30:00.000Z",
        tickCount: 1,
        dueIntentsLastTick: 0,
        catchupIntentsLastTick: 0,
        createdRunsTotal: 0,
        createdWorkspaceNotesTotal: 0,
      },
    });
    expect(cronStateLabel(cron)).toBe("alive · stale");
    expect(cronBadgeStatus(cron)).toBe("warn");
  });

  it("prefers the running daemon's own gate over the status reader's env", () => {
    const cron = snapshot({
      gate: { enabled: false, reason: "timer-disabled", envKey: "NEON_CRON_TIMER_ENABLED" },
      daemon: {
        pid: 7,
        alive: true,
        gateEnabled: true,
        intervalMs: 900_000,
        startedAt: "2026-06-05T12:00:00.000Z",
        tickCount: 4,
        dueIntentsLastTick: 0,
        catchupIntentsLastTick: 0,
        createdRunsTotal: 2,
        createdWorkspaceNotesTotal: 2,
      },
    });
    expect(cronGateLabel(cron)).toBe("armed");
  });

  it("reports a cleanly stopped daemon as idle", () => {
    const cron = snapshot({
      daemon: {
        pid: 1,
        alive: false,
        gateEnabled: true,
        intervalMs: 900_000,
        startedAt: "2026-06-05T12:00:00.000Z",
        tickCount: 2,
        dueIntentsLastTick: 0,
        catchupIntentsLastTick: 0,
        createdRunsTotal: 4,
        createdWorkspaceNotesTotal: 4,
        stoppedAt: "2026-06-05T12:40:00.000Z",
      },
    });
    expect(cronStateLabel(cron)).toBe("stopped");
    expect(cronBadgeStatus(cron)).toBe("idle");
  });
});

// Fixtures follow the JSON /api/neon-cron returns
// (src/missionControl/cronDaemonStatusPanel.ts).
const NOW = Date.parse("2026-06-02T12:00:00.000Z");

function mount(template: TemplateResult): HTMLElement {
  const host = document.createElement("div");
  render(template, host);
  return host;
}

function text(host: Element | null | undefined): string {
  return (host?.textContent ?? "").replace(/\s+/g, " ").trim();
}

function row(host: HTMLElement, id: string): HTMLElement {
  const found = host.querySelector<HTMLElement>(`tr[data-job="${id}"]`);
  if (!found) throw new Error(`row ${id} missing`);
  return found;
}

function cells(host: HTMLElement, id: string): readonly string[] {
  return [...row(host, id).querySelectorAll("td")].map((cell) => text(cell));
}

const zoned: CronJob = {
  id: "morning-brief",
  label: "Morning brief",
  schedule: "0 9 * * *",
  scheduleKind: "cron",
  timeZone: "Europe/Berlin",
  state: "ready",
  nextRunAt: "2026-06-03T07:00:00.000Z",
  lastEmittedWindow: "2026-06-02T07:00:00.000Z",
  promptPreview: "Summarise the open tickets and the calendar.",
  agentId: "main",
  activeHours: { start: "08:00", end: "18:00" },
  quiet: true,
  failures: 0,
};
const oneShot: CronJob = {
  id: "once",
  label: "One-off",
  schedule: "at:2026-06-02T14:00:00.000Z",
  scheduleKind: "at",
  oneShotAt: "2026-06-02T14:00:00.000Z",
  timeZone: "America/New_York",
  state: "ready",
  nextRunAt: "2026-06-02T14:00:00.000Z",
  quiet: false,
  failures: 0,
};
const paused: CronJob = {
  id: "flaky",
  schedule: "*/30 * * * *",
  scheduleKind: "cron",
  timeZone: "UTC",
  state: "disabled",
  // The server still computes the slot; a paused job does not run it.
  nextRunAt: "2026-06-02T12:30:00.000Z",
  quiet: false,
  failures: 5,
  pausedAt: "2026-06-02T11:50:00.000Z",
  lastFailure: "turn failed with [REDACTED]",
};
const retrying: CronJob = {
  id: "retrying",
  schedule: "*/30 * * * *",
  scheduleKind: "cron",
  state: "ready",
  nextRunAt: "2026-06-02T12:30:00.000Z",
  quiet: false,
  failures: 2,
  backoffUntil: "2026-06-02T12:05:00.000Z",
};
const legacy: CronJob = {
  id: "legacy",
  schedule: "every-30m",
  scheduleKind: "interval",
  intervalMinutes: 30,
  state: "ready",
  nextRunAt: "2026-06-02T12:30:00.000Z",
  quiet: false,
  failures: 0,
};

describe("cron job table", () => {
  // Jobs without a zone show the viewer's time; pin one so the expectations hold on any host.
  beforeAll(() => {
    vi.stubEnv("TZ", "Europe/Berlin");
    i18n.setLocale("de");
  });
  afterAll(() => {
    i18n.setLocale("en");
    vi.unstubAllEnvs();
  });

  it("shows prompt, agent, zone, active hours, quiet flag and the next run in the job's local time", () => {
    const host = mount(renderCronJobTable([zoned], [], "de", NOW));
    const [job, schedule, next, last, failures, state] = cells(host, "morning-brief");
    expect(job).toBe("Morning brief Summarise the open tickets and the calendar. @main · morning-brief");
    expect(schedule).toBe("0 9 * * * Europe/Berlin · aktiv 08:00–18:00 · leise");
    expect(next).toBe("Mi., 03.06., 09:00 MESZ in 19 Std.");
    expect(last).toBe("vor 5 Std.");
    expect(failures).toBe("0");
    expect(state).toBe("bereit");
  });

  it("shows a one-shot job with its date in its own zone", () => {
    const host = mount(renderCronJobTable([oneShot], [], "de", NOW));
    const [, schedule, next, last] = cells(host, "once");
    expect(schedule).toBe("einmalig Di., 02.06., 10:00 GMT-4 · America/New_York");
    expect(next).toBe("Di., 02.06., 10:00 GMT-4 in 2 Std.");
    expect(last).toBe("keiner");
  });

  it("marks a one-shot job done once it ran, and missed when its time passed without a run", () => {
    const pastOneShot: CronJob = {
      id: "done",
      schedule: "at:2026-06-02T11:00:00.000Z",
      scheduleKind: "at",
      oneShotAt: "2026-06-02T11:00:00.000Z",
      timeZone: "UTC",
      state: "ready",
      quiet: false,
      failures: 0,
    };
    const done: CronJob = { ...pastOneShot, lastEmittedWindow: "2026-06-02T11:00:00.000Z" };
    const missed: CronJob = { ...pastOneShot, id: "missed" };
    const host = mount(renderCronJobTable([done, missed], [], "de", NOW));
    expect(cells(host, "done")[5]).toBe("erledigt");
    expect(cells(host, "missed")[5]).toBe("verpasst");
  });

  it("marks a paused job with its failure count and reason, and a retrying job with its backoff", () => {
    const host = mount(renderCronJobTable([paused, retrying], [], "de", NOW));
    const [, , pausedNext, , pausedFailures, pausedState] = cells(host, "flaky");
    expect(pausedNext).toBe("—");
    expect(pausedFailures).toBe("5");
    expect(pausedState).toBe("pausiert seit Di., 02.06., 11:50 UTC turn failed with [REDACTED]");

    const [, schedule, next, , failures, state] = cells(host, "retrying");
    expect(schedule).toBe("*/30 * * * * UTC");
    expect(next).toBe("Di., 02.06., 12:30 UTC in 30 Min. neuer Versuch ab Di., 02.06., 12:05 UTC");
    expect(failures).toBe("2");
    expect(state).toBe("bereit");
  });

  it("keeps interval jobs from before zones in the viewer's time", () => {
    const host = mount(renderCronJobTable([legacy], [{ id: "legacy", label: "Legacy interval" }], "de", NOW));
    const [job, schedule, next] = cells(host, "legacy");
    expect(job).toBe("Legacy interval legacy");
    expect(schedule).toBe("alle 30 Min.");
    expect(next).toBe("Di., 02.06., 14:30 in 30 Min.");
  });

  it("says when there are no jobs", () => {
    expect(text(mount(renderCronJobTable([], [], "de", NOW)).querySelector("tbody"))).toBe("Noch nichts vorhanden");
  });
});

describe("cron proposals", () => {
  beforeAll(() => {
    i18n.setLocale("de");
  });
  afterAll(() => {
    i18n.setLocale("en");
  });

  it("says the cron API does not carry proposals instead of showing an empty list", () => {
    expect(text(mount(renderCronProposals(undefined, "de", NOW)).querySelector(".card__body"))).toBe(
      "Die Cron-API liefert keine Vorschläge.",
    );
  });

  it("lists proposals waiting for the owner, or says there are none", () => {
    expect(text(mount(renderCronProposals([], "de", NOW)).querySelector(".card__body"))).toBe("Keine Vorschläge offen.");
    const host = mount(
      renderCronProposals(
        [
          {
            id: "weekly-review",
            label: "Weekly review",
            promptPreview: "Collect the merged changes of the week.",
            agentId: "main",
            schedule: "0 17 * * 5",
            timeZone: "Europe/Berlin",
            proposedAt: "2026-06-02T11:00:00.000Z",
          },
        ],
        "de",
        NOW,
      ),
    );
    expect(text(host.querySelector("[data-proposal=\"weekly-review\"]"))).toBe(
      "Weekly review Collect the merged changes of the week. @main · 0 17 * * 5 · Europe/Berlin · vorgeschlagen vor 1 Std.",
    );
  });
});
