// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { resolveNeonAgentAttachment, type INeonAgentProfile } from "../agents/registry.js";
import type { TNeonOutboundStage } from "../core/cutover.js";
import type { INeonDeliveryQueueTarget } from "../gateway/deliveryQueue.js";
import {
  createNeonDeliveryIntentId,
  createNeonDeliveryPayloadHash,
  executeNeonExactlyOnceDelivery,
  readNeonDeliveryReceipt
} from "../gateway/deliveryReceiptStore.js";
import type { INeonOutboundSendResult } from "../gateway/outboundSender.js";
import { readNeonGatewayRuns, writeNeonGatewayRunLatest } from "../gateway/runStore.js";
import type { INeonSessionActorQueue } from "../gateway/sessionActorQueue.js";
import {
  createSessionBindingFromGatewayMessage,
  markNeonGatewayRunDelivered,
  runNeonGatewayShadow
} from "../gateway/shadowGateway.js";
import { chunkNeonSlackReply, formatNeonSlackMrkdwn } from "../gateway/slackReplyFormat.js";
import type { TNeonSlackReplyPlacement } from "../gateway/slackTapConfig.js";
import type { INeonGatewayInboundMessage, INeonGatewayShadowRun } from "../gateway/types.js";
import { redactText } from "../harness/redaction.js";
import { truncateUtf16Safe } from "../text/utf16Safe.js";
import { deriveCodexSessionKey } from "../harness/sessionKey.js";
import type { ICodexHarness, IMemoryAttachment, THarnessRunMode } from "../harness/types.js";

/** One admitted Slack message, already normalized by `slackInbound.ts`. */
export interface INeonSlackDispatchInput {
  readonly teamId: string;
  readonly channelId: string;
  readonly messageTs: string;
  readonly threadTs?: string;
  readonly userId: string;
  readonly userDisplayName?: string;
  readonly content: string;
  readonly createdAt?: string;
}

export interface INeonSlackReplyTransport {
  postMessage(message: {
    readonly channelId: string;
    readonly text: string;
    readonly threadTs?: string;
  }): Promise<{ readonly messageId: string }>;
}

export type TNeonSlackDispatchState = "sent" | "suppressed" | "duplicate" | "in-flight" | "failed";

export interface INeonSlackDispatchResult {
  readonly state: TNeonSlackDispatchState;
  readonly reason: string;
  readonly runId?: string;
}

export interface INeonSlackDispatchDependencies {
  readonly projectRoot: string;
  readonly accountId: string;
  readonly agentId: string;
  readonly mode: THarnessRunMode;
  /**
   * The silence contract at the seam: the stage a reply to this channel may go
   * out under, or `undefined` while sending is not armed. Asked per delivery, so
   * disarming takes effect on the next reply.
   */
  readonly resolveOutboundStage: (channelId: string) => Promise<TNeonOutboundStage | undefined>;
  readonly replyPlacement: TNeonSlackReplyPlacement;
  readonly harness: ICodexHarness;
  readonly sessionQueue: INeonSessionActorQueue;
  readonly resolveMemory: (message: INeonGatewayInboundMessage) => Promise<IMemoryAttachment>;
  /** Agent profiles to resolve against. Omitted -> the built-in registry. */
  readonly agentProfiles?: readonly INeonAgentProfile[];
}

const slackRunFailedReply = "I could not finish this run. Please send the message again.";

/**
 * Runs one admitted Slack message through the normal Gateway harness, session
 * queue, memory resolver and persisted run store, then answers once.
 *
 * Only terminal runs are stored. Slack redelivers events and sends a mention
 * twice (as `app_mention` and as `message`); the session queue serializes both
 * copies, and the run store is the dedupe after that: a message that already
 * has a run is never run again, and the delivery receipt keeps the answer to
 * one post.
 */
