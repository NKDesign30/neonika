// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { checkpointCodexThreadBinding, writeCodexThreadBinding } from "../src/harness/bindingStore.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  createCodexAppServerHarness,
  createNeonDiscordRunControl,
  createNeonInFlightRunRegistry,
  createNeonSessionActorQueue,
  mapDiscordJsInteractionToSlashEnvelope,
  readCodexThreadBinding,
  readNeonGatewayStatus,
  resolveNeonInFlightRunGate,
  startNeonDiscordShadowTap,
  type ICodexAppServerClient,
  type INeonDiscordMessageEnvelope,
  type INeonDiscordSlashInteractionEnvelope,
  type INeonDiscordTapAdapter,
  type TCodexAppServerNotificationHandler,
  type TJsonValue
} from "../src/index.js";

type IMessage = INeonDiscordMessageEnvelope;
type IInteraction = INeonDiscordSlashInteractionEnvelope;

const redactionFixture = ["OPENAI_API_KEY", "sk-test-secret" + "0".repeat(12)].join("=");

const origin = {
  accountId: "test-bot", guildId: "guild", channelId: "room", threadId: "discussion",
  author: { id: "owner", username: "sender" }
};

function interaction(commandName: string, id: string, options: Record<string, string>): IInteraction {
  return {
    ...origin, commandName, interactionId: id, createdAt: new Date().toISOString(),
    options: Object.entries(options).map(([name, value]) => ({ name, value }))
  };
}

async function startFixture(options: {
  readonly disabled?: boolean;
  readonly respond?: (method: string) => TJsonValue | undefined;
} = {}) {
  const projectRoot = await mkdtemp(join(tmpdir(), "discord-control-"));
  const sessionQueue = createNeonSessionActorQueue();
  const inFlightRuns = createNeonInFlightRunRegistry({
    gate: resolveNeonInFlightRunGate({ NEON_LIVE_RUN_LIFECYCLE_ENABLED: "ready" })
  });
  const runControl = createNeonDiscordRunControl({
    sessionQueue, inFlightRuns, interruptRun: async () => assert.fail("unexpected interrupt")
  });
  const listeners = new Set<TCodexAppServerNotificationHandler>();
  const frames: { method: string; params: TJsonValue | undefined }[] = [];
  let originalTurns = 0;
  const client: ICodexAppServerClient = {
    initialize: async () => {},
    close: async () => {},
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async request(method, params) {
      frames.push({ method, params });
      const override = options.respond?.(method);
      if (override !== undefined) return override;
      const threadId = params && typeof params === "object" && !Array.isArray(params) ? params["threadId"] : undefined;
      switch (method) {
        case "config/read": return { config: { mcp_servers: { "provider-a": { enabled: true } } } };
        case "mcpServerStatus/list": return {
          data: [{ name: "provider-a", runtimeStatus: "disabled", tools: {}, resources: [], resourceTemplates: [] }],
          nextCursor: null
        };
        case "thread/start": return { thread: { id: "original" } };
        case "thread/resume":
        case "thread/fork":
          if (method === "thread/resume" && threadId === "original") return { thread: { id: "original" } };
          return {
          modelProvider: "openai", instructionSources: [], thread: { id: "child", forkedFromId: "original" },
          approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false }
        };
        case "thread/turns/list": return { data: [{ id: "live", status: "completed" }] };
        case "turn/start": {
          if (threadId === "child") {
            for (const listener of listeners) {
              await listener({ method: "item/agentMessage/delta", params: {
                threadId: "child", turnId: "branch", itemId: "message", delta: "Antwort im Zweig."
              } });
            }
            return { turn: { id: "branch", status: "completed" } };
          }
          return { turn: { id: ++originalTurns === 1 ? "live" : "replacement", status: "inProgress" } };
        }
        case "turn/steer": return { turnId: "live" };
        default: throw new Error("unexpected method");
      }
    }
  };
  const acquireClient = () => ({ client, release: async () => {} });
  const harness = createCodexAppServerHarness({
    projectRoot, acquireClient, inFlightRuns, turnCompletionTimeoutMs: 10_000
  });
  const replies: string[] = [];
  let onMessage: (message: IMessage) => void | Promise<void> = () => assert.fail();
  let onCommand: (command: IInteraction) => void | Promise<void> = () => assert.fail();
  const adapter: INeonDiscordTapAdapter<IMessage, IInteraction> = {
    listen(handler) { onMessage = handler; },
    listenInteractions(handler) { onCommand = handler; },
    deferInteractionReply: async () => {},
    editInteractionReply: async (_, content) => { replies.push(content); },
    login: async () => {},
    close: async () => {}
  };
  const tap = await startNeonDiscordShadowTap({
    token: "***", projectRoot, accountId: origin.accountId, adapter,
    policy: {
      agentId: "chaty", workspaceRoot: projectRoot, mode: "read-only", mentionPolicy: "never",
      botUserId: "123", allowedGuildIds: [origin.guildId], allowedChannelIds: [origin.channelId]
    },
    harness, sessionQueue, runControl,
    ...(options.disabled ? {} : { chatControls: { channelIds: new Set([origin.channelId]), acquireForkClient: acquireClient } }),
    mapMessage: (message) => message,
    mapInteraction: (command) => command,
    memory: { state: "skipped", hitCount: 0, note: "test" }
  });
  let pending: Promise<void> | void;
  async function begin(messageId: string, userId = origin.author.id) {
    pending = onMessage({
      ...origin, messageId, author: { ...origin.author, id: userId },
      content: "Ordne die Liste.", createdAt: new Date().toISOString()
    });
    for (let i = 0; i < 300 && !inFlightRuns.snapshot().busy; i++) await delay(10);
  }
  await begin("first");
  async function finish() {
    for (const listener of listeners) {
      await listener({ method: "turn/completed", params: {
        threadId: "original", turn: { id: originalTurns === 1 ? "live" : "replacement", status: "completed" }
      } });
    }
    await pending;
  }
  return {
    frames, replies, projectRoot, onCommand, onMessage, begin, finish, inFlightRuns, adapter,
    async close() {
      await finish();
      await tap.close();
      await rm(projectRoot, { recursive: true, force: true });
    }
  };
}

