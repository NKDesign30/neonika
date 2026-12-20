// Adapted from NK Design's Neon runtime tests for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  decideNeonSlackInbound,
  defaultNeonAgentId,
  normalizeNeonSlackContent,
  parseNeonSlackMessageEvent,
  resolveNeonSlackTapConfig,
  type INeonSlackInboundPolicy,
  type INeonSlackMessageEvent
} from "../src/index.js";

const policy: INeonSlackInboundPolicy = {
  agentId: "neo",
  accountId: "default",
  botUserId: "UBOT",
  mentionPolicy: "workspace",
  allowedTeamIds: ["T1"],
  allowedChannelIds: ["C1"],
  allowedUserIds: ["UOWNER", "UMEMBER"]
};

function event(overrides: Partial<INeonSlackMessageEvent> = {}): INeonSlackMessageEvent {
  return {
    teamId: "T1",
    channelId: "C1",
    ts: "1700000000.000100",
    userId: "UOWNER",
    isBot: false,
    isAppMention: false,
    isDirectMessage: false,
    text: "<@UBOT> what is next?",
    ...overrides
  };
}

function baseEnv(
  extra: Readonly<Record<string, string>> = {}
): Readonly<Record<string, string | undefined>> {
  return {
    NEON_SLACK_BOT_TOKEN: ["xoxb", "fixture"].join("-"),
    NEON_SLACK_APP_TOKEN: ["xapp", "fixture"].join("-"),
    NEON_SLACK_ALLOWED_TEAMS: "T1",
    NEON_SLACK_ALLOWED_CHANNELS: "C1, C2",
    NEON_SLACK_ALLOWED_USERS: "UOWNER",
    ...extra
  };
}

describe("Slack tap configuration", () => {
  it("starts in shadow: dry harness, read-only runs, no replies, thread placement", () => {
    const config = resolveNeonSlackTapConfig(baseEnv());

    assert.equal(config.harnessMode, "dry");
    assert.equal(config.tapRunMode, "read-only");
    assert.equal(config.replyEnabled, false);
    assert.equal(config.replyPlacement, "thread");
    assert.equal(config.mentionPolicy, "workspace");
    assert.equal(config.agentId, defaultNeonAgentId);
    assert.equal(config.accountId, "default");
    assert.deepEqual(config.allowedChannelIds, ["C1", "C2"]);
  });

  it("names the first missing token instead of starting half configured", () => {
    assert.throws(() => resolveNeonSlackTapConfig({}), /Missing required env: NEON_SLACK_BOT_TOKEN/);
  });

  it("refuses to start without a sender allowlist", () => {
    assert.throws(
      () => resolveNeonSlackTapConfig(baseEnv({ NEON_SLACK_ALLOWED_USERS: " , " })),
      /NEON_SLACK_ALLOWED_USERS/
    );
  });

  it("refuses a wildcard in any allowlist", () => {
    for (const name of ["NEON_SLACK_ALLOWED_USERS", "NEON_SLACK_ALLOWED_CHANNELS", "NEON_SLACK_ALLOWED_TEAMS"]) {
      assert.throws(() => resolveNeonSlackTapConfig(baseEnv({ [name]: "*" })), /wildcard is not accepted/);
    }
  });

  it("names a swapped token without echoing it", () => {
    const swapped = ["xapp", "swapped", "secret"].join("-");
    assert.throws(
      () => resolveNeonSlackTapConfig(baseEnv({ NEON_SLACK_BOT_TOKEN: swapped })),
      (error: unknown) =>
        error instanceof Error &&
        /NEON_SLACK_BOT_TOKEN must be a xoxb- token/.test(error.message) &&
        !error.message.includes("swapped-secret")
    );
  });

  it("rejects an unknown mode instead of guessing", () => {
    assert.throws(
      () => resolveNeonSlackTapConfig(baseEnv({ NEON_SLACK_TAP_RUN_MODE: "admin" })),
      /Invalid NEON_SLACK_TAP_RUN_MODE/
    );
  });
});

