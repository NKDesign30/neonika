// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// The Slack tap: one Events API payload in, at most one reply out.
//
// `createNeonSlackTapEventHandler` is what happens per event, free of sockets
// and tokens so a test can drive it with a payload and a fake transport.
// `runNeonSlackTap` wires it to the Web API and Socket Mode; the `slack-tap`
// command in cli.ts only picks the harness and memory around it.

import { join } from "node:path";

import type { INeonAgentProfile } from "../agents/registry.js";
import type { TNeonOutboundStage } from "../core/cutover.js";
import {
  dispatchNeonSlackMessage,
  type INeonSlackDispatchDependencies,
  type INeonSlackDispatchResult,
  type INeonSlackReplyTransport
} from "../channels/slackChannelDispatch.js";
import { decideNeonSlackInbound, parseNeonSlackMessageEvent } from "../channels/slackInbound.js";
import { redactText } from "../harness/redaction.js";
import type { ICodexHarness } from "../harness/types.js";
import {
  buildNeonInboundReplayKey,
  claimNeonInboundReplay,
  createNeonDiscordInboundReplayFileStore,
  createNeonDiscordInboundReplayGuard,
  type INeonDiscordInboundReplayGuard
} from "./discordInboundReplayGuard.js";
import { resolveGatewayStatePaths } from "./runStore.js";
import { withNeonRunStallWatchdog, type INeonRunStallWatchdogOptions } from "./runStallWatchdog.js";
import { createNeonSessionActorQueue } from "./sessionActorQueue.js";
import { resolveNeonSlackOutboundStageFromState } from "./slackOutboundGate.js";
import { runNeonSlackSocketMode, type INeonSlackSocket } from "./slackSocketMode.js";
import type { INeonSlackTapConfig } from "./slackTapConfig.js";
import {
  createNeonSlackReplyTransport,
  fetchNeonSlackIdentity,
  openNeonSlackSocketUrl,
  type INeonSlackIdentity,
  type INeonSlackWebApiOptions
} from "./slackWebApi.js";

/** Slack retries an unacknowledged event for about an hour; a day covers any redelivery. */
const slackReplayTtlMs = 24 * 60 * 60 * 1_000;

export interface INeonSlackTapHandlerOptions {
  readonly config: INeonSlackTapConfig;
  readonly identity: INeonSlackIdentity;
  readonly transport: INeonSlackReplyTransport;
  /** The silence contract; see `resolveNeonSlackOutboundStageFromState`. */
  readonly resolveOutboundStage: (channelId: string) => Promise<TNeonOutboundStage | undefined>;
  readonly dependencies: Omit<
    INeonSlackDispatchDependencies,
    "accountId" | "agentId" | "mode" | "resolveOutboundStage" | "replyPlacement"
  >;
  /** Restart-safe claim per message, on top of the handler's own in-memory one. */
  readonly replayGuard?: INeonDiscordInboundReplayGuard;
  /** One line per event, without message text. */
  readonly log?: (line: string) => void;
}

export type TNeonSlackTapOutcome =
  | { readonly state: "ignored" }
  | { readonly state: "dropped"; readonly reason: string }
  | { readonly state: "dispatched"; readonly result: INeonSlackDispatchResult };

/**
 * Refuse to start against a workspace the operator did not name. The bot token
 * decides which workspace the tap is in; the allowlist must agree with it.
 */
export function assertNeonSlackTapWorkspace(
  config: Pick<INeonSlackTapConfig, "allowedTeamIds">,
  identity: Pick<INeonSlackIdentity, "teamId">
): void {
  if (!config.allowedTeamIds.includes(identity.teamId)) {
    throw new Error("Slack bot token belongs to a workspace that is not in NEON_SLACK_ALLOWED_TEAMS");
  }
}

/**
 * A restart-safe guard with its own state file per tap. The run store cannot
 * carry the dedupe alone: it is rewritten whole by every channel's runtime, so
 * a run record can be lost under concurrent writers.
 */
export function createNeonSlackInboundReplayGuard(
  projectRoot: string,
  config: Pick<INeonSlackTapConfig, "accountId" | "agentId">,
  logPersistenceError?: (error: unknown) => void
): INeonDiscordInboundReplayGuard {
  const fileName = `slack-inbound-replay-${toFileToken(config.accountId)}-${toFileToken(config.agentId)}.jsonl`;
  return createNeonDiscordInboundReplayGuard({
    ttlMs: slackReplayTtlMs,
    persistentStore: createNeonDiscordInboundReplayFileStore(
      join(resolveGatewayStatePaths(projectRoot).gatewayRoot, fileName)
    ),
    ...(logPersistenceError ? { logPersistenceError } : {})
  });
}