it("injects /steer into the original live turn once, bypassing its busy queue", async () => {
  const fixture = await startFixture();
  try {
    assert.equal(fixture.inFlightRuns.snapshot().busy, true);
    const command = interaction("steer", "correction", { text: "Zuerst nach Name." });
    await fixture.onCommand({ ...command, author: { ...origin.author, username: redactionFixture } });
    assert.deepEqual(fixture.frames.map((frame) => frame.method), ["thread/start", "turn/start", "turn/steer"]);
    const frame = JSON.stringify(fixture.frames.at(-1)?.params);
    assert.match(frame, /"threadId":"original"/u);
    assert.match(frame, /"expectedTurnId":"live"/u);
    assert.match(frame, /Zuerst nach Name/u);
    assert.doesNotMatch(frame, /sk-test-secret/u);
    assert.match(fixture.replies[0] ?? "", /übernommen/u);
    await fixture.finish();
    assert.equal((await readNeonGatewayStatus(fixture.projectRoot)).runCount, 1);
  } finally {
    await fixture.close();
  }
});

it("maps a native Discord thread to the same parent and thread as ordinary messages", async () => {
  const fixture = await startFixture();
  try {
    const command = mapDiscordJsInteractionToSlashEnvelope({
      id: "in-thread", channelId: origin.threadId, guildId: origin.guildId,
      channel: { id: origin.threadId, parentId: origin.channelId, isThread: () => true },
      commandName: "steer", user: origin.author, createdTimestamp: Date.now(),
      options: { data: [{ name: "text", type: 3, value: "Farbe ändern." }] }
    }, origin.accountId);
    await fixture.onCommand({ ...command, author: { ...origin.author, id: "other" } });
    await fixture.onCommand({ ...command, threadId: "another" });
    await fixture.onCommand({ ...command, guildId: "blocked" });
    await fixture.onCommand({ ...command, accountId: "another" });
    await fixture.onCommand(interaction("steer", "empty", { text: " " }));
    assert.equal(fixture.frames.length, 2);
    await fixture.onCommand(command);
    await fixture.onCommand(command);
    assert.deepEqual(fixture.frames.map((frame) => frame.method), ["thread/start", "turn/start", "turn/steer"]);
    fixture.adapter.deferInteractionReply = fixture.finish;
    await fixture.onCommand({ ...command, interactionId: "late" });
    assert.equal(fixture.frames.length, 3);
    assert.doesNotMatch(fixture.replies.at(-1) ?? "", /übernommen/u);
  } finally {
    await fixture.close();
  }
});

