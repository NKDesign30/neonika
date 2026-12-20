// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveNeonAgentAttachment } from "../agents/registry.js";
import { createNeonCronDaemonService } from "../automation/cronDaemonService.js";
import { projectNeonCronStoreJobs, readNeonCronStoreEvents } from "../automation/cronStore.js";
import { resolveNeonCronTimerGate } from "../automation/cronTimerRuntime.js";
import { resolveNeonScheduledAgentExecutionGate } from "../automation/scheduledAgentExecution.js";
import { runNeonCronProposeCommand } from "../automation/scheduledTurnProposals.js";
import { buildNeonScheduledTurnsDoctorCheck } from "../doctor/scheduledTurnsCheck.js";
import type { ICodexHarness, ICodexHarnessInput, ICodexHarnessResult } from "../harness/types.js";
import {
  createNeonDiscordComponentActionRegistry,
  type INeonDiscordComponentInteractionEvent
} from "./discordComponentActionRegistry.js";
import type { TNeonDiscordActionRow } from "./discordComponentPayload.js";
import type { INeonDiscordMessageEnvelope } from "./discordIngress.js";
import { startNeonDiscordShadowTap, type INeonDiscordTapAdapter } from "./discordShadowTap.js";
import { createNeonCanaryOutboundSender, resolveNeonCanaryChannelAllowlist } from "./outboundSender.js";
import { createNeonScheduledTurnCardRuntime } from "./scheduledTurnCards.js";

// Local smoke for schedule proposals: two owner messages through the real
// Discord tap (ingress, harness, reply loop, component ingress) with a fake
// clock and recording transports. The fake agent runs `cron-propose` like the
// real one; the first card is activated after a stranger's refused click, the
// second dismissed; then the cron daemon ticks through the job's first window.
// Nothing leaves the process.

const botUserId = "900000000000000021";
const guildId = "900000000000000022";
const channelId = "900000000000000023";
const ownerUserId = "900000000000000024";
const strangerUserId = "900000000000000025";
// Monday 29 March 2027, 07:00 in Berlin; the proposal asks for 07:30 on weekdays.
const startMs = Date.parse("2027-03-29T05:00:00.000Z");
const firstWindowMs = Date.parse("2027-03-29T05:31:00.000Z");
const scheduledAnswer = "Drei Angebote sind offen.";

interface ISmokeCard {
  readonly content: string;
  readonly rows: readonly TNeonDiscordActionRow[];
}

