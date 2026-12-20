// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  ICodexHarness,
  ICodexHarnessInput,
  ICodexHarnessResult,
  TCodexHarnessEvent
} from "../harness/types.js";
import { createNeonDiscordComponentActionRegistry } from "./discordComponentActionRegistry.js";
import type { INeonDiscordIngressPolicy, INeonDiscordMessageEnvelope } from "./discordIngress.js";
import { createNeonDiscordProgressCardRuntime } from "./discordProgressCard.js";
import type { INeonDiscordRecoveryRuntime } from "./discordRecoveryFlow.js";
import { createNeonDiscordRunControl } from "./discordRunControl.js";
import { startNeonDiscordShadowTap, type INeonDiscordTapAdapter } from "./discordShadowTap.js";
import { createNeonInFlightRunRegistry, resolveNeonInFlightRunGate } from "./inFlightRunRegistry.js";
import type { INeonOutboundSender } from "./outboundSender.js";
import {
  NEON_RUN_STALL_ABORT_MS,
  NEON_RUN_STALL_TOOL_ABORT_MS,
  NEON_RUN_STALL_WARN_MS,
  withNeonRunStallWatchdog,
  type INeonRunStallScheduler
} from "./runStallWatchdog.js";
import { createNeonSessionActorQueue } from "./sessionActorQueue.js";
import type { TNeonGatewayRunStatus } from "./types.js";

/**
 * Local smoke for the stall watchdog: one Discord message through the real
 * tap (ingress, session queue, progress card, reply loop) against a fake
 * harness whose turn hangs. A fake clock and manual ticks replace minutes of
 * waiting. Nothing leaves the process: card transport and reply sender record.
 * Production posture: the in-flight gate stays off, so the interrupt can only
 * use the turn ids the harness reports through `onTurnState`.
 */

export interface INeonRunStallWatchdogSmokeOptions {
  /** When true the recovery turn hangs too and the run must end failed. */
  readonly recoveryHangs?: boolean;
}

export interface INeonRunStallWatchdogSmokeReport {
  readonly harnessTurns: number;
  readonly recoveryPrompt: string | undefined;
  readonly interruptedTurnIds: readonly string[];
  readonly cardPosts: number;
  readonly cardBodies: readonly string[];
  readonly warningShown: boolean;
  readonly restartShown: boolean;
  readonly deliveries: readonly string[];
  readonly recoveryCardsStarted: number;
  readonly runStatus: TNeonGatewayRunStatus | undefined;
  readonly logLines: readonly string[];
}

const SMOKE_BOT_USER_ID = "900000000000000001";
const SMOKE_GUILD_ID = "900000000000000002";
const SMOKE_CHANNEL_ID = "900000000000000003";
const SMOKE_RECOVERY_ANSWER = "Stand geprüft, der Entwurf liegt fertig im Projekt.";

