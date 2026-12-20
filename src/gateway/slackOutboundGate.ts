// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// The silence contract for Slack replies.
//
// Sending needs an outbound-capable stage, the approval flag, the enabled flag
// and the channel on the canary list: the same four facts the Discord sender
// reads. The tap's own NEON_SLACK_TAP_REPLY switch comes on top, never instead.
//
// A tap is a long-running process, and an enabled flag it inherited at start
// would otherwise outlive `disarm-outbound`. The running tap therefore reads
// the persisted arming through `loadNeonCutoverEnv` on every reply, where the
// persisted flag wins and its absence means silence.

import { isNeonOutboundStage, resolveCutoverStageFromEnv, type TNeonOutboundStage } from "../core/cutover.js";
import { loadNeonCutoverEnv } from "../core/cutoverPromotion.js";
import {
  evaluateNeonCanaryLivePreconditions,
  isNeonCanaryChannelEligible,
  resolveNeonCanaryChannelAllowlist
} from "./outboundSender.js";

type TEnv = Readonly<Record<string, string | undefined>>;

/** The stage a reply to `channelId` may go out under for the given facts, or `undefined`. */
export function resolveNeonSlackOutboundStage(env: TEnv, channelId: string): TNeonOutboundStage | undefined {
  // The Discord token is the one precondition that does not apply here.
  const gate = evaluateNeonCanaryLivePreconditions(env);
  if (!gate.stageAllowsOutbound || !gate.canaryApproved || !gate.outboundEnabled) {
    return undefined;
  }
  if (!isNeonCanaryChannelEligible(channelId, resolveNeonCanaryChannelAllowlist(env))) {
    return undefined;
  }
  const stage = resolveCutoverStageFromEnv(env);
  return isNeonOutboundStage(stage) ? stage : undefined;
}

/**
 * The gate as a running tap asks it, once per reply. An unreadable arming file
 * means silence, whatever the process env still says.
 */
export async function resolveNeonSlackOutboundStageFromState(
  projectRoot: string,
  liveEnv: TEnv,
  channelId: string
): Promise<TNeonOutboundStage | undefined> {
  let env: TEnv;
  try {
    env = await loadNeonCutoverEnv(projectRoot, liveEnv);
  } catch {
    return undefined;
  }
  return resolveNeonSlackOutboundStage(env, channelId);
}