export async function runNeonScheduledTurnCardsSmoke(): Promise<string> {
  const projectRoot = await mkdtemp(join(tmpdir(), "neonika-schedule-cards-smoke-"));
  const clock = { nowMs: startMs };
  const now = (): Date => new Date(clock.nowMs);
  const env = {
    NEON_CRON_STORE_ENABLED: "ready",
    // Presence only: the outbound precondition never reads the value.
    NEON_DISCORD_BOT_TOKEN: "smoke",
    NEON_CUTOVER_STAGE: "canary",
    NEON_CUTOVER_CANARY_APPROVED: "ready",
    NEON_CUTOVER_OUTBOUND_ENABLED: "ready",
    NEON_CUTOVER_CANARY_CHANNELS: channelId
  };
  const cards: ISmokeCard[] = [];
  const posts: string[] = [];
  const sender = createNeonCanaryOutboundSender({
    env,
    channelAllowlist: resolveNeonCanaryChannelAllowlist(env),
    now,
    transport: {
      postMessage: async (_target, body) => {
        posts.push(body);
        return { messageId: `smoke-post-${posts.length}` };
      }
    }
  });
  const registry = createNeonDiscordComponentActionRegistry({ now });
  const scheduleCards = createNeonScheduledTurnCardRuntime({
    projectRoot,
    registry,
    env,
    allowedChannelIds: [channelId],
    owner: { ownerId: "smoke-owner", discordUserId: ownerUserId },
    now,
    transport: {
      postComponents: async (_target, content, rows) => {
        cards.push({ content, rows });
        return { messageId: `smoke-card-${cards.length}` };
      }
    }
  });
  const harness = new ProposingSmokeHarness(projectRoot, clock);
  const adapter = new MemoryScheduleTapAdapter();

  try {
    const tap = await startNeonDiscordShadowTap({
      token: "smoke",
      projectRoot,
      adapter,
      mapMessage: (message) => message,
      policy: {
        agentId: "chaty",
        workspaceRoot: projectRoot,
        mode: "write",
        botUserId,
        mentionPolicy: "guild",
        allowedGuildIds: [guildId],
        allowedChannelIds: [channelId]
      },
      memory: { state: "skipped", hitCount: 0, note: "schedule cards smoke" },
      harness,
      componentActionRegistry: registry,
      canaryReplySender: sender,
      canaryReplyMode: "channel",
      scheduleCards,
      now
    });
    let foreign: string;
    let activated: string;
    let dismissed: string;
    try {
      await adapter.emit(ownerMessage("900000000000000031", "Erinnere mich werktags um 7:30 an die offenen Angebote."));
      foreign = await adapter.click(buttonId(cards[0], "Aktivieren"), strangerUserId);
      activated = await adapter.click(buttonId(cards[0], "Aktivieren"), ownerUserId);
      await adapter.emit(ownerMessage("900000000000000032", "Und noch einmal dasselbe."));
      dismissed = await adapter.click(buttonId(cards[1], "Verwerfen"), ownerUserId);
    } finally {
      await tap.close();
    }

    const daemon = createNeonCronDaemonService({
      projectRoot,
      intervalMs: 60_000,
      gate: resolveNeonCronTimerGate({ NEON_CRON_TIMER_ENABLED: "ready" }),
      agentId: "chaty",
      agentRuntime: {
        gate: resolveNeonScheduledAgentExecutionGate({ NEON_SCHEDULED_AGENT_EXECUTION_ENABLED: "ready" }),
        resolveAgent: (agentId) => resolveNeonAgentAttachment(agentId),
        resolveHarness: () => harness,
        resolveMemory: async () => ({ state: "skipped", hitCount: 0, note: "schedule cards smoke" }),
        sender,
        maxAttempts: 1
      },
      now
    });
    clock.nowMs = firstWindowMs;
    const firstTick = await daemon.tickOnce();
    clock.nowMs = firstWindowMs + 14 * 60_000;
    const secondTick = await daemon.tickOnce();
    const jobs = projectNeonCronStoreJobs(await readNeonCronStoreEvents(projectRoot));
    const doctor = await buildNeonScheduledTurnsDoctorCheck(projectRoot, { nowMs: clock.nowMs, env });

    const card = cards[0]?.content ?? "";
    const job = jobs[0];
    const pass = cards.length === 2 && !/NEON_SCHEDULE/u.test(card) && card.startsWith("Trage ich ein.") &&
      foreign === "Diese Aktion gehört einem anderen Nutzer." && activated.startsWith("Aktiviert:") &&
      dismissed.startsWith("Verworfen.") && jobs.length === 1 && job?.ownerId === "smoke-owner" &&
      job.deliveryTarget?.to === channelId && firstTick.execution.deliveredRunCount === 1 &&
      secondTick.execution.createdRunCount === 0 && harness.scheduledTurns === 1 &&
      posts.length === 1 && posts[0] === scheduledAnswer &&
      doctor.summary === "1 active, 0 proposed, 0 disabled, 0 failing.";
    const report = [
      `Neonika schedule cards smoke: ${pass ? "pass" : "fail"}`,
      `Cards posted: ${cards.length} (${buttonLabels(cards[0]).join(" + ") || "no buttons"})`,
      `Card: ${card.replace(/\n/gu, " | ")}`,
      `Stranger click: ${foreign}`,
      `Owner click: ${activated}`,
      `Second card, owner dismisses: ${dismissed}`,
      `Cron store: ${jobs.length} job(s)${job ? `: ${job.id} ${job.schedule} ${job.timeZone ?? "UTC"} agent=${job.agentId ?? "none"} owner=linked target=channel` : ""}`,
      `Daemon 07:31: ${firstTick.execution.executedRunCount} turn(s), ${firstTick.execution.deliveredRunCount} posted`,
      `Daemon 07:45: ${secondTick.execution.createdRunCount} run(s) (one per window)`,
      `Channel posts: ${posts.length}${posts[0] ? ` (${posts[0]})` : ""}`,
      `Doctor: ${doctor.state.toUpperCase()} ${doctor.label}: ${doctor.summary}`
    ].join("\n");
    if (!pass) {
      throw new Error(report);
    }
    return report;
  } finally {
    await rm(projectRoot, { force: true, recursive: true });
  }
}