export async function dispatchNeonSlackMessage(
  input: INeonSlackDispatchInput,
  transport: INeonSlackReplyTransport,
  dependencies: INeonSlackDispatchDependencies
): Promise<INeonSlackDispatchResult> {
  const message = createNeonSlackGatewayMessage(input, dependencies);
  const sessionKey = deriveCodexSessionKey(createSessionBindingFromGatewayMessage(message));

  return await dependencies.sessionQueue.run(sessionKey, async () => {
    const existing = await findSlackRun(dependencies, input);
    if (existing) {
      return await resolveExistingRun(existing, input, transport, dependencies);
    }

    const memory = await dependencies.resolveMemory(message);
    let started: INeonGatewayShadowRun | undefined;
    let run: INeonGatewayShadowRun;
    try {
      const result = await runNeonGatewayShadow(
        { message, memory },
        {
          harness: dependencies.harness,
          ...(dependencies.agentProfiles
            ? {
                resolveAgent: (candidateId: string) =>
                  resolveNeonAgentAttachment(candidateId, dependencies.agentProfiles)
              }
            : {}),
          // Kept in memory, not persisted: the store holds terminal runs only.
          onRunStarted: (startedRun) => {
            started = startedRun;
          }
        }
      );
      run = result.run;
    } catch (error) {
      if (!started) {
        return { state: "failed", reason: `harness-threw: ${redactText(describeError(error))}` };
      }
      run = {
        ...started,
        status: "failed",
        events: [{ kind: "failed", message: "Slack harness failed" }],
        completedAt: new Date().toISOString()
      };
    }

    await writeNeonGatewayRunLatest(dependencies.projectRoot, run);
    return await deliverRun(run, input, transport, dependencies);
  });
}

export function createNeonSlackGatewayMessage(
  input: INeonSlackDispatchInput,
  dependencies: Pick<
    INeonSlackDispatchDependencies,
    "projectRoot" | "accountId" | "agentId" | "mode" | "replyPlacement"
  >
): INeonGatewayInboundMessage {
  const threadId = resolveSlackThreadTs(input, dependencies.replyPlacement);
  return {
    channel: "slack",
    accountId: dependencies.accountId,
    guildId: input.teamId,
    channelId: input.channelId,
    messageId: input.messageTs,
    userId: input.userId,
    agentId: dependencies.agentId,
    workspaceRoot: dependencies.projectRoot,
    mode: dependencies.mode,
    content: input.content,
    ...(threadId ? { threadId } : {}),
    ...(input.userDisplayName ? { userDisplayName: input.userDisplayName } : {}),
    ...(input.createdAt ? { createdAt: input.createdAt } : {})
  };
}

/**
 * The thread a message belongs to, which is both its session and where the
 * answer goes. In `thread` placement a top-level message opens its own thread;
 * in `channel` placement only messages already inside a thread have one.
 */
export function resolveSlackThreadTs(
  input: Pick<INeonSlackDispatchInput, "messageTs" | "threadTs">,
  placement: TNeonSlackReplyPlacement
): string | undefined {
  return placement === "thread" ? input.threadTs ?? input.messageTs : input.threadTs;
}

async function findSlackRun(
  dependencies: Pick<INeonSlackDispatchDependencies, "projectRoot" | "accountId" | "agentId">,
  input: Pick<INeonSlackDispatchInput, "channelId" | "messageTs">
): Promise<INeonGatewayShadowRun | undefined> {
  const runs = await readNeonGatewayRuns(dependencies.projectRoot, { maxRuns: 2_000 });
  return [...runs].reverse().find((run) => {
    return (
      run.request.channel === "slack" &&
      run.request.accountId === dependencies.accountId &&
      // Two agents may share an account id; each answers the message itself.
      run.request.agentId === dependencies.agentId &&
      run.request.channelId === input.channelId &&
      run.request.messageId === input.messageTs
    );
  });
}

