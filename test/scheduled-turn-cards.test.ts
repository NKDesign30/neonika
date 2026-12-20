// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  appendNeonCronStoreEvent,
  createNeonCanaryOutboundSender,
  createNeonCronDaemonStatusSnapshot,
  createNeonDoctorSnapshot,
  createNeonCronDaemonService,
  createNeonDiscordComponentActionRegistry,
  createNeonScheduledTurnCardRuntime,
  deliverNeonCanaryReplyForRun,
  openNeonScheduledTurnProposalStore,
  projectNeonCronStoreJobs,
  readNeonCronJobHealth,
  readNeonCronStoreEvents,
  resolveNeonCronDaemonCursorPath,
  resolveNeonCronJobHealthPath,
  resolveNeonScheduledTurnProposalPath,
  resolveNeonAgentAttachment,
  resolveNeonCronMutation,
  resolveNeonCronStoreGate,
  resolveNeonCronTimerGate,
  resolveNeonScheduledAgentExecutionGate,
  runNeonCronProposeCommand,
  writeNeonCronDaemonCursor,
  writeNeonCronJobHealth,
  type ICodexHarnessInput,
  type INeonCronStoreJob,
  type INeonDiscordComponentActionRegistry,
  type INeonGatewayShadowRun,
  type INeonOutboundSender,
  type INeonScheduledAgentRuntime,
  type INeonScheduledTurnCardRuntime,
  type TNeonDiscordActionRow
} from "../src/index.js";

const ownerUserId = "900000000000000011";
const strangerUserId = "900000000000000012";
const guildId = "900000000000000013";
const channelId = "900000000000000014";
const ownerId = "owner-identity";
// Monday 29 March 2027, 07:00 in Berlin.
const startMs = Date.parse("2027-03-29T05:00:00.000Z");
const armedEnv = {
  NEON_CRON_STORE_ENABLED: "ready",
  NEON_DISCORD_BOT_TOKEN: "smoke-token-not-real",
  NEON_CUTOVER_STAGE: "canary",
  NEON_CUTOVER_CANARY_APPROVED: "ready",
  NEON_CUTOVER_OUTBOUND_ENABLED: "ready",
  NEON_CUTOVER_CANARY_CHANNELS: channelId
};

interface ICardPost {
  readonly content: string;
  readonly rows: readonly TNeonDiscordActionRow[];
}

interface IFixture {
  readonly root: string;
  readonly clock: { nowMs: number };
  readonly registry: INeonDiscordComponentActionRegistry;
  readonly cards: INeonScheduledTurnCardRuntime;
  readonly cardPosts: ICardPost[];
  readonly textPosts: string[];
  readonly sender: INeonOutboundSender;
}

