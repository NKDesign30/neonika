// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  CodexJsonRpcError,
  createCodexAppServerHarness,
  createNeonDiscordRecoveryRuntime,
  createNeonDiscordComponentActionRegistry,
  deliverNeonCanaryReplyForRun,
  type INeonDeliveryQueueTarget,
  type INeonOutboundSender,
  runNeonDiscordShadowIngress,
  resolveNeonDiscordQuotaContinuation,
  readNeonDiscordRecoverySession,
  type ICodexAppServerClient,
  type TCodexAppServerNotificationHandler,
  type TJsonValue
} from "../src/index.js";

describe("Discord quota continuation via Codex app-server", () => {
  for (const delivery of ["delivered", "transport-error", "rpc-refusal"] as const) {
    it(`resumes only a confirmed turn once in the bound thread (${delivery})`, async (t) => {
      const projectRoot = await mkdtemp(join(tmpdir(), "quota-ingress-"));
      t.after(() => rm(projectRoot, { recursive: true, force: true }));
      const now = Math.floor(Date.now() / 1000) * 1000;
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
      const { client, methods, prompts } = scriptedClient({
        rateLimits: { limitId: "codex", primary: { usedPercent: 100, resetsAt: now / 1000 + 300 } }
      }, delivery === "rpc-refusal" ? "rpc" : "completed");
      const runtime = {
        provider: "openai" as const, runtime: "codex" as const, lane: "codex-app-server" as const,
        model: "test-model", effort: "high" as const
      };
      const harness = {
        ...createCodexAppServerHarness({
          projectRoot, acquireClient: () => ({ client, release: async () => undefined }),
          model: runtime.model, effort: runtime.effort, turnCompletionTimeoutMs: 200
        }),
        runtime
      };
      const policy = {
        botUserId: "bot", agentId: "chaty", workspaceRoot: projectRoot, mode: "read-only" as const,
        mentionPolicy: "guild" as const, allowedChannelIds: ["channel-1"], allowedGuildIds: ["guild-1"]
      };
      const memory = { state: "skipped" as const, hitCount: 0, note: "test" };
      const input = {
        policy, memory, message: {
          messageId: "first", threadId: "discord-thread", accountId: "default", guildId: "guild-1", channelId: "channel-1",
          author: { id: "operator", username: "operator", bot: false }, mentionedUserIds: ["bot"],
          content: "THE_ORIGINAL_REQUEST", createdAt: new Date().toISOString()
        }
      };
      const options = { projectRoot, harness, workboardIngestion: false as const, cronCommand: false as const };
      if (delivery === "rpc-refusal") {
        const previous = await runNeonDiscordShadowIngress({
          ...input, message: { ...input.message, messageId: "old", content: "OLD_UNRELATED_TASK" }
        }, options);
        assert.equal(previous.state, "accepted");
        assert.equal(previous.result.run.status, "completed");
      }
      const ingress = await runNeonDiscordShadowIngress(input, options);
      assert.equal(ingress.state, "accepted");
      const { run } = ingress.result;
      assert.equal(run.status, "failed");
      const params = { run, policy, resolveHarness: () => harness, requiredThreadId: "thread-1" };
      assert.equal(resolveNeonDiscordQuotaContinuation({
        ...params, policy: { ...policy, allowedChannelIds: ["other"] }
      }), undefined);
      assert.equal(resolveNeonDiscordQuotaContinuation({
        ...params, resolveHarness: () => ({ ...harness, runtime: { ...runtime, model: "other" } })
      }), undefined);

      const sent: INeonDeliveryQueueTarget[] = [];
      const sender: INeonOutboundSender = {
        async sendText(target, bodyPreview) {
          sent.push(target);
          if (delivery === "transport-error") throw new Error("Unconfirmed delivery");
          return { outboundSent: true, target, bodyPreview, cutoverStage: "canary", messageId: "sent", sentAt: new Date().toISOString() };
        }
      };
      const registry = createNeonDiscordComponentActionRegistry();
      let id: string | undefined;
      let labels: string[] = [];
      const recovery = createNeonDiscordRecoveryRuntime({
        projectRoot, registry,
        transport: {
          async postComponents(_target, _body, rows) {
            const row = rows[0];
            if (row && "buttons" in row) {
              labels = row.buttons.map((button) => button.label);
              id = row.buttons[0]?.customId;
            }
            return { messageId: "card" };
          }
        },
        canContinue: async () => true,
        execute: async ({ action, requiredThreadId }) => {
          assert.equal(action, "continue");
          assert.equal(requiredThreadId, "thread-1");
          const next = resolveNeonDiscordQuotaContinuation({ ...params, requiredThreadId });
          assert.ok(next);
          const result = await runNeonDiscordShadowIngress(
            { policy: next.policy, message: next.message, memory },
            { projectRoot, harness: next.harness, workboardIngestion: false, cronCommand: false }
          );
          assert.equal(result.state, "accepted");
          const resumed = result.result.run;
          assert.match(resumed.request.messageId ?? "", /^recovery-quota:/u);
          const reply = await deliverNeonCanaryReplyForRun({ run: resumed, projectRoot, sender });
          assert.equal(reply.state, delivery);
          await deliverNeonCanaryReplyForRun({ run: resumed, projectRoot, sender });
          return { runId: resumed.runId, status: resumed.status, reply };
        }
      });
      const started = await recovery.start(run);
      assert.equal(started.state, "recovery-pending");
      if (delivery === "rpc-refusal") {
        assert.deepEqual(labels, ["Schließen"]);
        assert.match(run.finalText, /Codex-Kontingent.*Wieder verfügbar/u);
        assert.equal(resolveNeonDiscordQuotaContinuation(params), undefined);
        t.mock.timers.tick(600_000);
        await recovery.shutdown?.();
        assert.deepEqual(methods, ["thread/start", "turn/start", "thread/resume", "turn/start", "account/rateLimits/read"]);
        assert.equal(sent.length, 0);
        return;
      }
      assert.equal(resolveNeonDiscordQuotaContinuation({ ...params, requiredThreadId: "different-thread" }), undefined);
      assert.ok(id);
      const dispatched = await registry.dispatch({
        customId: id, interactionId: "click", kind: "button", messageId: "card",
        channelId: "discord-thread", guildId: "guild-1", userId: "operator", createdAt: new Date().toISOString()
      });
      assert.equal(dispatched.state, "completed");
      t.mock.timers.tick(300_000);
      for (let i = 0; i < 80; i++) {
        const session = await readNeonDiscordRecoverySession(projectRoot, started.recoveryId);
        if (session?.status === "recovered" || session?.status === "failed-again") break;
      }
      await recovery.shutdown?.();
      assert.deepEqual(methods, ["thread/start", "turn/start", "account/rateLimits/read", "thread/resume", "turn/start"]);
      assert.match(prompts[0] ?? "", /THE_ORIGINAL_REQUEST/);
      assert.doesNotMatch(prompts[1] ?? "", /THE_ORIGINAL_REQUEST/);
      assert.match(prompts[1] ?? "", /Wiederhole keine/);
      assert.equal(sent.length, 1);
      assert.equal(sent[0]?.channelId, "channel-1");
      assert.equal(sent[0]?.threadId, "discord-thread");
      assert.equal(sent[0]?.replyToMessageId, undefined);
      const session = await readNeonDiscordRecoverySession(projectRoot, started.recoveryId);
      assert.equal(session?.recoveryRunStatus, "completed");
      assert.equal(session?.status, delivery === "delivered" ? "recovered" : "failed-again");
    });
  }

  it("never starts a fresh thread when a continuation requires an existing binding", async (t) => {
    const projectRoot = await mkdtemp(join(tmpdir(), "quota-thread-"));
    t.after(() => rm(projectRoot, { recursive: true, force: true }));
    const { client, methods } = scriptedClient({});
    const harness = createCodexAppServerHarness({
      projectRoot, acquireClient: () => ({ client, release: async () => undefined })
    });
    const input = {
      requiredThreadId: "previous",
      prompt: "Fortsetzen.",
      binding: {
        channel: "discord" as const, accountId: "default", channelId: "channel-1", agentId: "operator",
        workspaceRoot: projectRoot, mode: "read-only" as const
      },
      memory: { state: "skipped" as const, hitCount: 0, note: "test" }
    };
    const result = await harness.run(input);
    assert.deepEqual(methods, []);
    assert.equal(result.events.at(-1)?.kind, "failed");
  });

  it("does not arm from a cached, ambiguous, unrelated or credit-blocked reset", async (t) => {
    const projectRoot = await mkdtemp(join(tmpdir(), "quota-untrusted-"));
    t.after(() => rm(projectRoot, { recursive: true, force: true }));
    const primary = { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 3600 };
    const bucket = { limitId: "codex", primary };
    const read = async (rateLimits: TJsonValue) => {
      const { client } = scriptedClient(rateLimits);
      const result = await createCodexAppServerHarness({
        projectRoot, acquireClient: () => ({ client, release: async () => undefined })
      }).run({
        binding: {
          channel: "discord", accountId: "default", channelId: "channel-1", agentId: "operator",
          workspaceRoot: projectRoot, mode: "read-only"
        },
        prompt: "Test", memory: { state: "skipped", hitCount: 0, note: "test" }
      });
      const failure = result.events.at(-1);
      assert.equal(failure?.kind, "failed");
      assert.equal(failure.code, "usage-limit-exceeded");
      return failure.retryAt;
    };
    assert.ok(await read({ rateLimits: bucket }));
    assert.equal(await read({}), undefined, "a previous account observation cannot authorize a future run");
    assert.equal(await read({ rateLimits: { ...bucket, secondary: { usedPercent: 100 } } }), undefined);
    assert.equal(await read({ rateLimits: { ...bucket, limitId: "another" } }), undefined);
    assert.equal(await read({ rateLimits: { ...bucket, rateLimitReachedType: "workspace_owner_credits_depleted" } }), undefined);
    assert.equal(await read({ rateLimits: bucket, ordinaryUsageAllowed: true }), undefined);
    assert.equal(await read({ rateLimits: { primary: { ...primary, usedPercent: 99.9 } } }), undefined);
  });

  it("uses only in-turn Codex windows when the account read is unavailable", async (t) => {
    const projectRoot = await mkdtemp(join(tmpdir(), "quota-window-"));
    t.after(() => rm(projectRoot, { recursive: true, force: true }));
    const reset = Math.floor(Date.now() / 1000) + 3600;
    const first = { limitId: "codex", primary: { usedPercent: 100, resetsAt: reset }, secondary: null };
    const second = { limitId: "codex", primary: null, secondary: { usedPercent: 100, resetsAt: reset - 1200 } };
    const read = async (updates: TJsonValue[], account?: TJsonValue, beforeStart?: TJsonValue) => {
      const { client } = scriptedClient(account, "completed", updates, beforeStart);
      const result = await createCodexAppServerHarness({
        projectRoot, acquireClient: () => ({ client, release: async () => undefined })
      }).run({
        binding: {
          channel: "discord", accountId: "default", channelId: "channel-1", agentId: "operator",
          workspaceRoot: projectRoot, mode: "read-only"
        },
        prompt: "Test", memory: { state: "skipped", hitCount: 0, note: "test" }
      });
      const failure = result.events.at(-1);
      assert.equal(failure?.kind, "failed");
      return failure.retryAt;
    };
    assert.equal(await read([first, second]), new Date(reset * 1000).toISOString());
    assert.equal(await read([{ ...first, limitId: "other" }]), undefined);
    assert.equal(await read([first, { ...second, secondary: { usedPercent: 100 } }]), undefined);
    assert.equal(await read([first, { ...second, rateLimitReachedType: "workspace_member_credits_depleted" }]), undefined);
    for (const reason of ["workspace_member_credits_depleted", "workspace_owner_credits_depleted"]) {
      const blocked = { ...first, rateLimitReachedType: reason };
      assert.equal(await read([blocked, second]), undefined);
      assert.equal(await read([blocked, { ...second, rateLimitReachedType: "rate_limit_reached" }]), undefined);
      assert.equal(await read([blocked, second], { rateLimits: first }), new Date(reset * 1000).toISOString());
      assert.equal(await read([blocked, { ...second, rateLimitReachedType: null }]), undefined);
    }
    assert.equal(await read([first], { rateLimits: first, ordinaryUsageAllowed: true }), undefined);
    assert.equal(await read([], undefined, first), undefined);
  });

  for (const kind of ["rpc", "error", "completed", "unscoped"] as const) {
    it(`classifies a typed ${kind} usage failure, using only the latest exhausted reset`, async (t) => {
      const projectRoot = await mkdtemp(join(tmpdir(), "quota-source-"));
      t.after(() => rm(projectRoot, { recursive: true, force: true }));
      const reset = Math.floor(Date.now() / 1000) + 3600;
      const { client, methods } = scriptedClient({
        ordinaryUsageAllowed: false,
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 100, resetsAt: reset - 1200 },
          secondary: { usedPercent: 100, resetsAt: reset }
        }
      }, kind);
      const result = await createCodexAppServerHarness({
        projectRoot, acquireClient: () => ({ client, release: async () => undefined }),
        turnCompletionTimeoutMs: 200
      }).run({
        binding: {
          channel: "discord", accountId: "default", channelId: "channel-1", agentId: "operator",
          workspaceRoot: projectRoot, mode: "read-only"
        },
        prompt: "Test", memory: { state: "skipped", hitCount: 0, note: "test" }
      });
      assert.deepEqual(methods, ["thread/start", "turn/start", "account/rateLimits/read"]);
      assert.deepEqual(result.events.at(-1), {
        kind: "failed", code: "usage-limit-exceeded", retryAt: new Date(reset * 1000).toISOString(),
        ...(kind === "rpc" || kind === "unscoped" ? {} : { interruptedThreadId: "thread-1" }),
        message: result.finalText
      });
      assert.match(result.finalText, /Codex-Kontingent/);
    });
  }
});

