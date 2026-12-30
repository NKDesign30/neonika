// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

/**
 * Adapted in part from OpenClaw extensions/discord/src/approval-handler.runtime.ts.
 * See THIRD_PARTY_NOTICES.md for attribution and license details.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { readNeonCodexUsageLimitFailure, type ICodexUsageLimitFailure } from "../harness/codexRateLimits.js";
import { formatBerlinStamp, formatNeonCodexUsageLimitNotice } from "../harness/codexRateLimitsFormat.js";
import { readCodexThreadBinding } from "../harness/bindingStore.js";
import { deriveCodexSessionKey } from "../harness/sessionKey.js";
import type { ICodexHarness } from "../harness/types.js";
import { createNeonDiscordIngressDecision, type INeonDiscordIngressPolicy, type INeonDiscordMessageEnvelope } from "./discordIngress.js";
import { createSessionBindingFromGatewayMessage } from "./shadowGateway.js";
import { createNeonSessionActorQueue } from "./sessionActorQueue.js";
import { redactText } from "../harness/redaction.js";
import type { INeonGatewayInboundMessage, INeonGatewayShadowRun, TNeonGatewayRunStatus } from "./types.js";
import { readNeonGatewayRuns } from "./runStore.js";
import type { INeonDeliveryQueueTarget } from "./deliveryQueue.js";
import {
  createNeonDeliveryPayloadHash,
  executeNeonExactlyOnceDelivery
} from "./deliveryReceiptStore.js";
import type {
  INeonDiscordComponentActionContext,
  INeonDiscordComponentActionOutcome,
  INeonDiscordComponentActionRegistry
} from "./discordComponentActionRegistry.js";
import type { TNeonDiscordActionRow } from "./discordComponentPayload.js";
import type { INeonDiscordEmbed } from "./discordRichPayload.js";
import {
  formatNeonDiscordExpiryCountdown,
  neonDiscordSeverityColors
} from "./discordUiColors.js";
import type { INeonOutboundSendResult } from "./outboundSender.js";
import type { INeonCanaryReplyLoopResult } from "./canaryReplyLoop.js";

export type TNeonDiscordRecoveryAction = "retry" | "continue" | "schedule" | "close";
export type TNeonDiscordRecoveryStatus =
  | "preparing"
  | "pending"
  | "scheduled"
  | "running"
  | "recovered"
  | "failed-again"
  | "closed";

export interface INeonDiscordRecoverySession {
  readonly version: 1;
  readonly recoveryId: string;
  readonly runId: string;
  readonly ownerUserId: string;
  readonly sessionKey: string;
  readonly target: INeonDeliveryQueueTarget;
  readonly allowedActions: readonly TNeonDiscordRecoveryAction[];
  readonly status: TNeonDiscordRecoveryStatus;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly retryCustomId?: string;
  readonly continueCustomId?: string;
  readonly scheduleCustomId?: string;
  readonly retryAt?: string;
  readonly closeCustomId?: string;
  readonly cardMessageId?: string;
  readonly selectedAction?: TNeonDiscordRecoveryAction;
  readonly recoveryRunId?: string;
  readonly recoveryRunStatus?: TNeonGatewayRunStatus;
}

export interface INeonDiscordRecoveryTransport {
  postComponents(
    target: INeonDeliveryQueueTarget,
    content: string,
    rows: readonly TNeonDiscordActionRow[],
    embeds?: readonly INeonDiscordEmbed[]
  ): Promise<{ readonly messageId: string }>;
}

export interface INeonDiscordRecoveryExecutionRequest {
  readonly action: "retry" | "continue";
  readonly requiredThreadId?: string;
  readonly run: INeonGatewayShadowRun;
}

export interface ICreateNeonDiscordRecoveryRuntimeOptions {
  readonly projectRoot: string;
  readonly registry: INeonDiscordComponentActionRegistry;
  readonly transport: INeonDiscordRecoveryTransport;
  readonly canContinue: (run: INeonGatewayShadowRun, requiredThreadId?: string) => Promise<boolean>;
  readonly execute: (
    request: INeonDiscordRecoveryExecutionRequest
  ) => Promise<{
    readonly runId: string;
    readonly status: TNeonGatewayRunStatus;
    readonly reply?: Pick<INeonCanaryReplyLoopResult, "state" | "outboundSent" | "messageId">;
  }>;
  readonly now?: () => Date;
  readonly ttlMs?: number;
  readonly onScheduleError?: () => void;
}

export type TNeonDiscordRecoveryStartResult =
  | { readonly state: "not-applicable"; readonly reason: "run-not-failed" | "not-discord" | "recovery-resolved" }
  | { readonly state: "recovery-pending"; readonly recoveryId: string; readonly messageId: string }
  | { readonly state: "transport-error"; readonly recoveryId: string };

export interface INeonDiscordRecoveryRuntime {
  start(run: INeonGatewayShadowRun): Promise<TNeonDiscordRecoveryStartResult>;
  handleAction(context: INeonDiscordComponentActionContext): Promise<INeonDiscordComponentActionOutcome>;
  noteInput?(sessionKey: string, userId: string): void;
  shutdown?(): Promise<void>;
}

const RECOVERY_ACTION_PREFIX = "run-recovery:";
const DEFAULT_RECOVERY_TTL_MS = 30 * 60 * 1_000;
const MAX_RECOVERY_TTL_MS = 24 * 60 * 60 * 1_000;

const quotaMessagePrefix = "recovery-quota:";

export function discordQuotaSourceRunId(run: INeonGatewayShadowRun): string | undefined {
  const messageId = run.request.messageId;
  return messageId?.startsWith(quotaMessagePrefix) ? messageId.slice(quotaMessagePrefix.length) : undefined;
}

export function isNeonDiscordQuotaContinuation(run: INeonGatewayShadowRun): boolean {
  return discordQuotaSourceRunId(run) !== undefined;
}

interface IQuotaOffer {
  readonly sessionKey: string;
  readonly ownerUserId: string;
  readonly retryAt: string;
  readonly threadId: string;
  timer?: NodeJS.Timeout;
  armed?: INeonDiscordRecoverySession;
}

function matchesRecoveryScope(
  session: INeonDiscordRecoverySession, context: INeonDiscordComponentActionContext
): boolean {
  const { interaction } = context;
  return session.recoveryId === context.resourceRef && session.ownerUserId === interaction.userId &&
    session.sessionKey === context.sessionKey && session.target.guildId === interaction.guildId &&
    (session.target.threadId ?? session.target.channelId) === interaction.channelId &&
    (!interaction.messageId || session.cardMessageId === interaction.messageId);
}

async function quotaThread(
  options: ICreateNeonDiscordRecoveryRuntimeOptions,
  run: INeonGatewayShadowRun
): Promise<string | undefined> {
  const interruptedThreadId = readNeonCodexUsageLimitFailure(run.events)?.interruptedThreadId;
  if (!interruptedThreadId || isNeonDiscordQuotaContinuation(run) ||
      run.harnessId !== "codex-app-server" || run.runtime?.provider !== "openai" ||
      run.runtime.runtime !== "codex" || run.runtime.lane !== run.harnessId) {
    return undefined;
  }
  const binding = await readCodexThreadBinding(options.projectRoot, run.harnessSessionKey);
  if (!binding || binding.threadId !== interruptedThreadId ||
      binding.sessionKey !== run.harnessSessionKey || binding.cwd !== run.request.workspaceRoot ||
      binding.model !== run.runtime.model || !(Date.parse(binding.updatedAt) >= Date.parse(run.startedAt) &&
      Date.parse(binding.updatedAt) <= Date.parse(run.completedAt))) {
    return undefined;
  }
  return await options.canContinue(run, binding.threadId) ? binding.threadId : undefined;
}

/** A button authorizes one continuation. No source message fetch, attachments,
 * inferred workflow, agent change, provider fallback or fresh thread. */
