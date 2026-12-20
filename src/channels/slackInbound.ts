// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

/**
 * Slack -> generic channel contract.
 *
 * Parses an Events API payload (as delivered over Socket Mode) into the one
 * message shape the tap cares about, and decides admission through the generic
 * gate chain in `channelInbound.ts` plus a mandatory sender allowlist.
 *
 * Pure: no network, no tokens. The payload is untrusted input from the socket,
 * so every field is checked before it is used.
 */

import {
  decideNeonChannelInbound,
  type INeonChannelInboundEnvelope,
  type TNeonChannelInboundDecision,
  type TNeonChannelMentionPolicy
} from "./channelInbound.js";

/** A user-authored Slack message, from either a `message` or an `app_mention` event. */
export interface INeonSlackMessageEvent {
  readonly teamId: string;
  readonly channelId: string;
  /** Message timestamp; Slack's per-channel message id. */
  readonly ts: string;
  /** Set when the message sits inside a thread. */
  readonly threadTs?: string;
  readonly userId: string;
  readonly isBot: boolean;
  readonly isAppMention: boolean;
  /** A one-to-one conversation with the bot; addressed to it by definition. */
  readonly isDirectMessage: boolean;
  readonly text: string;
}

export interface INeonSlackInboundPolicy {
  readonly agentId: string;
  readonly accountId: string;
  readonly botUserId: string;
  readonly mentionPolicy: TNeonChannelMentionPolicy;
  readonly allowedTeamIds: readonly string[];
  readonly allowedChannelIds: readonly string[];
  readonly allowedUserIds: readonly string[];
}

/**
 * Read a user-authored message out of an Events API payload. Edits, deletions,
 * joins and other subtyped events are not messages to answer and yield
 * `undefined`, as does anything malformed.
 */
export function parseNeonSlackMessageEvent(payload: unknown): INeonSlackMessageEvent | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  const event = payload["event"];
  if (!isRecord(event)) {
    return undefined;
  }
  const type = event["type"];
  if (type !== "message" && type !== "app_mention") {
    return undefined;
  }
  if (event["subtype"] !== undefined) {
    return undefined;
  }

  const teamId = readString(payload["team_id"]) ?? readString(event["team"]);
  const channelId = readString(event["channel"]);
  const ts = readString(event["ts"]);
  const text = typeof event["text"] === "string" ? event["text"] : undefined;
  const botId = readString(event["bot_id"]);
  const userId = readString(event["user"]) ?? botId;
  if (!teamId || !channelId || !ts || text === undefined || !userId) {
    return undefined;
  }

  const threadTs = readString(event["thread_ts"]);
  return {
    teamId,
    channelId,
    ts,
    userId,
    isBot: botId !== undefined,
    isAppMention: type === "app_mention",
    isDirectMessage: event["channel_type"] === "im",
    text,
    ...(threadTs && threadTs !== ts ? { threadTs } : {})
  };
}

/**
 * Turn Slack's wire text into plain prompt text: drop the bot's own mention,
 * unwrap links and undo the three entities Slack escapes.
 */
export function normalizeNeonSlackContent(text: string, botUserId: string): string {
  // Only the whitespace right after the mention goes: pasted code keeps its indentation.
  return text
    .replace(new RegExp(`${botMentionSource(botUserId)}[ \\t]*`, "g"), "")
    .replace(/<(https?:[^|>\s]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:[^|>\s]+)>/g, "$1")
    .replace(/<mailto:([^|>\s]+)(?:\|[^>]+)?>/g, "$1")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .trim();
}

/** Slack writes a mention as `<@U123>` or, in some clients, `<@U123|name>`. */
function botMentionSource(botUserId: string): string {
  return `<@${botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\|[^>]*)?>`;
}

export function adaptSlackEventToChannelInbound(
  event: INeonSlackMessageEvent,
  policy: Pick<INeonSlackInboundPolicy, "accountId" | "botUserId">
): INeonChannelInboundEnvelope {
  return {
    platform: "slack",
    accountId: policy.accountId,
    workspaceId: event.teamId,
    channelId: event.channelId,
    messageId: event.ts,
    userId: event.userId,
    isBot: event.isBot || event.userId === policy.botUserId,
    wasMentioned:
      event.isAppMention ||
      event.isDirectMessage ||
      new RegExp(botMentionSource(policy.botUserId)).test(event.text),
    content: normalizeNeonSlackContent(event.text, policy.botUserId),
    ...(event.threadTs ? { threadId: event.threadTs } : {})
  };
}

/**
 * Admission for one Slack message: the generic gate chain (bot author, team,
 * channel, mention, empty content), then the sender allowlist. Every list is
 * default-deny here: the generic chain reads an empty list as "no restriction",
 * which is the wrong default for a workspace full of people. Sender ids match
 * exactly; there is no wildcard.
 */
export function decideNeonSlackInbound(
  event: INeonSlackMessageEvent,
  policy: INeonSlackInboundPolicy
): TNeonChannelInboundDecision {
  const envelope = adaptSlackEventToChannelInbound(event, policy);
  const wasMentioned = envelope.wasMentioned === true;
  if (policy.allowedTeamIds.length === 0) {
    return { state: "dropped", reason: "workspace-not-allowed", wasMentioned };
  }
  if (policy.allowedChannelIds.length === 0) {
    return { state: "dropped", reason: "channel-not-allowed", wasMentioned };
  }

  const decision = decideNeonChannelInbound(envelope, {
    agentId: policy.agentId,
    mentionPolicy: policy.mentionPolicy,
    allowedWorkspaceIds: policy.allowedTeamIds,
    allowedChannelIds: policy.allowedChannelIds
  });
  if (decision.state === "dropped") {
    return decision;
  }

  return policy.allowedUserIds.includes(event.userId)
    ? decision
    : { state: "dropped", reason: "sender-not-allowed", wasMentioned: decision.wasMentioned };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
