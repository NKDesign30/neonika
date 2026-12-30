// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { isNeonAutomationReview, recordNeonAutomationReview, reviewFingerprint, type INeonAutomationReview } from "../src/automation/automationReview.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  appendNeonCronStoreEvent,
  createNeonCanaryOutboundSender,
  createNeonCronDaemonService,
  createNeonCronStoreAutomationSnapshot,
  createNeonDoctorSnapshot,
  projectNeonCronStoreJobs,
  readNeonCronJobHealth,
  readNeonCronStoreEvents,
  readNeonGatewayRuns,
  resolveNeonAgentAttachment,
  resolveNeonCronDaemonCursorPath,
  resolveNeonCronMutation,
  resolveNeonCronStoreGate,
  resolveNeonCronTimerGate,
  resolveNeonScheduledAgentExecutionGate,
  writeNeonCronDaemonCursor,
  type ICodexHarnessInput,
  type INeonScheduledAgentRuntime,
  type IResolveNeonCronMutationInput
} from "../src/index.js";

const berlin = "Europe/Berlin";

describe("Cron daemon: one run per window after downtime", () => {
  it("runs a job once for the whole missed period, for its latest window", async () => {
    const root = await tempRoot();
    const inputs: ICodexHarnessInput[] = [];
    let clock = Date.parse("2027-03-29T09:00:00.000Z");
    try {
      await addJob(root, Date.parse("2027-03-25T12:00:00.000Z"), {
        id: "daily",
        schedule: "30 7 * * *",
        label: "Daily",
        timeZone: berlin
      });
      // Last ran Friday; the daemon was down over the weekend.
      await seedCursor(root, { daily: "2027-03-26T06:30:00.000Z" });
      const service = armedService(root, () => new Date(clock), replyingRuntime(inputs, "done"));

      const first = await service.tickOnce();
      clock += 15 * 60_000;
      const second = await service.tickOnce();

      assert.equal(inputs.length, 1);
      assert.deepEqual(first.tick.tick.emitted, ["daily"]);
      assert.equal(first.tick.cursor.emitted["daily"], "2027-03-29T05:30:00.000Z");
      assert.deepEqual(second.tick.tick.emitted, []);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("collapses the missed windows of an interval job into one run", async () => {
    const root = await tempRoot();
    const inputs: ICodexHarnessInput[] = [];
    let clock = Date.parse("2027-03-29T09:00:00.000Z");
    try {
      await addJob(root, Date.parse("2027-03-29T06:00:00.000Z"), {
        id: "poll",
        schedule: "every-15m",
        label: "Poll"
      });
      await seedCursor(root, { poll: "2027-03-29T07:20:00.000Z" });
      const service = armedService(root, () => new Date(clock), replyingRuntime(inputs, "done"));

      const first = await service.tickOnce();
      clock += 60_000;
      await service.tickOnce();

      assert.equal(inputs.length, 1);
      assert.equal(first.tick.cursor.emitted["poll"], "2027-03-29T08:50:00.000Z");
      assert.equal(first.execution.createdRunCount, 1);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("skips windows older than 24 hours and runs the next one on time", async () => {
    const root = await tempRoot();
    const inputs: ICodexHarnessInput[] = [];
    let clock = Date.parse("2027-03-23T12:00:00.000Z");
    try {
      await addJob(root, Date.parse("2027-03-10T12:00:00.000Z"), {
        id: "weekly",
        schedule: "0 9 * * 1",
        label: "Weekly",
        timeZone: berlin
      });
      await addJob(root, Date.parse("2027-03-19T12:00:00.000Z"), {
        id: "once",
        schedule: "at:2027-03-20T09:00",
        label: "Once",
        timeZone: berlin
      });
      // Monday 2027-03-22 09:00 Berlin was missed 28 hours ago, the one-shot three days ago.
      await seedCursor(root, { weekly: "2027-03-15T08:00:00.000Z" });
      const service = armedService(root, () => new Date(clock), replyingRuntime(inputs, "done"));

      const stale = await service.tickOnce();
      const snapshot = await createNeonCronStoreAutomationSnapshot(root, { generatedAt: new Date(clock) });
      clock = Date.parse("2027-03-29T07:00:00.000Z");
      const onTime = await service.tickOnce();

      assert.deepEqual(stale.tick.tick.emitted, []);
      assert.equal(snapshot.jobs.find((job) => job.id === "weekly")?.nextRunAt, "2027-03-29T07:00:00.000Z");
      assert.equal(snapshot.jobs.find((job) => job.id === "once")?.nextRunAt, undefined);
      assert.match(snapshot.jobs.find((job) => job.id === "once")?.summary ?? "", /more than 24 h/u);
      assert.deepEqual(onTime.tick.tick.emitted, ["weekly"]);
      assert.equal(inputs.length, 1);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});

describe("Cron daemon: partial checks", () => {
  for (const status of ["failed", "cancelled"] as const) {
    it(`keeps split private check fragments out of a ${status} scheduled run`, async (t) => {
      const root = await tempRoot();
      t.after(() => rm(root, { force: true, recursive: true }));
      const clock = Date.parse("2027-03-29T08:00:00.000Z");
      await addJob(root, clock - 60_000, {
        id: "inbox", schedule: "every-15m", label: "Inbox", ownerId: "owner-1", prompt: "Prüfe Mails."
      });
      const service = armedService(root, () => new Date(clock), {
        ...replyingRuntime([], ""),
        resolveHarness: () => ({
          id: "codex-app-server",
          run: async (input) => ({
            sessionKey: "scheduled-test-session",
            memoryState: input.memory.state,
            events: [
              { kind: "assistant-delta", text: "Gut.\nNEON_CHE" },
              { kind: "assistant-delta", text: 'CKS={"checks":[{"id":"mail","requestRepair":"private-chunk"}]}' },
              { kind: "final", text: "NEON_CHECKS=private-final" },
              { kind: "failed", message: "provider error\nNEON_CHECKS=private-error" }
            ],
            finalText: "provider error",
            ...(status === "cancelled" ? { cancelled: true } : {})
          })
        })
      });
      await service.tickOnce();
      const [stored] = await readNeonGatewayRuns(root);
      assert.equal(stored?.status, status);
      assert.equal(stored.finalText, "provider error");
      assert.doesNotMatch(JSON.stringify(stored), /NEON_CHE|private-|assistant-delta/u);
    });
  }

  it("preserves literal check markers on cron jobs without instrumentation", async (t) => {
    const root = await tempRoot();
    t.after(() => rm(root, { force: true, recursive: true }));
    const clock = Date.parse("2027-03-29T08:00:00.000Z");
    await addJob(root, clock - 60_000, { id: "simple", schedule: "every-15m", label: "Simple" });
    const inputs: ICodexHarnessInput[] = [];
    const text = "Beispiel\nNEON_CHECKS=literal";
    await armedService(root, () => new Date(clock), replyingRuntime(inputs, text)).tickOnce();
    assert.doesNotMatch(inputs[0]?.prompt ?? "", /NEON_CHECKS=/u);
    assert.equal((await readNeonGatewayRuns(root))[0]?.finalText, text);
  });

  it("replays the exact accepted wording after the suggestion text has changed", async (t) => {
    const root = await tempRoot();
    t.after(() => rm(root, { force: true, recursive: true }));
    await addJob(root, Date.now(), {
      id: "inbox", schedule: "every-15m", label: "Inbox", ownerId: "owner-1", prompt: "Melde neue Anfragen."
    });
    const [job] = projectNeonCronStoreJobs(await readNeonCronStoreEvents(root));
    assert.ok(job);
    const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
    const config = digest(job);
    const proposed = "Melde neue Anfragen.\n\nHistorischer Wortlaut: Keine Wiederholungen.";
    const offer = { kind: "duplicate" as const, window: digest("older-window") };
    const review = { id: digest([config, offer, proposed]), config, offer, proposed, decision: "accept" as const };
    await appendNeonCronStoreEvent(root, resolveNeonCronStoreGate({ NEON_CRON_STORE_ENABLED: "ready" }), {
      id: "inbox", ownerId: "owner-1", mutation: "review", atMs: Date.now(), review
    });
    const [updated] = projectNeonCronStoreJobs(await readNeonCronStoreEvents(root));
    assert.equal(updated?.prompt, proposed);
  });

  it("only lets the linked owner accept a current proposal, without changing authority or scheduling", async () => {
    const root = await tempRoot();
    const inputs: ICodexHarnessInput[] = [];
    let clock = Date.parse("2027-03-29T08:00:00.000Z");
    const prompt = "Melde neue Anfragen.";
    const cli = (args: string[], owner = "owner-1", gate = "ready") => promisify(execFile)(
      process.execPath, [join(process.cwd(), "dist", "src", "cli.js"), ...args, "--config-root", root],
      { cwd: root, env: { HOME: root, NODE_ENV: "test", NEON_OWNER_ID: owner, NEON_CRON_STORE_ENABLED: gate } }
    );
    try {
      await addJob(root, clock - 60_000, {
        id: "team/inbox", schedule: "every-15m", label: "Inbox", ownerId: "owner-1", prompt, quiet: true
      });
      const service = armedService(root, () => new Date(clock), replyingRuntime(inputs, "Anfrage 7"));
      for (let count = 0; count < 5; count += 1) {
        if (count === 4) assert.doesNotMatch((await cli(["cron-store-list"])).stdout, /cron-review/u);
        await service.tickOnce();
        clock += 15 * 60_000;
      }
      assert.equal(inputs.length, 5);
      assert.match((await cli(["cron-store-list"])).stdout, /cron-review team\/inbox/u);
      const review = ["cron-review", "team/inbox"];
      const { stdout } = await cli(review);
      assert.ok(stdout.includes(prompt));
      assert.match(stdout, /Original.*Vorschlag.*NO_REPLY/su);
      const id = stdout.match(/--accept ([0-9a-f]{24})/u)?.[1];
      assert.ok(id);
      const accept = [...review, "--accept", id];
      await assert.rejects(cli(accept, "stranger"));
      await assert.rejects(cli(accept, "owner-1", ""));
      await assert.rejects(cli([...review, "--accept", "a".repeat(24)]));
      assert.equal((await readNeonCronStoreEvents(root)).length, 1);
      await cli(accept);
      await assert.rejects(cli(accept));
      const events = await readNeonCronStoreEvents(root);
      const job = projectNeonCronStoreJobs(events)[0];
      assert.ok(job?.prompt);
      assert.ok(job.prompt.startsWith(prompt));
      assert.match(job.prompt, /NO_REPLY/u);
      assert.equal(job.quiet, true);
      assert.equal(job.schedule, "every-15m");
      assert.equal(job.ownerId, "owner-1");
      assert.equal(job.deliveryTarget, undefined);
      assert.equal(job.enabled, true);
      await service.tickOnce();
      assert.ok(inputs.at(-1)?.prompt.includes(job.prompt));
      assert.doesNotMatch((await cli(["cron-store-list"])).stdout, /cron-review/u);

      // A newer event can win between the CLI's read and append. Replaying a
      // stale prompt change on top must not resurrect or rewrite this job.
      const change = events.at(-1);
      const initial = events[0];
      assert.ok(change?.review && initial);
      assert.equal("proposed" in change.review && change.review.proposed, job.prompt);
      assert.ok(stdout.includes("Vorschlag " + JSON.stringify(job.prompt)));
      const tampered = { ...change, review: { ...change.review, proposed: "Different wording" } };
      assert.equal(projectNeonCronStoreJobs([initial, tampered])[0]?.prompt, prompt);
      assert.deepEqual(projectNeonCronStoreJobs([initial, { id: "team/inbox", mutation: "remove", atMs: clock }, change]), []);
      const edited = projectNeonCronStoreJobs([initial, { id: "team/inbox", mutation: "update", label: "Changed", atMs: clock }, change]);
      assert.equal(edited[0]?.prompt, prompt);
      const disabled = projectNeonCronStoreJobs([initial, { id: "team/inbox", mutation: "disable", atMs: clock }, change]);
      assert.equal(disabled[0]?.enabled, false);
      assert.equal(disabled[0]?.prompt, prompt);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("never repairs or verifies in a replay of the same window", async () => {
    const root = await tempRoot();
    const inputs: ICodexHarnessInput[] = [];
    let clock = Date.parse("2027-03-29T08:00:00.000Z");
    try {
      await addJob(root, clock - 60_000, {
        id: "inbox", schedule: "0 * * * *", timeZone: "UTC", label: "Inbox", ownerId: "owner-1", prompt: "Prüfe E-Mails."
      });
      const tick = (reply: string) => armedService(root, () => new Date(clock), replyingRuntime(inputs, reply)).tickOnce();
      await tick('NO_REPLY\nNEON_CHECKS={"checks":[{"id":"mail","requestRepair":"error"}]}');
      await rm(resolveNeonCronDaemonCursorPath(root), { force: true });
      clock += 60_000;
      await tick('NO_REPLY\nNEON_CHECKS={"checks":[{"id":"mail","verified":true}]}');
      assert.equal(inputs.length, 2);
      assert.doesNotMatch(inputs[1]?.prompt ?? "", /Reparatur.*\["mail"\]/u);
      clock += 60 * 60_000;
      await tick("NO_REPLY");
      assert.match(inputs[2]?.prompt ?? "", /Reparatur.*\["mail"\]/u);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps the good result, repairs once on the next tick and waits for the same ID across restarts", async () => {
    const root = await tempRoot();
    const inputs: ICodexHarnessInput[] = [];
    const posts: string[] = [];
    let clock = Date.parse("2027-03-29T08:00:00.000Z");
    try {
      await addJob(root, clock - 60_000, {
        id: "inbox", schedule: "every-15m", label: "Inbox", ownerId: "owner-1",
        prompt: "Prüfe Kalender und Mails.", deliveryTarget: canaryTarget
      });
      const tick = async (reply: string): Promise<string> => {
        const service = armedService(root, () => new Date(clock), {
          ...replyingRuntime(inputs, reply), sender: canarySender(posts)
        });
        await service.tickOnce();
        clock += 15 * 60_000;
        return inputs.at(-1)?.prompt ?? "";
      };
      const failed = 'NEON_CHECKS={"checks":[{"id":"calendar","requestRepair":"never-echo-this"}]}';
      await tick("Zwei Mails.\n" + failed);
      assert.deepEqual(posts, ["Zwei Mails."]);
      assert.doesNotMatch(JSON.stringify(await readNeonGatewayRuns(root)), /never-echo-this/u);
      assert.doesNotMatch(JSON.stringify(await readNeonCronJobHealth(root)), /never-echo-this/u);
      assert.match(inputs[0]?.prompt ?? "", /NEON_CHECKS=.*<<<NEON_UNTRUSTED_EXTERNAL/su);
      const repair = await tick("NO_REPLY\n" + failed);
      assert.doesNotMatch(repair.split("<<<NEON_UNTRUSTED_EXTERNAL")[0] ?? "", /calendar|Prüfe Kalender/u);
      assert.match(repair, /Reparatur.*\["calendar"\]/u);
      assert.doesNotMatch(repair, /never-echo-this/u);
      const verify = await tick('NO_REPLY\nNEON_CHECKS={"checks":[{"id":"mail","verified":true}]}');
      assert.match(verify, /Verifikation.*\["calendar"\]/u);
      assert.doesNotMatch(verify, /Reparatur.*calendar/u);
      assert.match(await tick('NO_REPLY\nNEON_CHECKS={"checks":[{"id":"calendar","verified":true}]}'), /Verifikation.*\["calendar"\]/u);
      assert.doesNotMatch(await tick("NO_REPLY"), /\["calendar"\]/u);
      assert.equal(inputs.length, 5);
      assert.deepEqual(posts, ["Zwei Mails."]);
      const cli = (args: string[]) => promisify(execFile)(
        process.execPath, [join(process.cwd(), "dist", "src", "cli.js"), ...args],
        { cwd: root, env: { HOME: root, NODE_ENV: "test", NEON_OWNER_ID: "owner-1", NEON_CRON_STORE_ENABLED: "ready" } }
      );
      const { stdout } = await cli(["cron-review", "inbox"]);
      assert.match(stdout, /Teilprüfung/u);
      const id = stdout.match(/--decline ([0-9a-f]{24})/u)?.[1];
      assert.ok(id);
      await cli(["cron-review", "inbox", "--decline", id]);
      await assert.rejects(cli(["cron-review", "inbox", "--accept", id]));
      assert.equal(projectNeonCronStoreJobs(await readNeonCronStoreEvents(root))[0]?.prompt, "Prüfe Kalender und Mails.");
      for (let count = 0; count < 5; count += 1) await tick("NO_REPLY\n" + failed);
      assert.doesNotMatch((await cli(["cron-store-list"])).stdout, /cron-review/u);
      for (let count = 0; count < 4; count += 1) await tick("Unverändert.");
      await assert.rejects(cli(["cron-review", "inbox"]));
      await tick("Unverändert.");
      const newer = (await cli(["cron-review", "inbox"])).stdout;
      assert.match(newer, /[Ii]n den fünf ausgewerteten Läufen.*identisch/u);
      assert.doesNotMatch(newer, /Teilprüfung/u);
      assert.ok(!newer.includes(id));
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});

describe("Cron daemon: silent replies", () => {
  it("ends a NO_REPLY turn silently: terminal run, no message", async () => {
    const root = await tempRoot();
    const inputs: ICodexHarnessInput[] = [];
    const posts: string[] = [];
    const clock = Date.parse("2027-03-29T05:31:00.000Z");
    try {
      await addJob(root, Date.parse("2027-03-25T12:00:00.000Z"), {
        id: "brief",
        schedule: "30 7 * * *",
        label: "Brief",
        timeZone: berlin,
        deliveryTarget: canaryTarget
      });
      const service = armedService(root, () => new Date(clock), {
        ...replyingRuntime(inputs, " NO_REPLY "),
        sender: canarySender(posts)
      });

      const outcome = await service.tickOnce();
      const runs = await readNeonGatewayRuns(root);

      assert.equal(inputs.length, 1);
      assert.match(inputs[0]?.prompt ?? "", /reply with exactly NO_REPLY/u);
      assert.deepEqual(posts, []);
      assert.equal(outcome.execution.silentRunCount, 1);
      assert.equal(outcome.execution.deliveredRunCount, 0);
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.status, "completed");
      assert.equal(runs[0]?.delivery.state, "suppressed");
      assert.equal(runs[0]?.delivery.reason, "scheduled-no-reply");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("still posts a reply that only mentions NO_REPLY", async () => {
    const root = await tempRoot();
    const posts: string[] = [];
    const clock = Date.parse("2027-03-29T05:31:00.000Z");
    try {
      await addJob(root, Date.parse("2027-03-25T12:00:00.000Z"), {
        id: "brief",
        schedule: "30 7 * * *",
        label: "Brief",
        timeZone: berlin,
        deliveryTarget: canaryTarget
      });
      const service = armedService(root, () => new Date(clock), {
        ...replyingRuntime([], "Two tasks are overdue. Otherwise NO_REPLY."),
        sender: canarySender(posts)
      });

      const outcome = await service.tickOnce();

      assert.equal(outcome.execution.silentRunCount, 0);
      assert.equal(outcome.execution.deliveredRunCount, 1);
      assert.deepEqual(posts, ["Two tasks are overdue. Otherwise NO_REPLY."]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});

describe("Cron daemon: uncertain deliveries", () => {
  it("never posts an unconfirmed reply again, even when the window runs again", async () => {
    const root = await tempRoot();
    const inputs: ICodexHarnessInput[] = [];
    const posts: string[] = [];
    let clock = Date.parse("2027-03-29T05:31:00.000Z");
    try {
      await addJob(root, Date.parse("2027-03-25T12:00:00.000Z"), {
        id: "brief",
        schedule: "30 7 * * *",
        label: "Brief",
        timeZone: berlin,
        ownerId: "owner-1",
        prompt: "Check for overdue tasks.",
        deliveryTarget: canaryTarget
      });
      const runtime: INeonScheduledAgentRuntime = {
        ...replyingRuntime(inputs, 'Two tasks are overdue.\nNEON_CHECKS={"checks":[{"id":"unknown","requestRepair":"error"}]}'),
        sender: canarySender(posts, async () => {
          throw new Error("socket closed after the request was written");
        })
      };

      const first = await armedService(root, () => new Date(clock), runtime).tickOnce();
      // The cursor is lost, so the same window runs again after the backoff.
      await rm(resolveNeonCronDaemonCursorPath(root), { force: true });
      clock += 10 * 60_000;
      const replay = await armedService(root, () => new Date(clock), runtime).tickOnce();
      const runs = await readNeonGatewayRuns(root);

      assert.equal(inputs.length, 2);
      assert.equal(replay.execution.createdRunIds[0], first.execution.createdRunIds[0]);
      assert.equal(posts.length, 1);
      assert.doesNotMatch(inputs[1]?.prompt ?? "", /Reparatur.*unknown/u);
      assert.equal(first.execution.uncertainRunCount, 1);
      assert.equal(replay.execution.uncertainRunCount, 1);
      assert.equal(runs[0]?.delivery.state, "suppressed");
      assert.equal(runs[0]?.delivery.reason, "scheduled-outbound-uncertain");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});

describe("Cron daemon: failures", () => {
  it("backs off after failures and runs the latest window once the backoff ends", async () => {
    const root = await tempRoot();
    const ranAt: string[] = [];
    const start = Date.parse("2027-03-29T08:00:00.000Z");
    try {
      await addJob(root, start - 60_000, { id: "poll", schedule: "every-5m", label: "Poll" });
      let clock = start;
      const service = armedService(root, () => new Date(clock), failingRuntime(() => {
        ranAt.push(new Date(clock).toISOString());
      }));
      // Backoff after the 1st, 2nd and 3rd failure: 1, 5 and 15 minutes.
      for (; clock <= start + 25 * 60_000; clock += 5 * 60_000) {
        await service.tickOnce();
      }

      assert.deepEqual(ranAt, [
        "2027-03-29T08:00:00.000Z",
        "2027-03-29T08:05:00.000Z",
        "2027-03-29T08:10:00.000Z",
        "2027-03-29T08:25:00.000Z"
      ]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("disables a job after five failures in a row and tells the owner once", async () => {
    const root = await tempRoot();
    const posts: string[] = [];
    let harnessCalls = 0;
    const start = Date.parse("2027-03-29T08:00:00.000Z");
    try {
      await addJob(root, start - 60_000, {
        id: "poll",
        schedule: "every-15m",
        label: "Poll",
        ownerId: "owner-1",
        deliveryTarget: canaryTarget
      });
      let clock = start;
      const service = armedService(root, () => new Date(clock), {
        ...failingRuntime(() => {
          harnessCalls += 1;
        }),
        sender: canarySender(posts)
      });
      const autoDisabled: string[] = [];
      // Every tick lands after the longest backoff, so every due window runs.
      for (let tick = 0; tick < 7; tick += 1, clock += 61 * 60_000) {
        const outcome = await service.tickOnce();
        autoDisabled.push(...outcome.autoDisabledJobIds);
      }
      const snapshot = await createNeonCronStoreAutomationSnapshot(root, { generatedAt: new Date(clock) });
      const notices = (await readNeonGatewayRuns(root)).filter((run) => run.runId.includes("auto-disabled"));

      assert.equal(harnessCalls, 5);
      assert.deepEqual(autoDisabled, ["poll"]);
      assert.equal(snapshot.jobs.find((job) => job.id === "poll")?.state, "disabled");
      assert.match(snapshot.jobs.find((job) => job.id === "poll")?.summary ?? "", /5 failures in a row/u);
      assert.equal(notices.length, 1);
      assert.equal(notices[0]?.delivery.state, "delivered");
      assert.equal(posts.length, 1);
      assert.match(posts[0] ?? "", /poll/u);
      assert.match(posts[0] ?? "", /cron-enable poll/u);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("tells the owner of a job without its own target in the fallback channel", async () => {
    const root = await tempRoot();
    const posts: string[] = [];
    const start = Date.parse("2027-03-29T08:00:00.000Z");
    try {
      await addJob(root, start - 60_000, { id: "poll", schedule: "every-15m", label: "Poll", ownerId: "owner-1" });
      let clock = start;
      const service = armedService(root, () => new Date(clock), { ...failingRuntime(() => undefined), sender: canarySender(posts) }, canaryTarget);
      for (let tick = 0; tick < 5; tick += 1, clock += 61 * 60_000) {
        await service.tickOnce();
      }
      const notices = (await readNeonGatewayRuns(root)).filter((run) => run.runId.includes("auto-disabled"));

      assert.equal(notices.length, 1);
      assert.equal(notices[0]?.delivery.state, "delivered");
      assert.equal(posts.length, 1);
      assert.match(posts[0] ?? "", /cron-enable poll/u);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("warns in Doctor instead of recording a silent notice when no channel can reach the owner", async () => {
    const root = await tempRoot();
    const start = Date.parse("2027-03-29T08:00:00.000Z");
    try {
      await addJob(root, start - 60_000, { id: "poll", schedule: "every-15m", label: "Poll", ownerId: "owner-1" });
      let clock = start;
      const service = armedService(root, () => new Date(clock), failingRuntime(() => undefined));
      const autoDisabled: string[] = [];
      for (let tick = 0; tick < 5; tick += 1, clock += 61 * 60_000) {
        autoDisabled.push(...(await service.tickOnce()).autoDisabledJobIds);
      }
      const notices = (await readNeonGatewayRuns(root)).filter((run) => run.runId.includes("auto-disabled"));
      const doctor = await createNeonDoctorSnapshot(root, {
        now: () => new Date(clock),
        env: {},
        referenceRoot: join(root, "upstream"),
        transcriptProjectsDir: join(root, "transcripts")
      });
      const row = doctor.checks.find((check) => check.id === "scheduled-turns");

      assert.deepEqual(autoDisabled, ["poll"]);
      assert.equal(notices.length, 0);
      assert.equal(row?.state, "warn");
      assert.ok(row?.details.includes("unnotified=poll"), row?.details.join(" "));
      assert.match(row?.summary ?? "", /no channel reached the owner/u);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("runs an auto-disabled job again with a fresh count once the operator enables it", async () => {
    const root = await tempRoot();
    let harnessCalls = 0;
    const start = Date.parse("2027-03-29T08:00:00.000Z");
    try {
      await addJob(root, start - 60_000, { id: "poll", schedule: "every-15m", label: "Poll" });
      let clock = start;
      const service = armedService(root, () => new Date(clock), failingRuntime(() => {
        harnessCalls += 1;
      }));
      for (let tick = 0; tick < 6; tick += 1, clock += 61 * 60_000) {
        await service.tickOnce();
      }
      await appendEnable(root, "poll", clock);
      clock += 61 * 60_000;
      const rearmed = await service.tickOnce();

      assert.equal(harnessCalls, 6);
      assert.deepEqual(rearmed.autoDisabledJobIds, []);
      assert.equal(rearmed.execution.failedRunCount, 1);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("keeps the shadow path free of outbound: the owner notice stays suppressed without an armed sender", async () => {
    const root = await tempRoot();
    const start = Date.parse("2027-03-29T08:00:00.000Z");
    try {
      await addJob(root, start - 60_000, {
        id: "poll",
        schedule: "every-15m",
        label: "Poll",
        deliveryTarget: canaryTarget
      });
      let clock = start;
      const closedSender = createNeonCanaryOutboundSender({
        gateFacts: { cutoverStage: "shadow", canaryApproved: false, outboundEnabled: false },
        transport: {
          async postMessage() {
            throw new Error("a closed gate must not reach the transport");
          }
        }
      });
      const service = armedService(root, () => new Date(clock), { ...failingRuntime(() => undefined), sender: closedSender });
      for (let tick = 0; tick < 5; tick += 1, clock += 61 * 60_000) {
        await service.tickOnce();
      }
      const notices = (await readNeonGatewayRuns(root)).filter((run) => run.runId.includes("auto-disabled"));

      assert.equal(notices.length, 1);
      assert.equal(notices[0]?.delivery.state, "suppressed");
      assert.match(notices[0]?.delivery.reason ?? "", /canary-gate-closed/u);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});

async function tempRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "neonika-cron-safety-"));
}

async function addJob(
  root: string,
  atMs: number,
  input: Omit<IResolveNeonCronMutationInput, "mutation" | "atMs">
): Promise<void> {
  const resolved = resolveNeonCronMutation([], { ...input, mutation: "add", atMs });
  if (!resolved.ok) {
    throw new Error(resolved.reason);
  }
  await appendNeonCronStoreEvent(root, resolveNeonCronStoreGate({ NEON_CRON_STORE_ENABLED: "ready" }), resolved.event);
}

async function seedCursor(root: string, emitted: Readonly<Record<string, string>>): Promise<void> {
  await writeNeonCronDaemonCursor(resolveNeonCronDaemonCursorPath(root), { version: 1, emitted, ticks: 1 });
}

function armedService(
  root: string,
  now: () => Date,
  agentRuntime: INeonScheduledAgentRuntime,
  ownerNoticeTarget?: typeof canaryTarget
): ReturnType<typeof createNeonCronDaemonService> {
  return createNeonCronDaemonService({
    projectRoot: root,
    intervalMs: 60_000,
    gate: resolveNeonCronTimerGate({ NEON_CRON_TIMER_ENABLED: "ready" }),
    agentId: "chaty",
    agentRuntime,
    now,
    ...(ownerNoticeTarget ? { ownerNoticeTarget } : {})
  });
}

const canaryTarget = { channel: "discord", accountId: "default", to: "private-canary", chatType: "channel" } as const;

function canarySender(
  posts: string[],
  postMessage: () => Promise<{ readonly messageId: string }> = async () => ({ messageId: `message-${posts.length}` })
): NonNullable<INeonScheduledAgentRuntime["sender"]> {
  return createNeonCanaryOutboundSender({
    gateFacts: { cutoverStage: "canary", canaryApproved: true, outboundEnabled: true },
    channelAllowlist: { channels: new Set(["private-canary"]), configured: true },
    transport: {
      async postMessage(_target, body) {
        posts.push(body);
        return await postMessage();
      }
    }
  });
}

function failingRuntime(onRun: () => void): INeonScheduledAgentRuntime {
  return {
    ...replyingRuntime([], ""),
    resolveHarness: () => ({
      id: "codex-app-server",
      async run(input) {
        onRun();
        return {
          sessionKey: "***",
          memoryState: input.memory.state,
          events: [{ kind: "failed", message: "model refused the request" }],
          finalText: ""
        };
      }
    })
  };
}

async function appendEnable(root: string, id: string, atMs: number): Promise<void> {
  const resolved = resolveNeonCronMutation(projectNeonCronStoreJobs(await readNeonCronStoreEvents(root)), {
    id,
    mutation: "enable",
    atMs
  });
  if (!resolved.ok) {
    throw new Error(resolved.reason);
  }
  await appendNeonCronStoreEvent(root, resolveNeonCronStoreGate({ NEON_CRON_STORE_ENABLED: "ready" }), resolved.event);
}

function replyingRuntime(inputs: ICodexHarnessInput[], finalText: string): INeonScheduledAgentRuntime {
  return {
    gate: resolveNeonScheduledAgentExecutionGate({ NEON_SCHEDULED_AGENT_EXECUTION_ENABLED: "ready" }),
    resolveAgent: (agentId) => resolveNeonAgentAttachment(agentId),
    resolveHarness: () => ({
      id: "codex-app-server",
      async run(input) {
        inputs.push(input);
        return {
          sessionKey: "***",
          memoryState: input.memory.state,
          events: [{ kind: "final", text: finalText }],
          finalText
        };
      }
    }),
    resolveMemory: async () => ({ state: "skipped", hitCount: 0, note: "none" }),
    maxAttempts: 1
  };
}

it("counts a delivered response and a partial check independently in the same window", () => {
  const job = { config: reviewFingerprint("job"), prompt: "Check inbox", maxLength: 1000 };
  let review: INeonAutomationReview | undefined;
  for (const [index, response] of ["A", "A", "A", "B", ""].entries()) {
    review = recordNeonAutomationReview(job, review, {
      window: String(index), partial: index === 0,
      ...(response ? { messageHash: reviewFingerprint(response) } : {})
    });
    assert.ok(isNeonAutomationReview(review));
  }
  assert.equal(review?.offer?.kind, "duplicate");
  assert.ok(isNeonAutomationReview({ config: job.config, samples: ["partial", "silent"] }));
});