export function resolveNeonDiscordQuotaContinuation(input: {
  readonly run: INeonGatewayShadowRun;
  readonly requiredThreadId: string;
  readonly policy: INeonDiscordIngressPolicy;
  readonly resolveHarness: (message: INeonGatewayInboundMessage) => ICodexHarness;
}): { message: INeonDiscordMessageEnvelope; policy: INeonDiscordIngressPolicy; harness: ICodexHarness } | undefined {
  const { run, requiredThreadId } = input;
  const { request, runtime } = run;
  if (!requiredThreadId || run.status !== "failed" || request.channel !== "discord" ||
      run.harnessId !== "codex-app-server" || runtime?.provider !== "openai" || runtime.runtime !== "codex" ||
      runtime.lane !== run.harnessId || isNeonDiscordQuotaContinuation(run) ||
      readNeonCodexUsageLimitFailure(run.events)?.interruptedThreadId !== requiredThreadId ||
      (input.policy.agentId !== request.agentId && !input.policy.agentMentionRoutes?.some((route) => route.agentId === request.agentId))) {
    return undefined;
  }
  // The owner clicked a component directed at this bot. All sender, channel,
  // guild and current session checks still apply to the synthetic message.
  const policy: INeonDiscordIngressPolicy = { ...input.policy, agentId: request.agentId, mentionPolicy: "never" };
  const message: INeonDiscordMessageEnvelope = {
    accountId: request.accountId,
    channelId: request.channelId,
    ...(request.guildId ? { guildId: request.guildId } : {}),
    ...(request.threadId ? { threadId: request.threadId } : {}),
    messageId: quotaMessagePrefix + run.runId,
    author: { id: request.userId, username: request.userDisplayName ?? "operator", bot: false },
    content: "Setze den durch das Kontingent unterbrochenen Auftrag in diesem Thread fort. Prüfe zuerst den bisherigen Stand. Wiederhole keine bereits ausgeführten oder unklaren Aktionen. Bei fehlendem Kontext oder unklarem Ergebnis frage nach. Diese Fortsetzung erteilt keine neue Freigabe. Kaufe keine Credits und wechsle keinen Anbieter.",
    createdAt: new Date().toISOString()
  };
  const decision = createNeonDiscordIngressDecision(message, policy);
  if (decision.state !== "accepted" || decision.message.agentId !== request.agentId ||
      deriveCodexSessionKey(createSessionBindingFromGatewayMessage(decision.message)) !== run.harnessSessionKey) {
    return undefined;
  }
  const resolved = input.resolveHarness(decision.message);
  const current = resolved.runtime;
  if (resolved.id !== run.harnessId || !current || current.provider !== runtime.provider ||
      current.runtime !== runtime.runtime || current.lane !== runtime.lane ||
      current.model !== runtime.model || current.effort !== runtime.effort) {
    return undefined;
  }
  const harness: ICodexHarness = {
    ...resolved,
    run: async (turn) => {
      if (deriveCodexSessionKey(turn.binding) !== run.harnessSessionKey) throw new Error("Quota session changed");
      return await resolved.run({ ...turn, requiredThreadId });
    }
  };
  return { message, policy, harness };
}