export async function runNeonRunStallWatchdogSmoke(
  options: INeonRunStallWatchdogSmokeOptions = {}
): Promise<INeonRunStallWatchdogSmokeReport> {
  const projectRoot = await mkdtemp(join(tmpdir(), "neonika-run-stall-smoke-"));
  const clock = { nowMs: Date.now() };
  const now = (): Date => new Date(clock.nowMs);
  const scheduler = new ManualStallScheduler();
  const registry = createNeonInFlightRunRegistry({ gate: resolveNeonInFlightRunGate({}), now });
  const interruptedTurnIds: string[] = [];
  const logLines: string[] = [];
  const cardBodies: string[] = [];
  const deliveries: string[] = [];
  let cardPosts = 0;
  let recoveryCardsStarted = 0;
  let runStatus: TNeonGatewayRunStatus | undefined;
  const fake = new HangingSmokeHarness(options.recoveryHangs === true);
  const harness = withNeonRunStallWatchdog(fake, {
    config: {
      enabled: true,
      warnMs: NEON_RUN_STALL_WARN_MS,
      abortMs: NEON_RUN_STALL_ABORT_MS,
      toolAbortMs: NEON_RUN_STALL_TOOL_ABORT_MS
    },
    inFlightRuns: registry,
    interruptRun: async (turn) => {
      interruptedTurnIds.push(turn.turnId);
    },
    now: () => clock.nowMs,
    scheduler,
    log: (line) => logLines.push(line)
  });
  const sessionQueue = createNeonSessionActorQueue();
  const runControl = createNeonDiscordRunControl({
    inFlightRuns: registry,
    sessionQueue,
    interruptRun: async (record) => {
      interruptedTurnIds.push(record.turnId);
    },
    now
  });
  const progressCards = createNeonDiscordProgressCardRuntime({
    registry: createNeonDiscordComponentActionRegistry({ now }),
    runControl,
    now,
    minUpdateMs: 1,
    transport: {
      post: async (_target, body) => {
        cardPosts += 1;
        cardBodies.push(body);
        return { messageId: "smoke-card-1" };
      },
      edit: async (_target, _messageId, body) => {
        cardBodies.push(body);
      }
    }
  });
  const sender: INeonOutboundSender = {
    sendText: async (target, message) => {
      deliveries.push(message);
      return {
        outboundSent: true,
        target,
        bodyPreview: message.slice(0, 24),
        cutoverStage: "canary",
        messageId: `smoke-reply-${deliveries.length}`,
        sentAt: now().toISOString()
      };
    }
  };
  const recoveryCards: INeonDiscordRecoveryRuntime = {
    start: async () => {
      recoveryCardsStarted += 1;
      return { state: "recovery-pending", recoveryId: "smoke-recovery", messageId: "smoke-recovery-card" };
    },
    handleAction: async () => ({ message: "smoke" })
  };
  const adapter = new MemorySmokeTapAdapter();

  try {
    const handle = await startNeonDiscordShadowTap({
      token: "smoke-token",
      projectRoot,
      adapter,
      mapMessage: (message) => message,
      policy: createSmokePolicy(projectRoot),
      memory: { state: "skipped", hitCount: 0, note: "run stall watchdog smoke" },
      harness,
      progressCards,
      recoveryCards,
      runControl,
      canaryReplySender: sender,
      sessionQueue,
      now,
      writeRun: async (_root, run) => {
        runStatus = run.status;
      }
    });

    try {
      const pending = adapter.emit(createSmokeEnvelope(now().toISOString()));
      await waitFor(() => fake.turns === 1);
      await advance(clock, scheduler, NEON_RUN_STALL_WARN_MS);
      await advance(clock, scheduler, NEON_RUN_STALL_ABORT_MS - NEON_RUN_STALL_WARN_MS);
      await waitFor(() => fake.turns === 2);
      if (options.recoveryHangs === true) {
        await advance(clock, scheduler, NEON_RUN_STALL_WARN_MS);
        await advance(clock, scheduler, NEON_RUN_STALL_ABORT_MS - NEON_RUN_STALL_WARN_MS);
      }
      await pending;
    } finally {
      await handle.close();
    }

    return {
      harnessTurns: fake.turns,
      recoveryPrompt: fake.prompts[1],
      interruptedTurnIds,
      cardPosts,
      cardBodies,
      warningShown: cardBodies.some((body) => body.includes("⚠️ Seit 2 Min keine Aktivität")),
      restartShown: cardBodies.some((body) => body.includes("🔁 Nach 6 Min ohne Aktivität abgebrochen")),
      deliveries,
      recoveryCardsStarted,
      runStatus,
      logLines
    };
  } finally {
    await rm(projectRoot, { force: true, recursive: true });
  }
}

/** Returns the broken expectations; empty means the smoke passed. */
export function evaluateNeonRunStallWatchdogSmoke(
  report: INeonRunStallWatchdogSmokeReport,
  recoveryHangs: boolean
): readonly string[] {
  const failures: string[] = [];
  const expect = (ok: boolean, message: string): void => {
    if (!ok) {
      failures.push(message);
    }
  };
  expect(report.harnessTurns === 2, `expected 2 harness turns, saw ${report.harnessTurns}`);
  expect(report.cardPosts === 1, `expected 1 progress card post, saw ${report.cardPosts}`);
  expect(report.warningShown, "warning line missing on the progress card");
  expect(report.restartShown, "restart line missing on the progress card");
  expect(report.interruptedTurnIds[0] === "turn-smoke-1", "first turn was not interrupted");
  if (recoveryHangs) {
    expect(report.runStatus === "failed", `expected failed run, saw ${report.runStatus ?? "none"}`);
    expect(report.recoveryCardsStarted === 1, `expected 1 recovery card, saw ${report.recoveryCardsStarted}`);
  } else {
    expect(report.runStatus === "completed", `expected completed run, saw ${report.runStatus ?? "none"}`);
    expect(report.deliveries.length === 1, `expected exactly 1 reply, saw ${report.deliveries.length}`);
    expect(report.deliveries[0]?.includes(SMOKE_RECOVERY_ANSWER) === true, "reply is not the recovery answer");
    expect(report.recoveryCardsStarted === 0, "recovery card started for a recovered run");
  }
  return failures;
}

export function renderNeonRunStallWatchdogSmokeReport(
  report: INeonRunStallWatchdogSmokeReport,
  recoveryHangs: boolean
): string {
  return [
    `Neonika Run Stall Watchdog Smoke (${recoveryHangs ? "recovery hangs" : "recovery answers"})`,
    `Harness turns: ${report.harnessTurns} (1 + exactly one recovery)`,
    `Interrupted turns: ${report.interruptedTurnIds.join(", ") || "none"}`,
    `Progress card posts: ${report.cardPosts}`,
    `Warning on card: ${report.warningShown}`,
    `Restart line on card: ${report.restartShown}`,
    `Run status: ${report.runStatus ?? "unknown"}`,
    `Replies delivered: ${report.deliveries.length}`,
    ...report.deliveries.map((delivery) => `- ${delivery.replace(/\s+/gu, " ").slice(0, 120)}`),
    `Recovery cards started: ${report.recoveryCardsStarted}`,
    "Watchdog log:",
    ...report.logLines.map((line) => `- ${line}`),
    "Last card body:",
    report.cardBodies.at(-1) ?? "(none)"
  ].join("\n");
}