it("forks only the last completed owned turn and resumes the child without changing its parent", async () => {
  const fixture = await startFixture();
  try {
    const key = fixture.inFlightRuns.snapshot().running[0]?.sessionKey;
    assert.ok(key);
    const command = interaction("fork", "create", { name: "entwurf" });
    await fixture.onCommand({ ...command, interactionId: "early" });
    assert.equal(fixture.frames.length, 2);
    await fixture.finish();
    const before = await readCodexThreadBinding(fixture.projectRoot, key);
    assert.equal(before?.threadId, "original");
    await fixture.onCommand({ ...command, author: { ...origin.author, id: "stranger" }, interactionId: "other" });
    assert.equal(fixture.frames.length, 2);
    await fixture.onCommand(interaction("fork", "create-owned", { name: "entwurf" }));
    assert.equal(fixture.frames[3]?.method, "thread/fork");
    assert.match(JSON.stringify(fixture.frames[3]?.params), /"lastTurnId":"live"/u);
    assert.match(JSON.stringify(fixture.frames[3]?.params), /"threadId":"original"/u);
    assert.match(fixture.replies.at(-1) ?? "", /entwurf/u);
    await fixture.onCommand(interaction("fork", "duplicate-name", { name: "entwurf" }));
    assert.equal(fixture.frames.length, 6);
    await fixture.onCommand({
      ...interaction("fork", "continue", { name: "entwurf", text: "Ändere die Richtung." }),
      author: { ...origin.author, username: redactionFixture }
    });
    assert.deepEqual(fixture.frames.slice(2).map((frame) => frame.method), [
      "config/read", "thread/fork", "mcpServerStatus/list", "thread/turns/list",
      "config/read", "thread/resume", "mcpServerStatus/list", "turn/start"
    ]);
    assert.match(JSON.stringify(fixture.frames[7]?.params), /"threadId":"child"/u);
    assert.match(JSON.stringify(fixture.frames[9]?.params), /Ändere die Richtung/u);
    assert.match(JSON.stringify(fixture.frames[9]?.params), /"environments":\[\]/u);
    for (const index of [3, 7]) {
      const request = JSON.stringify(fixture.frames[index]?.params);
      assert.ok(request.includes('"provider-a":{"enabled":false}'));
      for (const feature of ["shell_tool", "computer_use", "view_image", "goals", "hooks"]) {
        assert.ok(request.includes('"features.' + feature + '":false'));
      }
    }
    assert.doesNotMatch(JSON.stringify(fixture.frames[9]?.params), /sk-test-secret/u);
    assert.match(fixture.replies.at(-1) ?? "", /Antwort im Zweig/u);
    assert.deepEqual(await readCodexThreadBinding(fixture.projectRoot, key), before);
    assert.equal((await readNeonGatewayStatus(fixture.projectRoot)).runCount, 1);
  } finally {
    await fixture.close();
  }
});

it("never redirects an old correction to a replacement turn, even for the same owner", async () => {
  const fixture = await startFixture();
  try {
    const correction = interaction("steer", "late", { text: "Nur im ersten Lauf." });
    fixture.adapter.deferInteractionReply = async () => {
      await fixture.finish();
      await fixture.begin("next");
    };
    await fixture.onCommand(correction);
    assert.equal(fixture.inFlightRuns.snapshot().running[0]?.turnId, "replacement");
    fixture.adapter.deferInteractionReply = async () => {};
    await fixture.onCommand({ ...correction, interactionId: "queued-before-switch", createdAt: new Date(Date.now() - 60_000).toISOString() });
    assert.deepEqual(fixture.frames.map((frame) => frame.method), ["thread/start", "turn/start", "thread/resume", "turn/start"]);
    assert.doesNotMatch(fixture.replies.join(" "), /übernommen/u);
  } finally {
    await fixture.close();
  }
});

it("keeps a private branch usable after the main chat changes owner without granting the next author access", async () => {
  const fixture = await startFixture();
  try {
    await fixture.finish();
    await fixture.onCommand(interaction("fork", "create", { name: "private" }));
    await fixture.begin("another-author", "other");
    assert.equal(fixture.inFlightRuns.snapshot().running[0]?.turnId, "replacement");
    const resume = fixture.frames.at(-2);
    assert.equal(resume?.method, "thread/resume");
    assert.match(JSON.stringify(resume?.params), /"threadId":"original"/u);
    const before = fixture.frames.length;
    const command = interaction("fork", "continue", { name: "private", text: "Nur im Zweig." });
    await fixture.onCommand({ ...command, author: { ...origin.author, id: "other" }, interactionId: "foreign" });
    await fixture.onCommand({ ...command, threadId: "other-room", interactionId: "other-room" });
    await fixture.onCommand(interaction("steer", "wrong-owner", { text: "Stop" }));
    assert.equal(fixture.frames.length, before);
    await fixture.onCommand(command);
    assert.match(fixture.replies.at(-1) ?? "", /Antwort im Zweig/u);
    assert.equal(fixture.inFlightRuns.snapshot().running[0]?.turnId, "replacement");
    await fixture.finish();
    assert.equal((await readNeonGatewayStatus(fixture.projectRoot)).runCount, 2);
    await fixture.onCommand(interaction("fork", "new", { name: "second" }));
    assert.equal(fixture.frames.filter((frame) => frame.method === "thread/fork").length, 1);
  } finally {
    await fixture.close();
  }
});