export function createNeonSlackTapEventHandler(
  options: INeonSlackTapHandlerOptions
): (payload: unknown) => Promise<TNeonSlackTapOutcome> {
  const { config, identity } = options;
  // Slack delivers a mention twice, as `app_mention` and as `message`. The second
  // copy is turned away synchronously, before the first one awaits anything.
  const inProcessGuard = createNeonDiscordInboundReplayGuard({ ttlMs: slackReplayTtlMs });

  return async (payload) => {
    const event = parseNeonSlackMessageEvent(payload);
    if (!event) {
      return { state: "ignored" };
    }

    const decision = decideNeonSlackInbound(event, {
      agentId: config.agentId,
      accountId: config.accountId,
      botUserId: identity.botUserId,
      mentionPolicy: config.mentionPolicy,
      allowedTeamIds: config.allowedTeamIds,
      allowedChannelIds: config.allowedChannelIds,
      allowedUserIds: config.allowedUserIds
    });
    if (decision.state === "dropped") {
      options.log?.(`slack-inbound dropped reason=${decision.reason} channel=${event.channelId} ts=${event.ts}`);
      return { state: "dropped", reason: decision.reason };
    }

    const replayKey = buildNeonInboundReplayKey({
      accountId: `${config.accountId}:${config.agentId}`,
      channelId: event.channelId,
      messageId: event.ts
    });
    const seenBefore =
      inProcessGuard.claim(replayKey) === "duplicate" ||
      (options.replayGuard !== undefined &&
        (await claimNeonInboundReplay(options.replayGuard, replayKey)) === "duplicate");
    if (seenBefore) {
      options.log?.(`slack-inbound dropped reason=duplicate-event channel=${event.channelId} ts=${event.ts}`);
      return { state: "dropped", reason: "duplicate-event" };
    }

    const result = await dispatchNeonSlackMessage(
      {
        teamId: event.teamId,
        channelId: event.channelId,
        messageTs: event.ts,
        userId: event.userId,
        content: decision.identity.content,
        ...(event.threadTs ? { threadTs: event.threadTs } : {}),
        ...resolveCreatedAt(event.ts)
      },
      options.transport,
      {
        ...options.dependencies,
        accountId: config.accountId,
        agentId: config.agentId,
        mode: config.tapRunMode,
        replyPlacement: config.replyPlacement,
        resolveOutboundStage: async (channelId) =>
          config.replyEnabled ? await options.resolveOutboundStage(channelId) : undefined
      }
    );
    options.log?.(
      `slack-inbound dispatched state=${result.state} reason=${result.reason} channel=${event.channelId} ts=${event.ts}`
    );
    return { state: "dispatched", result };
  };
}

export interface IRunNeonSlackTapOptions {
  readonly config: INeonSlackTapConfig;
  readonly projectRoot: string;
  /** Live env merged under the persisted arming on every reply. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly harness: ICodexHarness;
  readonly resolveMemory: INeonSlackDispatchDependencies["resolveMemory"];
  readonly agentProfiles?: readonly INeonAgentProfile[];
  readonly signal: AbortSignal;
  /** Receives every line already redacted. */
  readonly log: (line: string) => void;
  readonly webApi?: INeonSlackWebApiOptions;
  readonly createSocket?: (url: string) => INeonSlackSocket;
}

/**
 * The Slack tap's agent harness: the dry harness as it is, or Codex under the
 * stall watchdog, as the Discord taps run it. The CLI brings its own Codex
 * factory and interrupt; the wrapping happens here, so the tap cannot run
 * Codex unwatched.
 */
export function createNeonSlackTapHarness(options: {
  readonly harnessMode: INeonSlackTapConfig["harnessMode"];
  readonly createDryHarness: () => ICodexHarness;
  readonly createCodexHarness: () => ICodexHarness;
  readonly watchdog: INeonRunStallWatchdogOptions;
}): ICodexHarness {
  return options.harnessMode === "dry"
    ? options.createDryHarness()
    : withNeonRunStallWatchdog(options.createCodexHarness(), options.watchdog);
}

/**
 * The tap's process: check the bot token's workspace, then stay on Socket Mode
 * until `signal` aborts. Replies stay suppressed unless the tap's reply switch
 * is on and the persisted canary arming allows the channel.
 */
export async function runNeonSlackTap(options: IRunNeonSlackTapOptions): Promise<void> {
  const { config } = options;
  const log = (line: string): void => options.log(redactText(line));
  const identity = await fetchNeonSlackIdentity(config.botToken, options.webApi);
  assertNeonSlackTapWorkspace(config, identity);

  const handleEvent = createNeonSlackTapEventHandler({
    config,
    identity,
    transport: createNeonSlackReplyTransport(config.botToken, options.webApi),
    resolveOutboundStage: async (channelId) =>
      await resolveNeonSlackOutboundStageFromState(options.projectRoot, options.env, channelId),
    replayGuard: createNeonSlackInboundReplayGuard(options.projectRoot, config, (error) => {
      log(`slack-replay-guard persistence failed: ${error instanceof Error ? error.message : String(error)}`);
    }),
    dependencies: {
      projectRoot: options.projectRoot,
      harness: options.harness,
      sessionQueue: createNeonSessionActorQueue(),
      resolveMemory: options.resolveMemory,
      ...(options.agentProfiles ? { agentProfiles: options.agentProfiles } : {})
    },
    log
  });

  log(
    `slack-tap agent=${config.agentId} account=${config.accountId} team=${identity.teamId} ` +
      `harness=${config.harnessMode} mode=${config.tapRunMode} ` +
      `reply=${config.replyEnabled ? "on" : "off"} placement=${config.replyPlacement}`
  );
  await runNeonSlackSocketMode({
    openUrl: async () => await openNeonSlackSocketUrl(config.appToken, options.webApi),
    ...(options.createSocket ? { createSocket: options.createSocket } : {}),
    onEvent: async (payload) => {
      await handleEvent(payload);
    },
    onStatus: (status, detail) => log(`slack-socket ${status}${detail ? ` ${detail}` : ""}`),
    signal: options.signal
  });
}

/** A Slack `ts` is epoch seconds with a per-channel sequence after the dot. */
function resolveCreatedAt(ts: string): { readonly createdAt?: string } {
  const seconds = Number.parseInt(ts.split(".")[0] ?? "", 10);
  return Number.isFinite(seconds) ? { createdAt: new Date(seconds * 1_000).toISOString() } : {};
}

function toFileToken(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}