export function isNeonDiscordRecoveryActionType(actionType: string): boolean {
  return actionType.startsWith(RECOVERY_ACTION_PREFIX);
}

export function resolveNeonDiscordRecoverySessionPath(projectRoot: string, recoveryId: string): string {
  return join(
    projectRoot,
    "state",
    "gateway",
    "discord-recoveries",
    `${requireRecoveryId(recoveryId)}.json`
  );
}

export async function readNeonDiscordRecoverySession(
  projectRoot: string,
  recoveryId: string
): Promise<INeonDiscordRecoverySession | undefined> {
  try {
    return parseRecoverySession(
      JSON.parse(await readFile(resolveNeonDiscordRecoverySessionPath(projectRoot, recoveryId), "utf8"))
    );
  } catch {
    return undefined;
  }
}

export function createNeonDiscordRecoveryRuntime(
  options: ICreateNeonDiscordRecoveryRuntimeOptions
): INeonDiscordRecoveryRuntime {
  const now = options.now ?? (() => new Date());
  const ttlMs = normalizeTtl(options.ttlMs);
  // Authority to resume lives only in this tap. A persisted card or a process
  // restart must never recreate a timer or silently adopt a different thread.
  const offers = new Map<string, IQuotaOffer>();
  const actions = createNeonSessionActorQueue();
  const background = new Set<Promise<void>>();
  let stopping = false;

  const forget = (id: string): void => {
    clearTimeout(offers.get(id)?.timer);
    offers.delete(id);
  };

  const track = (id: string, operation: () => Promise<void>): void => {
    const task = actions.run(id, operation).catch(() => {
      forget(id);
      options.onScheduleError?.();
    });
    background.add(task);
    void task.then(() => background.delete(task));
  };

  const close = async (session: INeonDiscordRecoverySession): Promise<void> => {
    forget(session.recoveryId);
    await writeRecoverySession(options.projectRoot, {
      ...session, status: "closed", selectedAction: "close", updatedAt: now().toISOString()
    });
  };

  const execute = async (
    session: INeonDiscordRecoverySession,
    action: "retry" | "continue",
    run: INeonGatewayShadowRun,
    offer?: IQuotaOffer
  ): Promise<INeonDiscordComponentActionOutcome> => {
    await writeRecoverySession(options.projectRoot, {
      ...session,
      status: "running",
      selectedAction: action,
      updatedAt: now().toISOString()
    });
    try {
      if (offer) {
        if (stopping || offers.get(session.recoveryId) !== offer || now().getTime() < Date.parse(offer.retryAt)) {
          await close(session);
          return { message: "Fortsetzung abgebrochen." };
        }
        forget(session.recoveryId);
      }
      const executed = await options.execute({ action, run, ...(offer ? { requiredThreadId: offer.threadId } : {}) });
      const { reply } = executed;
      const recovered = executed.status === "completed" && (reply
        ? (reply.state === "delivered" || reply.state === "review-pending") && reply.outboundSent && Boolean(reply.messageId)
        : !offer);
      await writeRecoverySession(options.projectRoot, {
        ...session,
        status: recovered ? "recovered" : "failed-again",
        selectedAction: action,
        recoveryRunId: executed.runId,
        recoveryRunStatus: executed.status,
        updatedAt: now().toISOString()
      });
      return {
        message: recovered && reply?.state === "review-pending"
          ? "Recovery abgeschlossen. Die Prüfkarte wurde zugestellt, die Freigabe steht noch aus."
          : recovered
            ? `Recovery abgeschlossen. Neuer Lauf: ${redactText(executed.runId).slice(0, 80)}.`
            : "Recovery ausgeführt, der neue Lauf ist jedoch nicht erfolgreich abgeschlossen."
      };
    } catch {
      await writeRecoverySession(options.projectRoot, {
        ...session,
        status: "failed-again",
        selectedAction: action,
        updatedAt: now().toISOString()
      });
      throw new Error("Discord recovery execution failed");
    }
  };

  const currentQuotaRun = async (session: INeonDiscordRecoverySession, offer: IQuotaOffer) => {
    const runs = await readNeonGatewayRuns(options.projectRoot);
    const run = [...runs].reverse().find((entry) => entry.harnessSessionKey === session.sessionKey);
    if (!run || run.status !== "failed" || run.runId !== session.runId || createRecoveryId(run) !== session.recoveryId ||
        run.request.userId !== session.ownerUserId || run.request.channel !== "discord" ||
        run.request.accountId !== session.target.accountId || run.request.channelId !== session.target.channelId ||
        run.request.threadId !== session.target.threadId || run.request.guildId !== session.target.guildId ||
        session.retryAt !== offer.retryAt || readNeonCodexUsageLimitFailure(run.events)?.retryAt?.toISOString() !== offer.retryAt ||
        await quotaThread(options, run) !== offer.threadId || offers.get(session.recoveryId) !== offer || stopping) {
      return undefined;
    }
    return run;
  };

  const arm = (id: string, offer: IQuotaOffer): void => {
    const remaining = Date.parse(offer.retryAt) - now().getTime();
    offer.timer = setTimeout(() => track(id, async () => {
      if (offers.get(id) !== offer) return;
      if (now().getTime() < Date.parse(offer.retryAt)) {
        arm(id, offer);
        return;
      }
      const session = await readNeonDiscordRecoverySession(options.projectRoot, id);
      if (session?.status !== "scheduled" || session.recoveryId !== id) {
        forget(id);
        return;
      }
      const run = Date.parse(session.expiresAt) > now().getTime() ? await currentQuotaRun(session, offer) : undefined;
      if (!run) {
        await close(session);
        return;
      }
      await execute(session, "continue", run, offer);
    }), Math.max(0, Math.min(MAX_RECOVERY_TTL_MS, remaining)));
    offer.timer.unref();
  };

  const handleAction = async (
    context: INeonDiscordComponentActionContext
  ): Promise<INeonDiscordComponentActionOutcome> => {
    const id = requireRecoveryId(context.resourceRef ?? "");
    const action = parseRecoveryActionType(context.actionType);
    const armed = offers.get(id)?.armed;
    if (action === "close" && armed) {
      // Revoke synchronously, including while the timer awaits preflight or
      // its running-state write. Only persistence waits for the same queue.
      if (!matchesRecoveryScope(armed, context) || context.interaction.customId !== armed.closeCustomId ||
          Date.parse(armed.expiresAt) <= now().getTime()) {
        throw new Error("Discord recovery session scope changed");
      }
      forget(id);
    }
    return await actions.run(id, async () => {
      const session = await readNeonDiscordRecoverySession(options.projectRoot, id);
      if (!session || !matchesRecoveryScope(session, context)) {
        throw new Error("Discord recovery session scope changed");
      }
      // The timer may have observed the revocation and already persisted it.
      if (action === "close" && armed && session.status === "closed") {
        return { message: "Fortsetzung abgebrochen." };
      }
      if ((session.status !== "pending" && !(session.status === "scheduled" && action === "close")) ||
          Date.parse(session.expiresAt) <= now().getTime() || !session.allowedActions.includes(action)) {
        throw new Error("Discord recovery action is no longer available");
      }
      if (action === "close") {
        await close(session);
        return { message: session.retryAt ? "Fortsetzung abgebrochen." : "Recovery geschlossen. Es wurde kein neuer Lauf gestartet." };
      }
      if (action === "schedule") {
        const offer = offers.get(id);
        if (!offer || !await currentQuotaRun(session, offer) || Date.parse(offer.retryAt) <= now().getTime()) {
          await close(session);
          return { message: "Diese Fortsetzung ist nicht mehr aktuell. Es wurde kein Lauf gestartet." };
        }
        await writeRecoverySession(options.projectRoot, {
          ...session, selectedAction: "schedule", status: "scheduled", updatedAt: now().toISOString()
        });
        if (offers.get(id) !== offer || stopping) {
          await close(session);
          return { message: "Fortsetzung abgebrochen." };
        }
        offer.armed = session;
        clearTimeout(offer.timer);
        arm(id, offer);
        return { message: `Einmalige Fortsetzung um ${formatBerlinStamp(new Date(offer.retryAt)).time} Uhr (Europe/Berlin) vorgemerkt. Abbrechen, eine neue Nachricht oder ein Neustart hebt sie auf.` };
      }
      const run = (await readNeonGatewayRuns(options.projectRoot)).find((candidate) => candidate.runId === session.runId);
      if (!run || run.status !== "failed" || readNeonCodexUsageLimitFailure(run.events)) {
        throw new Error("Failed run for Discord recovery is unavailable");
      }
      return await execute(session, action, run);
    });
  };

  const invalidate = (id: string): void => {
    forget(id);
    track(id, async () => {
      const session = await readNeonDiscordRecoverySession(options.projectRoot, id);
      if (session?.status === "pending" || session?.status === "scheduled") await close(session);
    });
  };

  const preparing = new Set<Pick<IQuotaOffer, "sessionKey" | "ownerUserId">>();
  const postCard = async (
    run: INeonGatewayShadowRun,
    recoveryId: string,
    scope: Pick<IQuotaOffer, "sessionKey" | "ownerUserId">
  ): Promise<TNeonDiscordRecoveryStartResult> => {
    if (run.status !== "failed") {
      return { state: "not-applicable", reason: "run-not-failed" };
    }
    if (run.request.channel !== "discord") {
      return { state: "not-applicable", reason: "not-discord" };
    }
    const existing = await readNeonDiscordRecoverySession(options.projectRoot, recoveryId);
    if (existing?.status === "pending" && existing.cardMessageId) {
      return { state: "recovery-pending", recoveryId, messageId: existing.cardMessageId };
    }
    if (existing?.status === "pending") {
      return { state: "transport-error", recoveryId };
    }
    if (existing && existing.status !== "preparing") {
      return { state: "not-applicable", reason: "recovery-resolved" };
    }
    if (existing && Date.parse(existing.expiresAt) <= now().getTime()) {
      return { state: "transport-error", recoveryId };
    }
    const timestamp = now().toISOString();
    const usageLimit = readNeonCodexUsageLimitFailure(run.events);
    const delay = (usageLimit?.retryAt?.getTime() ?? 0) - Date.parse(timestamp);
    let threadId: string | undefined;
    if (delay > 0 && delay < MAX_RECOVERY_TTL_MS && preparing.has(scope) && !stopping) {
      try {
        threadId = await quotaThread(options, run);
      } catch {
        // A missing binding must not suppress the limit notice itself.
        options.onScheduleError?.();
      }
    }
    const retryAt = threadId && preparing.has(scope) && !stopping ? usageLimit?.retryAt?.toISOString() : undefined;
    let session = existing?.status === "preparing" && hasRegisteredRecoveryActions(existing)
      ? existing
      : await prepareRecoverySession(options, run, recoveryId, timestamp, ttlMs, handleAction, usageLimit, retryAt);
    if (threadId && retryAt && session.retryAt === retryAt && preparing.has(scope) && !stopping) {
      // This only expires an unclicked offer. Only the owner action can arm a turn.
      const timer = setTimeout(() => forget(recoveryId), Math.max(0, Date.parse(retryAt) - now().getTime()));
      timer.unref();
      offers.set(recoveryId, { threadId, retryAt, timer, ownerUserId: session.ownerUserId, sessionKey: session.sessionKey });
    }
    const target = session.target;
    const rows = createRecoveryRows(session);
    const body = usageLimit
      ? formatNeonCodexUsageLimitNotice(delay > 0 ? usageLimit.retryAt : undefined) +
        (session.retryAt ? " Nur nach Klick. Eine neue Nachricht oder ein Neustart hebt die Fortsetzung auf." :
         delay <= 0 ? " Kein bestätigter zukünftiger Termin." :
         delay >= MAX_RECOVERY_TTL_MS ? " Ab 24 Stunden Wartezeit ist keine Fortsetzung planbar." : "")
      : "⚠️ Lauf fehlgeschlagen. Wähle eine sichere Recovery-Aktion für diese Session.";
    // Severity-colored card with a client-side live countdown, rebuilt after
    // OpenClaw's approval cards (extensions/discord/src/approval-handler.runtime.ts).
    // The quota notice already states the provider's reset time.
    const embed: INeonDiscordEmbed | undefined = usageLimit
      ? undefined
      : {
          description: `Läuft ab ${formatNeonDiscordExpiryCountdown(session.expiresAt)}`,
          color: neonDiscordSeverityColors.critical
        };
    const delivery = await executeNeonExactlyOnceDelivery({
      projectRoot: options.projectRoot,
      intentId: `run-recovery-card:${recoveryId}`,
      retryUncertain: !usageLimit && !isNeonDiscordQuotaContinuation(run),
      runId: run.runId,
      kind: "text",
      target,
      payloadHash: createNeonDeliveryPayloadHash([
        body,
        embed?.description ?? "",
        ...rows.flatMap((row) => "buttons" in row ? row.buttons.map((button) => button.customId ?? "") : [])
      ]),
      now,
      send: async (deliveryTarget) => {
        const posted = await options.transport.postComponents(
          deliveryTarget,
          body,
          rows,
          embed ? [embed] : undefined
        );
        return toOutboundResult(deliveryTarget, body, posted.messageId, now());
      }
    });
    if ((delivery.state !== "delivered" && delivery.state !== "already-delivered") || !delivery.messageId) {
      forget(recoveryId);
      return { state: "transport-error", recoveryId };
    }
    session = {
      ...session,
      status: "pending",
      cardMessageId: delivery.messageId,
      updatedAt: now().toISOString()
    };
    await writeRecoverySession(options.projectRoot, session);
    return { state: "recovery-pending", recoveryId, messageId: delivery.messageId };
  };

  return {
    noteInput(sessionKey, userId) {
      for (const scope of preparing) {
        if (scope.sessionKey === sessionKey && scope.ownerUserId === userId) preparing.delete(scope);
      }
      for (const [id, offer] of offers) {
        if (offer.sessionKey === sessionKey && offer.ownerUserId === userId) invalidate(id);
      }
    },
    async shutdown() {
      stopping = true;
      for (const id of offers.keys()) invalidate(id);
      await Promise.all(background);
    },
    start: async (run) => {
      const recoveryId = createRecoveryId(run);
      const scope = { sessionKey: run.harnessSessionKey, ownerUserId: run.request.userId };
      preparing.add(scope);
      try {
        return await actions.run(recoveryId, () => postCard(run, recoveryId, scope));
      } finally {
        preparing.delete(scope);
      }
    },
    handleAction
  };
}