describe("Slack event parsing", () => {
  it("reads a channel message and keeps the thread only when it differs from the message", () => {
    const top = parseNeonSlackMessageEvent({
      team_id: "T1",
      event: { type: "message", channel: "C1", user: "UOWNER", text: "hello", ts: "10.1", thread_ts: "10.1" }
    });
    const reply = parseNeonSlackMessageEvent({
      team_id: "T1",
      event: { type: "message", channel: "C1", user: "UOWNER", text: "hello", ts: "11.2", thread_ts: "10.1" }
    });

    assert.equal(top?.threadTs, undefined);
    assert.equal(reply?.threadTs, "10.1");
    assert.equal(reply?.isAppMention, false);
  });

  it("ignores edits, deletions and malformed payloads", () => {
    assert.equal(
      parseNeonSlackMessageEvent({
        team_id: "T1",
        event: { type: "message", subtype: "message_changed", channel: "C1", ts: "10.1" }
      }),
      undefined
    );
    assert.equal(parseNeonSlackMessageEvent({ team_id: "T1", event: { type: "reaction_added" } }), undefined);
    assert.equal(parseNeonSlackMessageEvent({ event: { type: "message", text: "x", ts: "1.1" } }), undefined);
    assert.equal(parseNeonSlackMessageEvent("not an object"), undefined);
  });

  it("marks app messages as bot-authored", () => {
    const parsed = parseNeonSlackMessageEvent({
      team_id: "T1",
      event: { type: "message", channel: "C1", bot_id: "B1", user: "UOTHERBOT", text: "ping", ts: "12.1" }
    });

    assert.equal(parsed?.isBot, true);
  });

  it("keeps the indentation of pasted code", () => {
    assert.equal(
      normalizeNeonSlackContent("<@UBOT> check this:\nif x:\n    return 1", "UBOT"),
      "check this:\nif x:\n    return 1"
    );
  });

  it("turns wire text into prompt text", () => {
    assert.equal(
      normalizeNeonSlackContent(
        "<@UBOT> look at <https://example.com/docs|our page> &amp; say &lt;what&gt; <mailto:ops@example.org|ops>",
        "UBOT"
      ),
      "look at our page (https://example.com/docs) & say <what> ops@example.org"
    );
  });
});

describe("Slack inbound decision", () => {
  it("admits an allowed sender who mentions the bot in an allowed channel", () => {
    const decision = decideNeonSlackInbound(event(), policy);

    assert.equal(decision.state, "accepted");
    if (decision.state === "accepted") {
      assert.equal(decision.identity.platform, "slack");
      assert.equal(decision.identity.content, "what is next?");
      assert.equal(decision.identity.workspaceId, "T1");
    }
  });

  it("drops a mention from someone who is not on the sender list", () => {
    assert.deepEqual(decideNeonSlackInbound(event({ userId: "USTRANGER" }), policy), {
      state: "dropped",
      reason: "sender-not-allowed",
      wasMentioned: true
    });
  });

  it("admits no one when a list is empty or holds a wildcard", () => {
    const states = [
      decideNeonSlackInbound(event(), { ...policy, allowedUserIds: [] }),
      decideNeonSlackInbound(event(), { ...policy, allowedUserIds: ["*"] }),
      decideNeonSlackInbound(event(), { ...policy, allowedChannelIds: [] }),
      decideNeonSlackInbound(event(), { ...policy, allowedTeamIds: [] })
    ].map((decision) => decision.state);

    assert.deepEqual(states, ["dropped", "dropped", "dropped", "dropped"]);
  });

  it("recognises a mention written with a display name", () => {
    const decision = decideNeonSlackInbound(event({ text: "<@UBOT|neonika> Status?" }), policy);

    assert.equal(decision.state === "accepted" && decision.identity.content, "Status?");
  });

  it("requires a mention in a channel and honours the channel and team lists", () => {
    const reasons = [
      decideNeonSlackInbound(event({ text: "no mention" }), policy),
      decideNeonSlackInbound(event({ channelId: "C9" }), policy),
      decideNeonSlackInbound(event({ teamId: "T9" }), policy)
    ].map((decision) => (decision.state === "dropped" ? decision.reason : "accepted"));

    assert.deepEqual(reasons, ["mention-required", "channel-not-allowed", "workspace-not-allowed"]);
  });

  it("needs no mention in a direct message, but the conversation must still be on the channel list", () => {
    const direct = event({ channelId: "D1", isDirectMessage: true, text: "no mention" });

    assert.equal(decideNeonSlackInbound(direct, { ...policy, allowedChannelIds: ["C1", "D1"] }).state, "accepted");
    assert.deepEqual(decideNeonSlackInbound(direct, policy), {
      state: "dropped",
      reason: "channel-not-allowed",
      wasMentioned: true
    });
  });

  it("counts an app_mention event as a mention and ignores the bot's own posts", () => {
    assert.equal(
      decideNeonSlackInbound(event({ isAppMention: true, text: "no token in the text" }), policy).state,
      "accepted"
    );
    assert.deepEqual(decideNeonSlackInbound(event({ userId: "UBOT" }), policy), {
      state: "dropped",
      reason: "bot-author",
      wasMentioned: true
    });
  });
});
