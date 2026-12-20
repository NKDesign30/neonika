// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildNeonCronShadowRun,
  buildNeonHeartbeatWakeRun,
  deliverNeonScheduledNotice,
  isNeonChatMessageVisibleAsContext,
  type INeonChannelRouteRef,
  type INeonGatewayShadowRun
} from "../src/index.js";

describe("Chat context of scheduled runs", () => {
  const cronRunId = buildNeonCronShadowRun({
    projectRoot: "/Users/operator/neonika",
    tickAt: "2027-03-29T05:31:00.000Z",
    emission: { jobId: "sp0123456789", windowKey: "2027-03-29T07:30+02:00", kind: "current" }
  }).runId;
  const heartbeatRunId = buildNeonHeartbeatWakeRun({
    projectRoot: "/Users/operator/neonika",
    tickAt: "2027-03-29T05:31:00.000Z",
    emission: {
      agentId: "chaty",
      intent: "scheduled",
      source: "interval",
      reason: "interval",
      priority: 0,
      dueMs: Date.parse("2027-03-29T05:30:00.000Z"),
      windowKey: "2027-03-29T05:30:00.000Z"
    }
  }).runId;

  it("never counts a scheduled run's synthetic prompt or an answer that was not posted", () => {
    for (const runId of [cronRunId, heartbeatRunId]) {
      assert.equal(isNeonChatMessageVisibleAsContext({ runId, direction: "inbound", deliveryState: "delivered" }), false, runId);
      assert.equal(isNeonChatMessageVisibleAsContext({ runId, direction: "agent", deliveryState: "suppressed" }), false, runId);
      assert.equal(isNeonChatMessageVisibleAsContext({ runId, direction: "agent", deliveryState: "delivered" }), true, runId);
    }
  });

  it("keeps every message of an ordinary conversation, posted or not", () => {
    for (const direction of ["inbound", "agent"] as const) {
      for (const deliveryState of ["suppressed", "delivered"] as const) {
        assert.equal(isNeonChatMessageVisibleAsContext({ runId: "neon-shadow-0123456789abcdef", direction, deliveryState }), true);
      }
    }
  });
});

describe("Channel of a scheduled run", () => {
  it("records the channel its target names, Slack included, and CLI without a target", async () => {
    const written: INeonGatewayShadowRun[] = [];
    const notice = async (deliveryTarget?: INeonChannelRouteRef) =>
      await deliverNeonScheduledNotice({
        projectRoot: "/Users/operator/neonika",
        specification: {
          runId: `cron-notice-${written.length}`,
          source: "cron",
          sourceId: "nightly",
          agentId: "chaty",
          goal: "cron nightly paused",
          content: "Paused.",
          receivedAt: "2027-03-29T05:31:00.000Z",
          ...(deliveryTarget ? { deliveryTarget } : {})
        },
        writeRun: async (_root, run) => {
          written.push(run);
        }
      });

    assert.equal((await notice({ channel: "slack", accountId: "default", to: "C0123456789", chatType: "channel" })).run.request.channel, "slack");
    assert.equal((await notice({ channel: "discord", accountId: "default", to: "900000000000000014", chatType: "channel" })).run.request.channel, "discord");
    assert.equal((await notice()).run.request.channel, "cli");
  });
});
