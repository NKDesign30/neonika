// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// The Slack tap's configuration, decided from an env map.
//
// The process-wide read stays at the entry point; the decision is a pure
// function. Slack adds one mandatory list Discord does not have: the senders
// allowed to start a run. A workspace holds people who never asked for an agent
// with tools, so the list is default-deny. Tokens come from the environment
// only and are never written anywhere by this module.

import { defaultNeonAgentId } from "../agents/registry.js";
import type { TNeonChannelMentionPolicy } from "../channels/channelInbound.js";

/** Where a reply lands: in the thread of the triggering message, or in the channel like Discord. */
export type TNeonSlackReplyPlacement = "thread" | "channel";

export interface INeonSlackTapConfig {
  readonly botToken: string;
  readonly appToken: string;
  readonly agentId: string;
  readonly accountId: string;
  readonly allowedTeamIds: readonly string[];
  readonly allowedChannelIds: readonly string[];
  readonly allowedUserIds: readonly string[];
  readonly mentionPolicy: TNeonChannelMentionPolicy;
  readonly harnessMode: "dry" | "codex";
  readonly tapRunMode: "read-only" | "write";
  /** Off by default: the tap runs in shadow and posts nothing until this is armed. */
  readonly replyEnabled: boolean;
  readonly replyPlacement: TNeonSlackReplyPlacement;
}

type TEnv = Readonly<Record<string, string | undefined>>;

function readRequired(env: TEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required env: ${name}`);
  }
  return value;
}

function readToken(env: TEnv, name: string, prefix: string): string {
  const value = readRequired(env, name);
  // A swapped bot/app token fails late and cryptically inside Slack; say it here.
  if (!value.startsWith(prefix)) {
    throw new Error(`${name} must be a ${prefix} token`);
  }
  return value;
}

function readRequiredCsv(env: TEnv, name: string): readonly string[] {
  const entries = (env[name] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) {
    throw new Error(`Missing required env entries: ${name}`);
  }
  if (entries.includes("*")) {
    throw new Error(`${name} must list ids; a wildcard is not accepted`);
  }
  return entries;
}

function readChoice<TChoice extends string>(
  env: TEnv,
  name: string,
  choices: readonly TChoice[],
  fallback: TChoice
): TChoice {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) {
    return fallback;
  }
  const match = choices.find((choice) => choice === raw);
  if (match === undefined) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return match;
}

function isEnabled(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "ready";
}

/**
 * Resolve the tap's configuration, throwing on anything required but missing.
 * A tap that came up without its allowlists would look healthy while either
 * listening to nothing or, worse, to everyone.
 */
export function resolveNeonSlackTapConfig(env: TEnv): INeonSlackTapConfig {
  return {
    botToken: readToken(env, "NEON_SLACK_BOT_TOKEN", "xoxb-"),
    appToken: readToken(env, "NEON_SLACK_APP_TOKEN", "xapp-"),
    agentId: env["NEON_SLACK_AGENT_ID"]?.trim() || defaultNeonAgentId,
    accountId: env["NEON_SLACK_ACCOUNT_ID"]?.trim() || "default",
    allowedTeamIds: readRequiredCsv(env, "NEON_SLACK_ALLOWED_TEAMS"),
    allowedChannelIds: readRequiredCsv(env, "NEON_SLACK_ALLOWED_CHANNELS"),
    allowedUserIds: readRequiredCsv(env, "NEON_SLACK_ALLOWED_USERS"),
    mentionPolicy: readChoice(env, "NEON_SLACK_MENTION_POLICY", ["always", "workspace", "never"], "workspace"),
    harnessMode: readChoice(env, "NEON_SLACK_TAP_HARNESS", ["dry", "codex"], "dry"),
    tapRunMode: readChoice(env, "NEON_SLACK_TAP_RUN_MODE", ["read-only", "write"], "read-only"),
    replyEnabled: isEnabled(env["NEON_SLACK_TAP_REPLY"]),
    replyPlacement: readChoice(env, "NEON_SLACK_REPLY_PLACEMENT", ["thread", "channel"], "thread")
  };
}