async function prepareRecoverySession(
  options: ICreateNeonDiscordRecoveryRuntimeOptions,
  run: INeonGatewayShadowRun,
  recoveryId: string,
  timestamp: string,
  ttlMs: number,
  handler: (context: INeonDiscordComponentActionContext) => Promise<INeonDiscordComponentActionOutcome>,
  usageLimit: ICodexUsageLimitFailure | undefined,
  retryAt: string | undefined
): Promise<INeonDiscordRecoverySession> {
  const createdMs = Date.parse(timestamp);
  const expiresAt = new Date(retryAt
    ? Math.min(Date.parse(retryAt) + ttlMs, createdMs + MAX_RECOVERY_TTL_MS)
    : createdMs + ttlMs).toISOString();
  const resumedQuota = isNeonDiscordQuotaContinuation(run);
  const sourceId = resumedQuota ? undefined : run.request.messageId;
  const canContinue = !resumedQuota && !usageLimit &&
    run.harnessId === "codex-app-server" && await options.canContinue(run);
  const allowedActions: readonly TNeonDiscordRecoveryAction[] = [
    ...(sourceId && !usageLimit ? ["retry" as const] : []),
    ...(canContinue ? ["continue" as const] : []),
    ...(retryAt ? ["schedule" as const] : []),
    "close"
  ];
  const target: INeonDeliveryQueueTarget = {
    channel: "discord",
    accountId: run.request.accountId,
    ...(run.request.guildId ? { guildId: run.request.guildId } : {}),
    channelId: run.request.channelId,
    ...(run.request.threadId ? { threadId: run.request.threadId } : {}),
    ...(sourceId ? { replyToMessageId: sourceId } : {})
  };
  let session: INeonDiscordRecoverySession = {
    version: 1,
    recoveryId,
    runId: run.runId,
    ownerUserId: run.request.userId,
    sessionKey: run.harnessSessionKey,
    target,
    allowedActions,
    status: "preparing",
    ...(retryAt ? { retryAt } : {}),
    expiresAt,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  await writeRecoverySession(options.projectRoot, session);
  const actionIds = new Map<TNeonDiscordRecoveryAction, string>();
  for (const action of allowedActions) {
    const registered = options.registry.register({
      ownerUserId: session.ownerUserId,
      ...(target.guildId ? { guildId: target.guildId } : {}),
      channelId: target.threadId ?? target.channelId,
      sessionKey: session.sessionKey,
      actionType: `${RECOVERY_ACTION_PREFIX}${action}`,
      interactionKind: "button",
      ...(retryAt ? {} : { consumptionKey: `run-recovery:${recoveryId}` }),
      resourceRef: recoveryId,
      expiresAt,
      handler
    });
    actionIds.set(action, registered.customId);
  }
  const retryCustomId = actionIds.get("retry");
  const continueCustomId = actionIds.get("continue");
  const scheduleCustomId = actionIds.get("schedule");
  const closeCustomId = actionIds.get("close");
  session = {
    ...session,
    ...(retryCustomId ? { retryCustomId } : {}),
    ...(continueCustomId ? { continueCustomId } : {}),
    ...(scheduleCustomId ? { scheduleCustomId } : {}),
    ...(closeCustomId ? { closeCustomId } : {}),
    updatedAt: timestamp
  };
  await writeRecoverySession(options.projectRoot, session);
  return session;
}

function hasRegisteredRecoveryActions(session: INeonDiscordRecoverySession): boolean {
  return session.allowedActions.every((action) =>
    action === "retry"
      ? Boolean(session.retryCustomId)
      : action === "continue"
        ? Boolean(session.continueCustomId)
        : action === "schedule" ? Boolean(session.scheduleCustomId && session.retryAt) : Boolean(session.closeCustomId)
  );
}

function createRecoveryRows(session: INeonDiscordRecoverySession): readonly TNeonDiscordActionRow[] {
  const buttons = [
    ...(session.retryCustomId
      ? [{ label: "Erneut versuchen", style: "primary" as const, customId: session.retryCustomId }]
      : []),
    ...(session.continueCustomId
      ? [{ label: "Fortsetzen", style: "secondary" as const, customId: session.continueCustomId }]
      : []),
    ...(session.scheduleCustomId && session.retryAt
      ? [{ label: `Um ${formatBerlinStamp(new Date(session.retryAt)).time} fortsetzen`, style: "primary" as const, customId: session.scheduleCustomId }]
      : []),
    ...(session.closeCustomId
      ? [{ label: session.scheduleCustomId ? "Abbrechen" : "Schließen", style: "danger" as const, customId: session.closeCustomId }]
      : [])
  ];
  if (buttons.length === 0) {
    throw new Error("Discord recovery session has no registered actions");
  }
  return [{ buttons }];
}

function parseRecoveryActionType(actionType: string): TNeonDiscordRecoveryAction {
  const action = parseOptionalRecoveryAction(actionType.slice(RECOVERY_ACTION_PREFIX.length));
  if (action) {
    return action;
  }
  throw new Error("Unknown Discord recovery action");
}

async function writeRecoverySession(projectRoot: string, session: INeonDiscordRecoverySession): Promise<void> {
  const path = resolveNeonDiscordRecoverySessionPath(projectRoot, session.recoveryId);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tempPath = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(session, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(tempPath, path);
}

function parseRecoverySession(value: unknown): INeonDiscordRecoverySession | undefined {
  if (!isRecord(value) || value["version"] !== 1) {
    return undefined;
  }
  const recoveryId = readString(value["recoveryId"], 32);
  const runId = readString(value["runId"], 200);
  const ownerUserId = readString(value["ownerUserId"], 100);
  const sessionKey = readString(value["sessionKey"], 200);
  const target = parseTarget(value["target"]);
  const allowedActions = parseAllowedActions(value["allowedActions"]);
  const status = parseRecoveryStatus(value["status"]);
  const expiresAt = readTimestamp(value["expiresAt"]);
  const createdAt = readTimestamp(value["createdAt"]);
  const updatedAt = readTimestamp(value["updatedAt"]);
  if (!recoveryId || !runId || !ownerUserId || !sessionKey || !target || !allowedActions || !status || !expiresAt || !createdAt || !updatedAt) {
    return undefined;
  }
  const retryCustomId = readString(value["retryCustomId"], 100);
  const continueCustomId = readString(value["continueCustomId"], 100);
  const scheduleCustomId = readString(value["scheduleCustomId"], 100);
  const retryAt = readTimestamp(value["retryAt"]);
  const closeCustomId = readString(value["closeCustomId"], 100);
  const cardMessageId = readString(value["cardMessageId"], 100);
  const selectedAction = parseOptionalRecoveryAction(value["selectedAction"]);
  const recoveryRunId = readString(value["recoveryRunId"], 200);
  const recoveryRunStatus = parseOptionalRunStatus(value["recoveryRunStatus"]);
  return {
    version: 1,
    recoveryId,
    runId,
    ownerUserId,
    sessionKey,
    target,
    allowedActions,
    status,
    expiresAt,
    createdAt,
    updatedAt,
    ...(retryCustomId ? { retryCustomId } : {}),
    ...(continueCustomId ? { continueCustomId } : {}),
    ...(scheduleCustomId ? { scheduleCustomId } : {}),
    ...(retryAt ? { retryAt } : {}),
    ...(closeCustomId ? { closeCustomId } : {}),
    ...(cardMessageId ? { cardMessageId } : {}),
    ...(selectedAction ? { selectedAction } : {}),
    ...(recoveryRunId ? { recoveryRunId } : {}),
    ...(recoveryRunStatus ? { recoveryRunStatus } : {})
  };
}

function parseTarget(value: unknown): INeonDeliveryQueueTarget | undefined {
  if (!isRecord(value) || value["channel"] !== "discord") {
    return undefined;
  }
  const accountId = readString(value["accountId"], 100);
  const channelId = readString(value["channelId"], 100);
  if (!accountId || !channelId) {
    return undefined;
  }
  const guildId = readString(value["guildId"], 100);
  const threadId = readString(value["threadId"], 100);
  const replyToMessageId = readString(value["replyToMessageId"], 100);
  return {
    channel: "discord",
    accountId,
    channelId,
    ...(guildId ? { guildId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {})
  };
}

function parseAllowedActions(value: unknown): readonly TNeonDiscordRecoveryAction[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 3) {
    return undefined;
  }
  const actions = value.filter((entry): entry is TNeonDiscordRecoveryAction => parseOptionalRecoveryAction(entry) !== undefined);
  return actions.length === value.length && new Set(actions).size === actions.length ? actions : undefined;
}

function parseRecoveryStatus(value: unknown): TNeonDiscordRecoveryStatus | undefined {
  return value === "preparing" || value === "pending" || value === "scheduled" || value === "running" || value === "recovered" || value === "failed-again" || value === "closed"
    ? value
    : undefined;
}

function parseOptionalRecoveryAction(value: unknown): TNeonDiscordRecoveryAction | undefined {
  return value === "retry" || value === "continue" || value === "schedule" || value === "close" ? value : undefined;
}

function parseOptionalRunStatus(value: unknown): TNeonGatewayRunStatus | undefined {
  return value === "running" || value === "completed" || value === "failed" || value === "cancelled" ? value : undefined;
}

function createRecoveryId(run: INeonGatewayShadowRun): string {
  return createHash("sha256")
    .update(`${run.runId}\0${run.harnessSessionKey}\0${run.request.userId}`)
    .digest("hex")
    .slice(0, 32);
}

function requireRecoveryId(value: string): string {
  const normalized = value.trim();
  if (!/^[a-f0-9]{32}$/u.test(normalized)) {
    throw new Error("Discord recovery id is invalid");
  }
  return normalized;
}

function toOutboundResult(
  target: INeonDeliveryQueueTarget,
  body: string,
  messageId: string,
  sentAt: Date
): INeonOutboundSendResult {
  return {
    outboundSent: true,
    target,
    bodyPreview: redactText(body).slice(0, 280),
    cutoverStage: "canary",
    messageId,
    sentAt: sentAt.toISOString()
  };
}

function normalizeTtl(value: number | undefined): number {
  const ttl = value ?? DEFAULT_RECOVERY_TTL_MS;
  if (!Number.isSafeInteger(ttl) || ttl < 60_000 || ttl > MAX_RECOVERY_TTL_MS) {
    throw new Error("Discord recovery ttlMs must be between 1 minute and 24 hours");
  }
  return ttl;
}

function readString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= maxLength ? normalized : undefined;
}

function readTimestamp(value: unknown): string | undefined {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(Date.parse(value)).toISOString()
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