function ownerMessage(messageId: string, text: string): INeonDiscordMessageEnvelope {
  return {
    accountId: "default",
    guildId,
    channelId,
    messageId,
    author: { id: ownerUserId, username: "operator", displayName: "Operator" },
    content: `<@${botUserId}> ${text}`,
    createdAt: new Date(startMs).toISOString(),
    mentionedUserIds: [botUserId]
  };
}

function buttonId(card: ISmokeCard | undefined, label: string): string {
  const row = card?.rows[0];
  const button = row && "buttons" in row ? row.buttons.find((candidate) => candidate.label === label) : undefined;
  return button?.customId ?? "";
}

function buttonLabels(card: ISmokeCard | undefined): readonly string[] {
  const row = card?.rows[0];
  return row && "buttons" in row ? row.buttons.map((button) => button.label) : [];
}

/** Proposes like the real agent on a message; answers a scheduled turn like one. */
class ProposingSmokeHarness implements ICodexHarness {
  readonly id = "codex-app-server" as const;
  scheduledTurns = 0;

  constructor(
    private readonly projectRoot: string,
    private readonly clock: { readonly nowMs: number }
  ) {}

  async run(input: ICodexHarnessInput): Promise<ICodexHarnessResult> {
    let finalText = scheduledAnswer;
    if (input.prompt.includes("Execute scheduled cron job")) {
      this.scheduledTurns += 1;
    } else {
      const proposed = runNeonCronProposeCommand(
        ["--cron", "30 7 * * 1-5", "--text", "Angebote", "--prompt", "Erinnere an die offenen Angebote.", "--tz", "Europe/Berlin"],
        { projectRoot: this.projectRoot, env: {}, nowMs: this.clock.nowMs }
      );
      const marker = proposed.output.split("\n").find((line) => line.startsWith("<NEON_SCHEDULE_PROPOSAL"));
      finalText = ["Trage ich ein.", marker ?? ""].join("\n");
    }
    return {
      sessionKey: "discord:default:schedule-cards-smoke",
      memoryState: input.memory.state,
      events: [{ kind: "final", text: finalText }],
      finalText
    };
  }
}

class MemoryScheduleTapAdapter implements INeonDiscordTapAdapter<INeonDiscordMessageEnvelope> {
  private onMessage: ((message: INeonDiscordMessageEnvelope) => void | Promise<void>) | undefined;
  private onComponent: ((event: INeonDiscordComponentInteractionEvent) => void | Promise<void>) | undefined;
  private clicks = 0;

  listen(onMessage: (message: INeonDiscordMessageEnvelope) => void | Promise<void>): void {
    this.onMessage = onMessage;
  }

  listenComponentInteractions(onInteraction: (event: INeonDiscordComponentInteractionEvent) => void | Promise<void>): void {
    this.onComponent = onInteraction;
  }

  async login(): Promise<void> {
    return undefined;
  }

  async close(): Promise<void> {
    this.onMessage = undefined;
    this.onComponent = undefined;
  }

  async emit(message: INeonDiscordMessageEnvelope): Promise<void> {
    await this.onMessage?.(message);
  }

  /** One button press as Discord delivers it; resolves with the ephemeral answer. */
  async click(customId: string, userId: string): Promise<string> {
    this.clicks += 1;
    let answer = "";
    await this.onComponent?.({
      interaction: {
        interactionId: `smoke-interaction-${this.clicks}`,
        kind: "button",
        customId,
        userId,
        guildId,
        channelId,
        createdAt: new Date(startMs).toISOString()
      },
      deferEphemeral: async () => undefined,
      editEphemeral: async (message) => {
        answer = message;
      }
    });
    return answer;
  }
}
