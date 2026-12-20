// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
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
        deliveryTarget: canaryTarget
      });
      const runtime: INeonScheduledAgentRuntime = {
        ...replyingRuntime(inputs, "Two tasks are overdue."),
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