it("rejects disabled native controls and does not treat unregistered text variants as new work", async () => {
  let starts = 0;
  const fixture = await startFixture({
    disabled: true,
    respond: (method) => method === "turn/start" && ++starts > 1
      ? { turn: { id: "unexpected", status: "completed" } } : undefined
  });
  try {
    await fixture.onCommand(interaction("steer", "command", { text: "Hinweis." }));
    await fixture.finish();
    await fixture.onCommand(interaction("fork", "create", { name: "blocked" }));
    assert.equal(fixture.frames.length, 2);
    assert.ok(fixture.replies.every((reply) => reply.includes("nicht aktiviert")));
    await fixture.onMessage({ ...origin, messageId: "raw", content: "/steer Hinweis.", createdAt: new Date().toISOString() });
    await fixture.onMessage({ ...origin, messageId: "raw2", content: "/fork Name", createdAt: new Date().toISOString() });
    for (const [index, content] of ["/btw frage:privat", "<@123> /steer Bitte", "<@!123> /fork Name", "<@123> /BTW privat"].entries()) {
      await fixture.onMessage({ ...origin, messageId: "private-" + index, content, createdAt: new Date().toISOString() });
    }
    assert.equal((await readNeonGatewayStatus(fixture.projectRoot)).runCount, 1);
    assert.equal(fixture.frames.length, 2);
  } finally {
    await fixture.close();
  }
});

it("requires the server to acknowledge the expected turn and never retries a refused correction", async () => {
  let calls = 0;
  const fixture = await startFixture({
    respond(method) {
      if (method !== "turn/steer") return;
      if (++calls === 1) return { turnId: "wrong" };
      throw new Error("private provider details");
    }
  });
  try {
    await fixture.onCommand(interaction("steer", "first", { text: "A" }));
    await fixture.onCommand(interaction("steer", "second", { text: "B" }));
    assert.equal(calls, 2);
    assert.ok(fixture.replies.every((reply) => reply.includes("nicht bestätigt")));
    assert.equal(fixture.frames.filter((frame) => frame.method === "turn/start").length, 1);
    assert.doesNotMatch(JSON.stringify(fixture.replies), /private provider/u);
  } finally {
    await fixture.close();
  }
});

it("refuses a child whose last turn is unverified and never continues on the parent instead", async () => {
  const fixture = await startFixture({
    respond: (method) => method === "thread/turns/list" ? { data: [{ id: "another", status: "completed" }] } : undefined
  });
  try {
    await fixture.finish();
    await fixture.onCommand(interaction("fork", "wrong", { name: "wrong" }));
    await fixture.onCommand(interaction("fork", "continue", { name: "wrong", text: "Folgefrage" }));
    assert.deepEqual(fixture.frames.map((frame) => frame.method), ["thread/start", "turn/start", "config/read", "thread/fork", "mcpServerStatus/list", "thread/turns/list"]);
    assert.match(fixture.replies[0] ?? "", /nicht verfügbar/u);
    assert.match(fixture.replies[1] ?? "", /zuerst/u);
  } finally {
    await fixture.close();
  }
});

it("withholds private follow-up text when a resumed fork has an MCP server", async () => {
  let checks = 0;
  const fixture = await startFixture({
    respond: (method) => method === "mcpServerStatus/list" && ++checks > 1 ? { data: [{ name: "unexpected", runtimeStatus: "connected" }] } : undefined
  });
  try {
    await fixture.finish();
    await fixture.onCommand(interaction("fork", "create", { name: "restricted" }));
    await fixture.onCommand(interaction("fork", "resume", { name: "restricted", text: "private follow-up" }));
    assert.equal(checks, 2);
    assert.doesNotMatch(JSON.stringify(fixture.frames), /private follow-up/u);
    assert.match(fixture.replies.at(-1) ?? "", /nicht verfügbar/u);
  } finally {
    await fixture.close();
  }
});

it("never checkpoints a superseded binding, even on the same thread and millisecond", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const root = await mkdtemp(join(tmpdir(), "binding-queue-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const input = {
    sessionKey: "chat", threadId: "parent", cwd: root,
    approvalPolicy: "never", sandbox: "read-only", memoryState: "skipped"
  } as const;
  const old = await writeCodexThreadBinding(root, input);
  const turn = { id: "old", scope: "a".repeat(64) };
  const [replacement] = await Promise.all([
    writeCodexThreadBinding(root, input),
    checkpointCodexThreadBinding(root, old, turn)
  ]);
  assert.deepEqual(await readCodexThreadBinding(root, "chat"), replacement);
  await Promise.all([
    checkpointCodexThreadBinding(root, replacement, turn),
    writeCodexThreadBinding(root, { ...input, threadId: "new" })
  ]);
  const latest = await readCodexThreadBinding(root, "chat");
  assert.equal(latest?.threadId, "new");
  assert.equal(latest?.lastCompletedTurn, undefined);
});
