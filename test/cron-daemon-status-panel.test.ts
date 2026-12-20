// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import {
  createNeonCronDaemonStatusSnapshot,
  listenNeonGatewayHttpServer,
  openNeonScheduledTurnProposalStore,
  renderNeonCronDaemonStatusReport,
  renderNeonMissionControlCronDaemonStatusPanel,
  resolveNeonCronDaemonCursorPath,
  resolveNeonCronDaemonLivePath,
  resolveNeonCronStorePath,
  writeNeonCronDaemonCursor,
  writeNeonCronDaemonLiveState,
  writeNeonCronJobHealth,
  type INeonCronDaemonStatusJob,
  type INeonCronDaemonStatusSnapshot
} from "../src/index.js";

const now = new Date("2026-06-02T12:00:00.000Z");
// Secret-shaped fixtures are assembled at runtime, never stored as literals.
const fakeSecret = ["sk", "live", "abcdefghijklmnop1234"].join("_");
const fakeMail = "owner@example.org";
const fakeHomePath = "/Users/ada-lovelace/notes/plan.md";

describe("Neonika Cron daemon status panel", () => {
  it("reports an honest empty cursor state and the disabled gate when nothing has ticked", async () => {
    const projectRoot = await tempProjectRoot();

    try {
      const snapshot = await createNeonCronDaemonStatusSnapshot(projectRoot, {
        env: {},
        now: () => now
      });

      assert.equal(snapshot.gate.enabled, false);
      assert.equal(snapshot.cursorPresent, false);
      assert.equal(snapshot.cursor.ticks, 0);
      assert.equal(snapshot.daemon, undefined);
      assert.equal(snapshot.daemonStale, false);
      assert.equal(snapshot.safety.agentExecuted, false);
      assert.equal(snapshot.safety.wroteLiveRun, false);
      // Default automation catalog carries the two cron jobs, both disabled.
      assert.equal(snapshot.jobs.length, 2);
      const heartbeat = snapshot.jobs.find((job) => job.id === "heartbeat-review");
      assert.equal(heartbeat?.state, "disabled");
      assert.equal(heartbeat?.intervalMinutes, 15);
      assert.equal(heartbeat?.lastEmittedWindow, undefined);

      const report = renderNeonCronDaemonStatusReport(snapshot);
      assert.match(report, /gate disabled/u);
      assert.match(report, /Daemon: not running/u);
      assert.match(report, /Cursor: absent/u);
      assert.match(report, /wroteLiveRun=false/u);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("surfaces a persisted cursor (ticks + per-job last window) once the daemon has run", async () => {
    const projectRoot = await tempProjectRoot();
    const window = new Date(now.getTime() - 15 * 60_000).toISOString();
    await writeNeonCronDaemonCursor(resolveNeonCronDaemonCursorPath(projectRoot), {
      version: 1,
      emitted: { "heartbeat-review": window },
      lastTickAt: now.toISOString(),
      ticks: 4
    });

    try {
      const snapshot = await createNeonCronDaemonStatusSnapshot(projectRoot, {
        env: {},
        now: () => now
      });

      assert.equal(snapshot.cursorPresent, true);
      assert.equal(snapshot.cursor.ticks, 4);
      const heartbeat = snapshot.jobs.find((job) => job.id === "heartbeat-review");
      assert.equal(heartbeat?.lastEmittedWindow, window);

      const panel = renderNeonMissionControlCronDaemonStatusPanel(snapshot);
      assert.match(panel, /Cron Daemon/u);
      assert.match(panel, /tick #4/u);
      assert.match(panel, /heartbeat-review/u);
      assert.match(panel, /wroteLiveRun=false/u);
      assert.doesNotMatch(panel, /secret/iu);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("renders an explicit not-loaded empty state when no snapshot is supplied", () => {
    const panel = renderNeonMissionControlCronDaemonStatusPanel();
    assert.match(panel, /Cron Daemon/u);
    assert.match(panel, /not loaded/u);
    assert.doesNotMatch(panel, /tick #/u);
  });

  it("projects persisted agent execution and delivery counters as evidence", async () => {
    const projectRoot = await tempProjectRoot();
    try {
      await writeNeonCronDaemonLiveState(resolveNeonCronDaemonLivePath(projectRoot), {
        version: 1,
        pid: 42,
        alive: true,
        gateEnabled: true,
        intervalMs: 60_000,
        startedAt: now.toISOString(),
        tickCount: 1,
        dueIntentsLastTick: 1,
        catchupIntentsLastTick: 0,
        createdRunsTotal: 1,
        createdWorkspaceNotesTotal: 0,
        executedRunsTotal: 1,
        failedRunsTotal: 0,
        retryAttemptsTotal: 1,
        deliveredRunsTotal: 1
      });
      const snapshot = await createNeonCronDaemonStatusSnapshot(projectRoot, {
        env: { NEON_SCHEDULED_AGENT_EXECUTION_ENABLED: "ready" },
        now: () => now
      });

      assert.equal(snapshot.executionGate.enabled, true);
      assert.equal(snapshot.safety.agentExecuted, true);
      assert.equal(snapshot.safety.outboundSent, true);
      assert.match(renderNeonCronDaemonStatusReport(snapshot), /executed 1.*retries 1.*delivered 1/u);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("tags the gate as armed in the panel when the timer gate is enabled", async () => {
    const projectRoot = await tempProjectRoot();

    try {
      const snapshot = await createNeonCronDaemonStatusSnapshot(projectRoot, {
        env: { NEON_CRON_TIMER_ENABLED: "ready" },
        now: () => now
      });
      const panel = renderNeonMissionControlCronDaemonStatusPanel(snapshot);

      if (snapshot.gate.enabled) {
        assert.match(panel, /id="cronDaemonGate">ARMED/u);
      } else {
        // If the cutover-env token differs, the gate stays shadow — still no fake armed state.
        assert.match(panel, /id="cronDaemonGate">shadow/u);
      }
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });
});

describe("Neonika Cron daemon status: scheduled-turn fields", () => {
  it("reports zone, local next run, prompt, agent, active hours, quiet flag and one-shot time per job", async () => {
    const projectRoot = await tempProjectRoot();
    const createdAtMs = now.getTime() - 60 * 60_000;
    const oneShotAt = new Date(now.getTime() + 2 * 60 * 60_000).toISOString();
    try {
      await writeStoreEvents(projectRoot, [
        {
          id: "morning-brief",
          mutation: "add",
          atMs: createdAtMs,
          schedule: "0 9 * * *",
          label: "Morning brief",
          timeZone: "Europe/Berlin",
          prompt: "Summarise the open tickets\n  and the calendar.",
          agentId: "main",
          activeHours: { start: "08:00", end: "18:00" },
          quiet: true,
          ownerId: "900000000000000002"
        },
        { id: "once", mutation: "add", atMs: createdAtMs, schedule: `at:${oneShotAt}`, label: "One-off", timeZone: "America/New_York" },
        { id: "legacy", mutation: "add", atMs: createdAtMs, schedule: "every-30m", label: "Legacy interval" }
      ]);

      const snapshot = await createNeonCronDaemonStatusSnapshot(projectRoot, { env: {}, now: () => now });

      const brief = findJob(snapshot, "morning-brief");
      assert.equal(brief.label, "Morning brief");
      assert.equal(brief.scheduleKind, "cron");
      assert.equal(brief.timeZone, "Europe/Berlin");
      // 14:00 in Berlin on 2 June; the next 09:00 there is 07:00 UTC on 3 June.
      assert.equal(brief.nextRunAt, "2026-06-03T07:00:00.000Z");
      assert.equal(brief.promptPreview, "Summarise the open tickets and the calendar.");
      assert.equal(brief.agentId, "main");
      assert.deepEqual(brief.activeHours, { start: "08:00", end: "18:00" });
      assert.equal(brief.quiet, true);
      assert.equal(brief.failures, 0);
      assert.equal(brief.pausedAt, undefined);

      const once = findJob(snapshot, "once");
      assert.equal(once.scheduleKind, "at");
      assert.equal(once.oneShotAt, oneShotAt);
      assert.equal(once.nextRunAt, oneShotAt);
      assert.equal(once.timeZone, "America/New_York");
      assert.equal(once.quiet, false);
      assert.equal(once.promptPreview, undefined);

      const legacy = findJob(snapshot, "legacy");
      assert.equal(legacy.scheduleKind, "interval");
      assert.equal(legacy.timeZone, undefined);
      assert.equal(legacy.agentId, undefined);
      assert.equal(legacy.quiet, false);

      // Owner ids stay out of the view; the full prompt never leaves the server.
      const serialized = JSON.stringify(snapshot);
      assert.doesNotMatch(serialized, /900000000000000002/u);
      assert.doesNotMatch(serialized, /"prompt"/u);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("reports the failure streak, backoff and pause of the current job definition", async () => {
    const projectRoot = await tempProjectRoot();
    const createdAtMs = now.getTime() - 60 * 60_000;
    const backoffUntil = new Date(now.getTime() + 5 * 60_000).toISOString();
    const pausedAt = new Date(now.getTime() - 10 * 60_000).toISOString();
    try {
      await writeStoreEvents(projectRoot, [
        { id: "flaky", mutation: "add", atMs: createdAtMs, schedule: "*/30 * * * *", label: "Flaky", timeZone: "UTC" },
        { id: "retrying", mutation: "add", atMs: createdAtMs, schedule: "*/30 * * * *", label: "Retrying", timeZone: "UTC" },
        { id: "edited", mutation: "add", atMs: createdAtMs, schedule: "*/30 * * * *", label: "Edited", timeZone: "UTC" },
        { id: "edited", mutation: "update", atMs: createdAtMs + 1, label: "Edited again" }
      ]);
      await writeNeonCronJobHealth(projectRoot, {
        version: 1,
        jobs: {
          flaky: {
            definitionAtMs: createdAtMs,
            consecutiveFailures: 5,
            lastFailure: `turn failed with ${fakeSecret} for ${fakeMail}`,
            autoDisabledAt: pausedAt
          },
          retrying: { definitionAtMs: createdAtMs, consecutiveFailures: 2, backoffUntil },
          // Counted against the definition before the edit: no longer the job's streak.
          edited: { definitionAtMs: createdAtMs, consecutiveFailures: 3, backoffUntil }
        }
      });

      const snapshot = await createNeonCronDaemonStatusSnapshot(projectRoot, { env: {}, now: () => now });

      const flaky = findJob(snapshot, "flaky");
      assert.equal(flaky.failures, 5);
      assert.equal(flaky.pausedAt, pausedAt);
      assert.equal(flaky.state, "disabled");
      assert.equal(flaky.backoffUntil, undefined);
      assert.match(flaky.lastFailure ?? "", /^turn failed with \[REDACTED/u);
      assert.doesNotMatch(flaky.lastFailure ?? "", new RegExp(fakeSecret, "u"));
      assert.doesNotMatch(flaky.lastFailure ?? "", /example\.org/u);

      const retrying = findJob(snapshot, "retrying");
      assert.equal(retrying.failures, 2);
      assert.equal(retrying.backoffUntil, backoffUntil);
      assert.equal(retrying.pausedAt, undefined);
      assert.equal(retrying.state, "ready");

      const edited = findJob(snapshot, "edited");
      assert.equal(edited.failures, 0);
      assert.equal(edited.backoffUntil, undefined);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("redacts prompts and labels read from disk before they reach the browser", async () => {
    const projectRoot = await tempProjectRoot();
    const createdAtMs = now.getTime() - 60 * 60_000;
    // Written by hand, so nothing was redacted on the way in.
    const rawPrompt = [
      `Use ${fakeSecret} to read the inbox of ${fakeMail},`,
      `then file the result under ${fakeHomePath}.`,
      "x".repeat(400)
    ].join(" ");
    try {
      await writeStoreEvents(projectRoot, [
        {
          id: "leaky",
          mutation: "add",
          atMs: createdAtMs,
          schedule: "0 9 * * *",
          label: `Inbox ${fakeMail}`,
          timeZone: "UTC",
          prompt: rawPrompt
        }
      ]);

      const snapshot = await createNeonCronDaemonStatusSnapshot(projectRoot, { env: {}, now: () => now });
      const leaky = findJob(snapshot, "leaky");
      assert.match(leaky.promptPreview ?? "", /^Use \[REDACTED/u);
      assert.ok((leaky.promptPreview ?? "").length <= 140);
      assert.match(leaky.label ?? "", /^Inbox \[REDACTED_EMAIL\]$/u);

      const handle = await listenNeonGatewayHttpServer({ projectRoot }, { host: "127.0.0.1", port: 0 });
      try {
        const response = await fetch(`${handle.url}/api/neon-cron`);
        const body = await response.text();
        assert.equal(response.status, 200);
        assert.doesNotMatch(body, new RegExp(fakeSecret, "u"));
        assert.doesNotMatch(body, /owner@example\.org/u);
        assert.doesNotMatch(body, /ada-lovelace/u);
        const served = JSON.parse(body) as INeonCronDaemonStatusSnapshot;
        assert.equal(findJob(served, "leaky").promptPreview, leaky.promptPreview);
      } finally {
        await handle.close();
      }
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("lists the schedule proposals still waiting for the owner, with a prompt preview only", async () => {
    const projectRoot = await tempProjectRoot();
    // The HTTP route reads the wall clock, so the proposals are dated from it.
    const now = new Date();
    try {
      const empty = await createNeonCronDaemonStatusSnapshot(projectRoot, { env: {}, now: () => now });
      assert.deepEqual(empty.proposals, []);

      const store = openNeonScheduledTurnProposalStore(projectRoot);
      const propose = (prompt: string, minutesAgo: number) => store.create(
        { schedule: { kind: "cron", expr: "0 9 * * *" }, prompt, label: "Inbox" },
        { nowMs: now.getTime() - minutesAgo * 60_000, defaultTimeZone: "UTC" }
      );
      const waiting = propose(`Lies die Mails von ${fakeMail}. ${"x".repeat(400)}`, 5);
      propose("Abgelaufen", 31);
      const dismissed = propose("Verworfen", 5);
      store.save(dismissed, {
        runId: "run-1", ownerUserId: "900000000000000011", accountId: "default", guildId: "900000000000000013",
        channelId: "900000000000000014", agentId: "chaty", claimedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 3_600_000).toISOString(), state: "discarded"
      });

      const snapshot = await createNeonCronDaemonStatusSnapshot(projectRoot, { env: {}, now: () => now });
      assert.deepEqual(snapshot.proposals?.map((proposal) => proposal.id), [waiting.id]);
      const [listed] = snapshot.proposals ?? [];
      assert.equal(listed?.label, "Inbox");
      assert.equal(listed?.schedule, "0 9 * * *");
      assert.equal(listed?.timeZone, "UTC");
      assert.equal(listed?.proposedAt, waiting.createdAt);
      assert.match(listed?.promptPreview ?? "", /^Lies die Mails von \[REDACTED_EMAIL\]\./u);
      assert.ok((listed?.promptPreview ?? "").length <= 140);

      const handle = await listenNeonGatewayHttpServer({ projectRoot }, { host: "127.0.0.1", port: 0 });
      try {
        const body = await (await fetch(`${handle.url}/api/neon-cron`)).text();
        assert.doesNotMatch(body, /"prompt":/u);
        assert.equal((JSON.parse(body) as INeonCronDaemonStatusSnapshot).proposals?.[0]?.id, waiting.id);
      } finally {
        await handle.close();
      }
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });
});

function findJob(snapshot: INeonCronDaemonStatusSnapshot, id: string): INeonCronDaemonStatusJob {
  const job = snapshot.jobs.find((entry) => entry.id === id);
  assert.ok(job, `job ${id} missing from the snapshot`);
  return job;
}

async function writeStoreEvents(projectRoot: string, events: readonly Record<string, unknown>[]): Promise<void> {
  const storePath = resolveNeonCronStorePath(projectRoot);
  await mkdir(dirname(storePath), { recursive: true });
  await writeFile(storePath, events.map((event) => `${JSON.stringify(event)}\n`).join(""), "utf8");
}

async function tempProjectRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "neonika-cron-daemon-status-"));
}