function scriptedClient(
  rateLimits: TJsonValue | undefined,
  kind: "rpc" | "error" | "completed" | "unscoped" = "rpc",
  updates: TJsonValue[] = [],
  beforeStart?: TJsonValue
) {
  let notify: TCodexAppServerNotificationHandler | undefined;
  const methods: string[] = [];
  const prompts: string[] = [];
  const client: ICodexAppServerClient = {
    initialize: async () => undefined,
    close: async () => undefined,
    subscribe(handler) {
      notify = handler;
      return () => { notify = undefined; };
    },
    async request(method, params) {
      methods.push(method);
      if (method === "thread/start" || method === "thread/resume") {
        if (beforeStart) await notify?.({ method: "account/rateLimits/updated", params: { rateLimits: beforeStart } });
        return { thread: { id: "thread-1" } };
      }
      if (method === "turn/start") {
        prompts.push(JSON.stringify(params));
        if (prompts.at(-1)?.includes("OLD_UNRELATED_TASK")) return { turn: { id: "old-turn", status: "completed" } };
        if (prompts.length > 1 && kind !== "rpc") {
          await notify?.({
            method: "item/agentMessage/delta",
            params: { threadId: "thread-1", turnId: "turn-2", itemId: "text", delta: "Fortgesetzt" }
          });
          return { turn: { id: "turn-2", status: "completed" } };
        }
        for (const bucket of updates) {
          await notify?.({ method: "account/rateLimits/updated", params: { rateLimits: bucket } });
        }
        const error = { message: "provider blocked", codexErrorInfo: "usageLimitExceeded" };
        if (kind === "rpc") {
          throw new CodexJsonRpcError({ message: error.message, data: { error } });
        }
        const threadId = "thread-1";
        const turnId = "turn-1";
        if (kind === "unscoped") await notify?.({ method: "error", params: { turnId, error, willRetry: false } });
        if (kind === "error") await notify?.({ method: "error", params: { threadId, turnId, error, willRetry: false } });
        await notify?.({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "failed", ...(kind === "completed" ? { error } : {}) } }
        });
        return { turn: { id: turnId, status: "inProgress" } };
      }
      if (method === "account/rateLimits/read") {
        assert.deepEqual(params, { excludeResetCreditDetails: true });
        if (rateLimits === undefined) throw new Error("account read unavailable");
        return rateLimits;
      }
      throw new Error("Unexpected request");
    }
  };
  return { client, methods, prompts };
}