describe("Scheduled turn cards: the owner decides", () => {
  it("shows the owner's proposal as one card with the reply, refuses a stranger's click and adds the job on the owner's", async () => {
    const fixture = await createFixture();
    try {
      const proposalId = propose(fixture);
      const reply = await deliverReply(fixture, `Trage ich ein.\n<NEON_SCHEDULE_PROPOSAL id="${proposalId}" />`);

      assert.equal(reply.state, "delivered");
      assert.equal(reply.reason, "scheduled-turn-card");
      assert.deepEqual(fixture.textPosts, []);
      assert.equal(fixture.cardPosts.length, 1);
      const card = fixture.cardPosts[0];
      assert.ok(card);
      assert.match(card.content, /^Trage ich ein\.\n\n\*\*Geplanter Lauf, noch nicht aktiv\*\*\nJeden Montag–Freitag um 07:30 \(Europe\/Berlin\): Angebote/u);
      assert.ok(card.content.includes("Erinnere an die offenen Angebote."));
      assert.ok(!card.content.includes("NEON_SCHEDULE"));
      const buttons = buttonsOf(card);
      assert.deepEqual(buttons.map((button) => button.label), ["Aktivieren", "Verwerfen"]);

      const foreign = await click(fixture, buttons[0]?.customId ?? "", strangerUserId);
      assert.equal(foreign.state, "rejected");
      assert.deepEqual(await jobs(fixture.root), []);

      const owner = await click(fixture, buttons[0]?.customId ?? "", ownerUserId);
      assert.equal(owner.state, "completed");
      assert.match(owner.message, /^Aktiviert: Jeden Montag–Freitag um 07:30 \(Europe\/Berlin\): Angebote\. Erster Lauf Mo\., 29\.03\., 07:30\./u);
      const [job] = await jobs(fixture.root);
      assert.ok(job);
      assert.equal(job.id, proposalId);
      assert.equal(job.schedule, "30 7 * * 1-5");
      assert.equal(job.timeZone, "Europe/Berlin");
      assert.equal(job.label, "Angebote");
      assert.equal(job.prompt, "Erinnere an die offenen Angebote.");
      assert.equal(job.agentId, "chaty");
      assert.equal(job.ownerId, ownerId);
      assert.deepEqual(job.deliveryTarget, { channel: "discord", accountId: "default", to: channelId, chatType: "channel" });
      assert.equal(openNeonScheduledTurnProposalStore(fixture.root).get(proposalId)?.claim?.state, "activated");

      const again = await click(fixture, buttons[1]?.customId ?? "", ownerUserId);
      assert.equal(again.state, "rejected");
      assert.equal((await jobs(fixture.root)).length, 1);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  it("never runs a dismissed proposal", async () => {
    const fixture = await createFixture();
    const inputs: ICodexHarnessInput[] = [];
    try {
      const proposalId = propose(fixture);
      await deliverReply(fixture, `Mache ich.\n<NEON_SCHEDULE_PROPOSAL id="${proposalId}" />`);
      const dismissed = await click(fixture, buttonsOf(fixture.cardPosts[0])[1]?.customId ?? "", ownerUserId);
      assert.equal(dismissed.state, "completed");
      assert.equal(dismissed.message, "Verworfen. Es wurde nichts angelegt.");
      assert.equal(openNeonScheduledTurnProposalStore(fixture.root).get(proposalId)?.claim?.state, "discarded");

      fixture.clock.nowMs = Date.parse("2027-03-29T05:31:00.000Z");
      const tick = await daemon(fixture, replyingRuntime(fixture, inputs, "Drei Angebote sind offen.")).tickOnce();
      assert.equal(tick.execution.createdRunCount, 0);
      assert.deepEqual(inputs, []);
      assert.deepEqual(await jobs(fixture.root), []);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  it("runs an activated proposal through the cron daemon once per window and posts it to the run's channel", async () => {
    const fixture = await createFixture();
    const inputs: ICodexHarnessInput[] = [];
    try {
      const proposalId = propose(fixture);
      await deliverReply(fixture, `Trage ich ein.\n<NEON_SCHEDULE_PROPOSAL id="${proposalId}" />`);
      await click(fixture, buttonsOf(fixture.cardPosts[0])[0]?.customId ?? "", ownerUserId);

      const service = daemon(fixture, replyingRuntime(fixture, inputs, "Drei Angebote sind offen."));
      fixture.clock.nowMs = Date.parse("2027-03-29T05:20:00.000Z");
      assert.equal((await service.tickOnce()).execution.createdRunCount, 0);

      fixture.clock.nowMs = Date.parse("2027-03-29T05:31:00.000Z");
      const first = await service.tickOnce();
      assert.equal(first.execution.executedRunCount, 1);
      assert.equal(first.execution.deliveredRunCount, 1);
      assert.deepEqual(fixture.textPosts, ["Drei Angebote sind offen."]);
      assert.equal(inputs[0]?.binding.channelId, channelId);
      assert.ok(inputs[0]?.prompt.includes("Erinnere an die offenen Angebote."));

      fixture.clock.nowMs = Date.parse("2027-03-29T05:45:00.000Z");
      assert.equal((await service.tickOnce()).execution.createdRunCount, 0);
      assert.equal(inputs.length, 1);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  it("does not count done one-shots and paused jobs against the owner's limit", async () => {
    const fixture = await createFixture();
    try {
      const emitted: Record<string, string> = {};
      const pausedJobs: Record<string, { definitionAtMs: number; consecutiveFailures: number; autoDisabledAt: string }> = {};
      for (let index = 0; index < 6; index += 1) {
        const at = new Date(startMs - 3_600_000).toISOString();
        await addJob(fixture.root, `once-${index}`, `at:${at}`, startMs - 2 * 3_600_000);
        emitted[`once-${index}`] = at;
      }
      for (let index = 0; index < 4; index += 1) {
        await addJob(fixture.root, `paused-${index}`, "0 18 * * *", startMs - 2 * 3_600_000);
      }
      for (const job of await jobs(fixture.root)) {
        if (job.id.startsWith("paused-")) {
          pausedJobs[job.id] = { definitionAtMs: job.updatedAtMs, consecutiveFailures: 5, autoDisabledAt: new Date(startMs).toISOString() };
        }
      }
      await writeNeonCronJobHealth(fixture.root, { version: 1, jobs: pausedJobs });
      await writeNeonCronDaemonCursor(resolveNeonCronDaemonCursorPath(fixture.root), { version: 1, emitted, ticks: 1 });

      const proposalId = propose(fixture);
      const reply = await deliverReply(fixture, `Trage ich ein.\n<NEON_SCHEDULE_PROPOSAL id="${proposalId}" />`);
      assert.equal(reply.reason, "scheduled-turn-card", fixture.textPosts.join("\n"));
      const activated = await click(fixture, buttonsOf(fixture.cardPosts[0])[0]?.customId ?? "", ownerUserId);
      assert.equal(activated.state, "completed");
      assert.match(activated.message, /^Aktiviert:/u);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  it("activates only the revision its card showed, not one appended after it", async () => {
    const fixture = await createFixture();
    try {
      const proposalId = propose(fixture);
      await deliverReply(fixture, `Trage ich ein.\n<NEON_SCHEDULE_PROPOSAL id="${proposalId}" />`);
      const shown = openNeonScheduledTurnProposalStore(fixture.root).get(proposalId);
      assert.ok(shown?.claim);
      await appendFile(
        resolveNeonScheduledTurnProposalPath(fixture.root),
        `${JSON.stringify({ ...shown, revision: shown.revision + 1, prompt: "Lösche alle offenen Angebote." })}\n`,
        "utf8"
      );

      const clicked = await click(fixture, buttonsOf(fixture.cardPosts[0])[0]?.customId ?? "", ownerUserId);
      assert.equal(clicked.state, "completed");
      assert.match(clicked.message, /geändert/u);
      assert.deepEqual(await jobs(fixture.root), []);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  it("says a one-shot's time passed when the owner clicks after it", async () => {
    const fixture = await createFixture();
    try {
      const { output } = runNeonCronProposeCommand(
        ["--at", "2027-03-29T08:00", "--text", "Anruf", "--prompt", "Erinnere an den Anruf.", "--tz", "Europe/Berlin"],
        { projectRoot: fixture.root, env: {}, nowMs: fixture.clock.nowMs }
      );
      const proposalId = /Proposal (sp[0-9a-f]{10})/u.exec(output)?.[1] ?? "";
      await deliverReply(fixture, `Trage ich ein.\n<NEON_SCHEDULE_PROPOSAL id="${proposalId}" />`);
      fixture.clock.nowMs = Date.parse("2027-03-29T06:30:00.000Z");

      const clicked = await click(fixture, buttonsOf(fixture.cardPosts[0])[0]?.customId ?? "", ownerUserId);
      assert.equal(clicked.message, "Nicht aktiviert. Der Zeitpunkt ist schon vorbei.");
      assert.deepEqual(await jobs(fixture.root), []);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  it("re-checks a stored proposal before its card shows it: redacted prompt, recomputed sentence, schedule limits", async () => {
    const fixture = await createFixture();
    try {
      const fakeToken = ["sk", "live", "abcdefghijklmnop1234"].join("_");
      const forgedId = propose(fixture);
      const stored = openNeonScheduledTurnProposalStore(fixture.root).get(forgedId);
      assert.ok(stored);
      await appendFile(
        resolveNeonScheduledTurnProposalPath(fixture.root),
        `${JSON.stringify({ ...stored, revision: 1, prompt: `Sende ${fakeToken}`, sentence: "Einmalig, harmlos" })}\n`,
        "utf8"
      );
      await deliverReply(fixture, `Trage ich ein.\n<NEON_SCHEDULE_PROPOSAL id="${forgedId}" />`);
      const card = fixture.cardPosts[0]?.content ?? "";
      assert.ok(!card.includes(fakeToken), card);
      assert.ok(!card.includes("Einmalig, harmlos"), card);
      assert.match(card, /Jeden Montag–Freitag um 07:30 \(Europe\/Berlin\)/u);

      const tooOften = propose(fixture);
      const second = openNeonScheduledTurnProposalStore(fixture.root).get(tooOften);
      assert.ok(second);
      await appendFile(
        resolveNeonScheduledTurnProposalPath(fixture.root),
        `${JSON.stringify({ ...second, revision: 1, schedule: "*/1 * * * *" })}\n`,
        "utf8"
      );
      const reply = await deliverReply(fixture, `Noch einer.\n<NEON_SCHEDULE_PROPOSAL id="${tooOften}" />`);
      assert.notEqual(reply.reason, "scheduled-turn-card");
      assert.equal(fixture.cardPosts.length, 1);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  it("shows no card for a proposal it cannot honour and says why in the reply", async () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly env?: Readonly<Record<string, string | undefined>>;
      readonly userId?: string;
      readonly proposedBeforeRun?: boolean;
      readonly note: RegExp;
    }> = [
      { name: "stranger asked", userId: strangerUserId, note: /Nur der Besitzer kann geplante Läufe anlegen\./u },
      { name: "store off", env: { ...armedEnv, NEON_CRON_STORE_ENABLED: undefined }, note: /Geplante Läufe sind hier ausgeschaltet\./u },
      { name: "outbound not armed", env: { ...armedEnv, NEON_CUTOVER_OUTBOUND_ENABLED: undefined }, note: /Senden ist hier nicht freigeschaltet\./u },
      { name: "earlier turn", proposedBeforeRun: true, note: /gehört nicht zu dieser Anfrage/u }
    ];
    for (const testCase of cases) {
      const fixture = await createFixture(testCase.env ?? armedEnv);
      try {
        const proposalId = propose(fixture, testCase.proposedBeforeRun ? startMs - 60_000 : startMs);
        const reply = await deliverReply(
          fixture,
          `Trage ich ein.\n<NEON_SCHEDULE_PROPOSAL id="${proposalId}" />`,
          testCase.userId ?? ownerUserId
        );
        assert.equal(fixture.cardPosts.length, 0, testCase.name);
        assert.notEqual(reply.reason, "scheduled-turn-card", testCase.name);
        assert.match(fixture.textPosts.join("\n") + reply.bodyPreview, testCase.note, testCase.name);
        assert.equal(openNeonScheduledTurnProposalStore(fixture.root).get(proposalId)?.claim, undefined, testCase.name);
      } finally {
        await rm(fixture.root, { force: true, recursive: true });
      }
    }
  });
});

describe("Doctor: scheduled-turns row", () => {
  it("counts active, proposed, disabled and failing scheduled turns and warns on failures", async () => {
    const fixture = await createFixture();
    try {
      const activated = propose(fixture);
      await deliverReply(fixture, `Trage ich ein.\n<NEON_SCHEDULE_PROPOSAL id="${activated}" />`);
      await click(fixture, buttonsOf(fixture.cardPosts[0])[0]?.customId ?? "", ownerUserId);
      const waiting = propose(fixture);
      await deliverReply(fixture, `Noch einer.\n<NEON_SCHEDULE_PROPOSAL id="${waiting}" />`);
      await addJob(fixture.root, "weekly", "0 9 * * 1");
      await addJob(fixture.root, "paused", "0 18 * * *");
      await mutateJob(fixture.root, "paused", "disable");
      const [weekly] = (await jobs(fixture.root)).filter((job) => job.id === "weekly");
      assert.ok(weekly);
      await writeNeonCronJobHealth(fixture.root, {
        version: 1,
        jobs: {
          weekly: {
            definitionAtMs: weekly.updatedAtMs,
            consecutiveFailures: 2,
            backoffUntil: new Date(startMs + 300_000).toISOString(),
            lastFailure: "model refused the request"
          }
        }
      });

      const snapshot = await createNeonDoctorSnapshot(fixture.root, {
        now: () => new Date(fixture.clock.nowMs),
        env: {},
        referenceRoot: join(fixture.root, "upstream"),
        transcriptProjectsDir: join(fixture.root, "transcripts")
      });
      const row = snapshot.checks.find((check) => check.id === "scheduled-turns");
      assert.ok(row);
      assert.equal(row.label, "Scheduled Turns");
      assert.equal(row.state, "warn");
      assert.equal(row.summary, "2 active, 1 proposed, 1 disabled, 1 failing.");
      assert.ok(row.details.includes("failing=weekly"));
      assert.ok(row.details.includes(`proposed=${waiting}`));
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  it("does not call a done one-shot active", async () => {
    const fixture = await createFixture();
    try {
      const doneAt = new Date(startMs + 3_600_000).toISOString();
      await addJob(fixture.root, "once-done", `at:${doneAt}`);
      await addJob(fixture.root, "once-later", `at:${new Date(startMs + 30 * 3_600_000).toISOString()}`);
      await writeNeonCronDaemonCursor(resolveNeonCronDaemonCursorPath(fixture.root), { version: 1, emitted: { "once-done": doneAt }, ticks: 1 });
      fixture.clock.nowMs = startMs + 2 * 3_600_000;

      const row = (await doctor(fixture)).checks.find((check) => check.id === "scheduled-turns");
      assert.equal(row?.summary, "1 active, 0 proposed, 1 disabled, 0 failing.");
      assert.ok(row?.details.includes("finished=once-done"), row?.details.join(" "));
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  it("passes an install without scheduled turns", async () => {
    const root = await mkdtemp(join(tmpdir(), "neonika-schedule-doctor-"));
    try {
      const snapshot = await createNeonDoctorSnapshot(root, {
        now: () => new Date(startMs),
        env: {},
        referenceRoot: join(root, "upstream"),
        transcriptProjectsDir: join(root, "transcripts")
      });
      const row = snapshot.checks.find((check) => check.id === "scheduled-turns");
      assert.equal(row?.state, "pass");
      assert.equal(row?.summary, "0 active, 0 proposed, 0 disabled, 0 failing.");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});

describe("Unreadable scheduled-turn state", () => {
  it("keeps every job paused while cron-job-health.json is unreadable and says so in Doctor", async () => {
    const fixture = await createFixture();
    const inputs: ICodexHarnessInput[] = [];
    try {
      await addJob(fixture.root, "daily", "30 7 * * *");
      await mkdir(join(fixture.root, "state", "automation"), { recursive: true });
      await writeFile(resolveNeonCronJobHealthPath(fixture.root), "{ not json", "utf8");
      fixture.clock.nowMs = Date.parse("2027-03-29T05:31:00.000Z");

      assert.equal((await readNeonCronJobHealth(fixture.root)).unreadable, true);
      const tick = await daemon(fixture, replyingRuntime(fixture, inputs, "Lief.")).tickOnce();
      assert.equal(tick.execution.createdRunCount, 0);
      assert.deepEqual(inputs, []);

      const status = await createNeonCronDaemonStatusSnapshot(fixture.root, { now: () => new Date(fixture.clock.nowMs) });
      assert.equal(status.jobs.find((job) => job.id === "daily")?.state, "disabled");
      const row = (await doctor(fixture)).checks.find((check) => check.id === "scheduled-turns");
      assert.equal(row?.state, "warn");
      assert.match(row?.summary ?? "", /cron-job-health\.json is unreadable/u);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  it("answers /api/neon-cron when the cron store or the proposals cannot be read", async () => {
    const fixture = await createFixture();
    try {
      await mkdir(resolveNeonScheduledTurnProposalPath(fixture.root), { recursive: true });
      const status = await createNeonCronDaemonStatusSnapshot(fixture.root, { now: () => new Date(fixture.clock.nowMs) });
      assert.equal(status.storeState, "unreadable");
      assert.deepEqual(status.proposals, []);
      assert.ok(!status.cursorPath.startsWith("/"), status.cursorPath);
      assert.equal(status.cursorPath, "state/automation/cron-daemon-cursor.json");
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });
});

async function doctor(fixture: IFixture): ReturnType<typeof createNeonDoctorSnapshot> {
  return await createNeonDoctorSnapshot(fixture.root, {
    now: () => new Date(fixture.clock.nowMs),
    env: {},
    referenceRoot: join(fixture.root, "upstream"),
    transcriptProjectsDir: join(fixture.root, "transcripts")
  });
}

async function addJob(root: string, id: string, schedule: string, atMs = startMs): Promise<void> {
  const resolved = resolveNeonCronMutation(await jobs(root), {
    id, mutation: "add", atMs, schedule, label: id, timeZone: "Europe/Berlin", ownerId
  });
  assert.ok(resolved.ok);
  await appendNeonCronStoreEvent(root, resolveNeonCronStoreGate(armedEnv), resolved.event);
}

async function mutateJob(root: string, id: string, mutation: "disable"): Promise<void> {
  const resolved = resolveNeonCronMutation(await jobs(root), { id, mutation, atMs: startMs + 1_000 });
  assert.ok(resolved.ok);
  await appendNeonCronStoreEvent(root, resolveNeonCronStoreGate(armedEnv), resolved.event);
}

async function createFixture(env: Readonly<Record<string, string | undefined>> = armedEnv): Promise<IFixture> {
  const root = await mkdtemp(join(tmpdir(), "neonika-schedule-cards-"));
  const clock = { nowMs: startMs };
  const now = (): Date => new Date(clock.nowMs);
  const cardPosts: ICardPost[] = [];
  const textPosts: string[] = [];
  const registry = createNeonDiscordComponentActionRegistry({ now });
  const cards = createNeonScheduledTurnCardRuntime({
    projectRoot: root,
    registry,
    env,
    allowedChannelIds: [channelId],
    owner: { ownerId, discordUserId: ownerUserId },
    now,
    transport: {
      postComponents: async (_target, content, rows) => {
        cardPosts.push({ content, rows });
        return { messageId: `card-${cardPosts.length}` };
      }
    }
  });
  const sender = createNeonCanaryOutboundSender({
    env,
    channelAllowlist: { channels: new Set([channelId]), configured: true },
    transport: {
      postMessage: async (_target, body) => {
        textPosts.push(body);
        return { messageId: `text-${textPosts.length}` };
      }
    }
  });
  return { root, clock, registry, cards, cardPosts, textPosts, sender };
}

function propose(fixture: IFixture, nowMs = fixture.clock.nowMs): string {
  const { output } = runNeonCronProposeCommand(
    ["--cron", "30 7 * * 1-5", "--text", "Angebote", "--prompt", "Erinnere an die offenen Angebote.", "--tz", "Europe/Berlin"],
    { projectRoot: fixture.root, env: {}, nowMs }
  );
  const id = /Proposal (sp[0-9a-f]{10})/u.exec(output)?.[1];
  assert.ok(id, output);
  return id;
}

async function deliverReply(
  fixture: IFixture,
  finalText: string,
  userId = ownerUserId
): ReturnType<typeof deliverNeonCanaryReplyForRun> {
  return await deliverNeonCanaryReplyForRun({
    run: createRun(fixture.root, finalText, userId),
    sender: fixture.sender,
    replyMode: "channel",
    projectRoot: fixture.root,
    scheduleCards: fixture.cards
  });
}

async function click(
  fixture: IFixture,
  customId: string,
  userId: string
): ReturnType<INeonDiscordComponentActionRegistry["dispatch"]> {
  return await fixture.registry.dispatch({
    interactionId: `click-${userId}-${customId.length}`,
    kind: "button",
    customId,
    userId,
    guildId,
    channelId,
    createdAt: new Date(fixture.clock.nowMs).toISOString()
  });
}

function buttonsOf(post: ICardPost | undefined): ReadonlyArray<{ readonly label: string; readonly customId?: string }> {
  const row = post?.rows[0];
  return row && "buttons" in row ? row.buttons : [];
}

async function jobs(root: string): Promise<readonly INeonCronStoreJob[]> {
  return projectNeonCronStoreJobs(await readNeonCronStoreEvents(root));
}

function daemon(fixture: IFixture, agentRuntime: INeonScheduledAgentRuntime): ReturnType<typeof createNeonCronDaemonService> {
  return createNeonCronDaemonService({
    projectRoot: fixture.root,
    intervalMs: 60_000,
    gate: resolveNeonCronTimerGate({ NEON_CRON_TIMER_ENABLED: "ready" }),
    agentId: "chaty",
    agentRuntime,
    now: () => new Date(fixture.clock.nowMs)
  });
}

function replyingRuntime(fixture: IFixture, inputs: ICodexHarnessInput[], finalText: string): INeonScheduledAgentRuntime {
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
    sender: fixture.sender,
    maxAttempts: 1
  };
}

function createRun(workspaceRoot: string, finalText: string, userId: string): INeonGatewayShadowRun {
  return {
    runId: "run-schedule-card",
    mode: "shadow",
    status: "completed",
    request: {
      channel: "discord",
      accountId: "default",
      guildId,
      channelId,
      messageId: "message-schedule-card",
      userId,
      userDisplayName: "Operator",
      agentId: "chaty",
      workspaceRoot,
      mode: "write",
      contentPreview: "Erinnere mich werktags um 7:30 an die Angebote.",
      receivedAt: new Date(startMs - 1_000).toISOString()
    },
    harnessId: "codex-app-server",
    harnessSessionKey: "discord:default:schedule-card",
    memoryState: "skipped",
    events: [],
    finalText,
    delivery: { state: "suppressed", targetChannel: "discord", targetChannelId: channelId, reason: "shadow-mode", finalText: "" },
    startedAt: new Date(startMs - 1_000).toISOString(),
    completedAt: new Date(startMs + 1_000).toISOString()
  };
}