class ManualStallScheduler implements INeonRunStallScheduler {
  private readonly intervals = new Set<() => void>();

  every(callback: () => void): () => void {
    this.intervals.add(callback);
    return () => {
      this.intervals.delete(callback);
    };
  }

  after(): () => void {
    // Interrupts settle immediately in the smoke; the bound never fires.
    return () => undefined;
  }

  tick(): void {
    for (const callback of [...this.intervals]) {
      callback();
    }
  }
}

class HangingSmokeHarness implements ICodexHarness {
  readonly id = "codex-app-server" as const;
  readonly prompts: string[] = [];
  turns = 0;

  constructor(private readonly recoveryHangs: boolean) {}

  async run(input: ICodexHarnessInput): Promise<ICodexHarnessResult> {
    this.turns += 1;
    this.prompts.push(input.prompt);
    // Reports like the Codex harness: thread phase, turn request, own turn ids.
    input.onTurnState?.({ state: "preparing" });
    input.onTurnState?.({ state: "requested" });
    input.onTurnState?.({ state: "started", threadId: "thread-smoke", turnId: `turn-smoke-${this.turns}` });
    const events: TCodexHarnessEvent[] = [];
    const emit = (event: TCodexHarnessEvent): void => {
      events.push(event);
      input.onEvent?.(event);
    };

    if (this.turns === 1 || this.recoveryHangs) {
      emit({ kind: "tool-start", toolName: "command", detail: "npm run build" });
      emit({ kind: "tool-output", toolName: "command", output: "item.completed commandExecution", detail: "npm run build" });
      await waitForAbort(input.abortSignal);
      const final: TCodexHarnessEvent = { kind: "final", text: "Codex app-server turn interrupted by local abort signal." };
      emit(final);
      return { sessionKey: "smoke-session", memoryState: input.memory.state, events, finalText: final.text, cancelled: true };
    }
    emit({ kind: "tool-start", toolName: "file-change", detail: "1 Datei(en)" });
    emit({ kind: "tool-output", toolName: "file-change", output: "item.completed fileChange", detail: "1 Datei(en)" });
    emit({ kind: "assistant-delta", text: SMOKE_RECOVERY_ANSWER });
    emit({ kind: "final", text: SMOKE_RECOVERY_ANSWER });
    return { sessionKey: "smoke-session", memoryState: input.memory.state, events, finalText: SMOKE_RECOVERY_ANSWER };
  }
}

class MemorySmokeTapAdapter implements INeonDiscordTapAdapter<INeonDiscordMessageEnvelope> {
  private onMessage: ((message: INeonDiscordMessageEnvelope) => void | Promise<void>) | undefined;

  listen(onMessage: (message: INeonDiscordMessageEnvelope) => void | Promise<void>): void {
    this.onMessage = onMessage;
  }

  async login(): Promise<void> {
    return undefined;
  }

  async close(): Promise<void> {
    this.onMessage = undefined;
  }

  async emit(message: INeonDiscordMessageEnvelope): Promise<void> {
    await this.onMessage?.(message);
  }
}

function createSmokePolicy(workspaceRoot: string): INeonDiscordIngressPolicy {
  return {
    agentId: "chaty",
    workspaceRoot,
    mode: "read-only",
    botUserId: SMOKE_BOT_USER_ID,
    mentionPolicy: "guild",
    allowedGuildIds: [SMOKE_GUILD_ID],
    allowedChannelIds: [SMOKE_CHANNEL_ID],
    ignoredUserIds: []
  };
}

function createSmokeEnvelope(createdAt: string): INeonDiscordMessageEnvelope {
  return {
    accountId: "default",
    guildId: SMOKE_GUILD_ID,
    channelId: SMOKE_CHANNEL_ID,
    messageId: "900000000000000004",
    author: { id: "smoke-owner", username: "operator", displayName: "Operator" },
    content: `<@${SMOKE_BOT_USER_ID}> Prospekt bauen`,
    createdAt,
    mentionedUserIds: [SMOKE_BOT_USER_ID]
  };
}

async function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  if (!signal || signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function advance(clock: { nowMs: number }, scheduler: ManualStallScheduler, ms: number): Promise<void> {
  clock.nowMs += ms;
  scheduler.tick();
  await drain();
}

// Bounded by wall time, not by loop turns: the tap does real file I/O before
// the harness sees the message, and that takes a varying number of turns.
async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("Run stall smoke: condition not reached");
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function drain(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