async function resolveExistingRun(
  run: INeonGatewayShadowRun,
  input: INeonSlackDispatchInput,
  transport: INeonSlackReplyTransport,
  dependencies: INeonSlackDispatchDependencies
): Promise<INeonSlackDispatchResult> {
  if (run.delivery.state === "delivered") {
    return { state: "duplicate", reason: "gateway-run-already-delivered", runId: run.runId };
  }
  if (run.status === "running") {
    return { state: "in-flight", reason: "gateway-run-in-flight", runId: run.runId };
  }
  return await deliverRun(run, input, transport, dependencies);
}

async function deliverRun(
  run: INeonGatewayShadowRun,
  input: INeonSlackDispatchInput,
  transport: INeonSlackReplyTransport,
  dependencies: INeonSlackDispatchDependencies
): Promise<INeonSlackDispatchResult> {
  const outboundStage = await dependencies.resolveOutboundStage(input.channelId);
  if (!outboundStage) {
    return { state: "suppressed", reason: "slack-reply-not-armed", runId: run.runId };
  }

  const threadTs = resolveSlackThreadTs(input, dependencies.replyPlacement);
  const chunks = chunkNeonSlackReply(formatNeonSlackMrkdwn(resolveRunReplyText(run)));
  const target: INeonDeliveryQueueTarget = {
    channel: "slack",
    accountId: dependencies.accountId,
    channelId: input.channelId,
    guildId: input.teamId,
    ...(threadTs ? { threadId: threadTs } : {})
  };
  const intentId = createNeonDeliveryIntentId(run.runId, target, "text");
  const receipt = await readNeonDeliveryReceipt(dependencies.projectRoot, intentId);

  // An uncertain post may already be in the channel; never send it a second time.
  if (receipt?.state === "uncertain") {
    return { state: "failed", reason: "delivery-uncertain", runId: run.runId };
  }
  if (receipt?.state === "attempting") {
    return { state: "in-flight", reason: "delivery-in-flight", runId: run.runId };
  }

  const delivery = await executeNeonExactlyOnceDelivery({
    projectRoot: dependencies.projectRoot,
    intentId,
    runId: run.runId,
    kind: "text",
    target,
    payloadHash: createNeonDeliveryPayloadHash(chunks),
    send: async (sendTarget): Promise<INeonOutboundSendResult> => {
      let firstMessageId: string | undefined;
      for (const chunk of chunks) {
        const sent = await transport.postMessage({
          channelId: input.channelId,
          text: chunk,
          ...(threadTs ? { threadTs } : {})
        });
        firstMessageId ??= sent.messageId;
      }
      if (firstMessageId === undefined) {
        throw new Error("Slack reply produced no message");
      }
      return {
        outboundSent: true,
        target: sendTarget,
        bodyPreview: truncateUtf16Safe(redactText(chunks.join(" ")).replace(/\s+/gu, " ").trim(), 280),
        cutoverStage: outboundStage,
        messageId: firstMessageId,
        sentAt: new Date().toISOString()
      };
    }
  });

  if (delivery.state === "delivered" || delivery.state === "already-delivered") {
    if (delivery.messageId && run.delivery.state !== "delivered") {
      await writeNeonGatewayRunLatest(
        dependencies.projectRoot,
        markNeonGatewayRunDelivered(run, {
          messageId: delivery.messageId,
          reason: "slack-tap-reply",
          cutoverStage: delivery.cutoverStage ?? outboundStage
        })
      );
    }
    return {
      state: delivery.state === "delivered" ? "sent" : "duplicate",
      reason: delivery.state,
      runId: run.runId
    };
  }

  return {
    state: delivery.state === "in-flight" ? "in-flight" : "failed",
    reason: redactText(delivery.reason ?? delivery.state),
    runId: run.runId
  };
}

function resolveRunReplyText(run: INeonGatewayShadowRun): string {
  return run.status === "completed" && run.finalText.trim().length > 0
    ? run.finalText
    : slackRunFailedReply;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
