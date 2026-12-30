// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";

import {
  createNeonDiscordComponentActionRegistry,
  createNeonDiscordRecoveryRuntime,
  formatNeonCodexUsageLimitNotice,
  isNeonDiscordRecoveryActionType,
  readNeonDiscordRecoverySession,
  resolveNeonDiscordComponentActionStatePath,
  resolveNeonDiscordRecoverySessionPath,
  writeNeonGatewayRunLatest,
  writeCodexThreadBinding,
  type INeonDiscordEmbed,
  type INeonDiscordRecoveryRuntime,
  type INeonDeliveryQueueTarget,
  type INeonGatewayShadowRun,
  type TNeonDiscordActionRow
} from "../src/index.js";

const nowIso = "2026-07-10T09:00:00.000Z";

describe("Discord recovery flow", () => {
  it("posts one thread-scoped card and executes an owner retry once across a restart", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "neon-recovery-"));
    const run = failedRun(projectRoot, true);
    const transport = new RecordingRecoveryTransport();
    const statePath = resolveNeonDiscordComponentActionStatePath(projectRoot);
    let actionSequence = 0;
    const firstRegistry = createNeonDiscordComponentActionRegistry({
      statePath,
      now: () => new Date(nowIso),
      createActionId: () => `recovery-${actionSequence += 1}`
    });
    const executions: string[] = [];
    const createRuntime = (registry: ReturnType<typeof createNeonDiscordComponentActionRegistry>) =>
      createNeonDiscordRecoveryRuntime({
        projectRoot,
        registry,
        transport,
        canContinue: () => Promise.resolve(true),
        execute: async ({ action }) => {
          executions.push(action);
          return { runId: "recovery-run-1", status: "completed" as const };
        },
        now: () => new Date(nowIso)
      });

    try {
      await writeNeonGatewayRunLatest(projectRoot, run);
      const firstRuntime = createRuntime(firstRegistry);
      const first = await firstRuntime.start(run);
      assert.equal(first.state, "recovery-pending");
      if (first.state !== "recovery-pending") {
        throw new Error("Recovery fixture did not start");
      }
      const recoveryPath = resolveNeonDiscordRecoverySessionPath(projectRoot, first.recoveryId);
      const interruptedState = JSON.parse(await readFile(recoveryPath, "utf8")) as {
        status: string;
        cardMessageId?: string;
      };
      interruptedState.status = "preparing";
      delete interruptedState.cardMessageId;
      await writeFile(recoveryPath, `${JSON.stringify(interruptedState, null, 2)}\n`, { mode: 0o600 });
      const resumed = await createRuntime(firstRegistry).start(run);
      const duplicate = await firstRuntime.start(run);
      assert.equal(resumed.state, "recovery-pending");
      assert.equal(duplicate.state, "recovery-pending");
      assert.equal(transport.posts.length, 1);
      assert.deepEqual(buttonLabels(transport.rows), ["Erneut versuchen", "Fortsetzen", "Schließen"]);
      assert.equal(transport.target?.threadId, "thread-1");

      let restartedRuntime: INeonDiscordRecoveryRuntime | undefined;
      const restartedRegistry = createNeonDiscordComponentActionRegistry({
        statePath,
        now: () => new Date(nowIso),
        resolveHandler: (actionType) => isNeonDiscordRecoveryActionType(actionType)
          ? async (context) => {
              if (!restartedRuntime) {
                throw new Error("recovery runtime missing");
              }
              return await restartedRuntime.handleAction(context);
            }
          : undefined
      });
      restartedRuntime = createRuntime(restartedRegistry);
      const retryId = readButtonCustomId(transport.rows, "Erneut versuchen");
      const foreign = await restartedRegistry.dispatch(interaction(retryId, "other", "thread-1"));
      const wrongScope = await restartedRegistry.dispatch(interaction(retryId, "operator", "channel-1"));
      const [owner, replay] = await Promise.all([
        restartedRegistry.dispatch(interaction(retryId, "operator", "thread-1", "owner")),
        restartedRegistry.dispatch(interaction(retryId, "operator", "thread-1", "replay"))
      ]);

      assert.equal(foreign.state, "rejected");
      assert.equal(foreign.reason, "owner-mismatch");
      assert.equal(wrongScope.state, "rejected");
      assert.equal(wrongScope.reason, "scope-mismatch");
      assert.equal(owner.state, "completed");
      assert.equal(replay.state, "rejected");
      assert.deepEqual(executions, ["retry"]);
      if (first.state === "recovery-pending") {
        const session = await readNeonDiscordRecoverySession(projectRoot, first.recoveryId);
        assert.equal(session?.status, "recovered");
        assert.equal(session?.recoveryRunId, "recovery-run-1");
        assert.equal((await stat(resolveNeonDiscordRecoverySessionPath(projectRoot, first.recoveryId))).mode & 0o777, 0o600);
      }
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("only the owner can arm one continuation, never before the provider's reset", async (t) => {
    const retryAt = "2026-07-10T14:30:07.000Z";
    const { projectRoot, run, registry, transport, executed, runtime, started } = await quotaFixture(t, Date.parse(retryAt) - Date.parse(nowIso));
    assert.deepEqual(buttonLabels(transport.rows), ["Um 16:30 fortsetzen", "Abbrechen"]);
    const id = readButtonCustomId(transport.rows, "Um 16:30 fortsetzen");
    assert.equal((await registry.dispatch(interaction(id, "other", "thread-1"))).state, "rejected");
    assert.equal((await registry.dispatch(interaction(id, "operator", "other"))).state, "rejected");
    const result = await registry.dispatch(interaction(id, "operator", "thread-1"));
    assert.equal(result.state, "completed");
    assert.match(result.message, /Neustart/);
    runtime.noteInput?.(run.harnessSessionKey, "other");
    runtime.noteInput?.("other", run.request.userId);
    assert.equal((await registry.dispatch(interaction(id, "operator", "thread-1"))).state, "rejected");
    t.mock.timers.tick(Date.parse(retryAt) - Date.now() - 1);
    assert.deepEqual(executed, []);
    t.mock.timers.tick(1);
    for (let i = 0; i < 80; i++) {
      const session = await readNeonDiscordRecoverySession(projectRoot, started.recoveryId);
      if (session?.status === "recovered") break;
    }
    t.mock.timers.tick(60_000);
    assert.deepEqual(executed, ["continue"]);
    assert.equal((await readNeonDiscordRecoverySession(projectRoot, started.recoveryId))?.recoveryRunId, "continuation");
    assert.equal(transport.posts.length, 1);
  });

  it("honors owner cancellation while the reset preflight is still running", async (t) => {
    let entered!: () => void;
    let resume!: (ok: boolean) => void;
    const checking = new Promise<void>((resolve) => { entered = resolve; });
    const unblock = new Promise<boolean>((resolve) => { resume = resolve; });
    const { registry, run, transport, executed, started, projectRoot, runtime } = await quotaFixture(t, 300_000, false, {
      canContinue: async () => {
        if (Date.now() === Date.parse(nowIso)) return true;
        entered();
        return await unblock;
      }
    });
    const click = (label: string) => registry.dispatch(interaction(
      readButtonCustomId(transport.rows, label), run.request.userId, "thread-1", label
    ));
    assert.equal((await click("Um 11:05 fortsetzen")).state, "completed");
    t.mock.timers.tick(300_000);
    await checking;
    const cancelled = click("Abbrechen");
    resume(true);
    const outcome = await cancelled;
    await runtime.shutdown?.();
    assert.deepEqual(executed, []);
    assert.equal(outcome.state, "completed");
    assert.equal((await readNeonDiscordRecoverySession(projectRoot, started.recoveryId))?.status, "closed");
  });

  it("counts a delivered review card as a recovered run while approval is pending", async (t) => {
    const { registry, run, transport, started, projectRoot } = await quotaFixture(t, 300_000, false, { review: true });
    const id = readButtonCustomId(transport.rows, "Um 11:05 fortsetzen");
    assert.equal((await registry.dispatch(interaction(id, run.request.userId, "thread-1"))).state, "completed");
    t.mock.timers.tick(300_000);
    for (let i = 0; i < 80; i++) {
      const session = await readNeonDiscordRecoverySession(projectRoot, started.recoveryId);
      if (session?.recoveryRunId) break;
    }
    assert.equal((await readNeonDiscordRecoverySession(projectRoot, started.recoveryId))?.status, "recovered");
  });

  it("posts a notice without a synthetic reply reference or another schedule after a failed continuation", async (t) => {
    const { run, runtime, transport } = await quotaFixture(t, 300_000);
    const failed = {
      ...run, runId: "failed-resumption",
      request: { ...run.request, messageId: "recovery-quota:original" }
    };
    assert.equal((await runtime.start(failed)).state, "recovery-pending");
    assert.equal(transport.target?.threadId, "thread-1");
    assert.equal(transport.target?.replyToMessageId, undefined);
    assert.deepEqual(buttonLabels(transport.rows), ["Schließen"]);
    await runtime.shutdown?.();
  });

  it("never repeats a continuation card after an unconfirmed post", async (t) => {
    const { run, runtime, transport } = await quotaFixture(t, 300_000);
    const failed = {
      ...run, runId: "unconfirmed-card",
      request: { ...run.request, messageId: "recovery-quota:original" }
    };
    let attempts = 0;
    transport.postComponents = async () => {
      attempts += 1;
      throw new Error("Unconfirmed delivery");
    };
    assert.equal((await runtime.start(failed)).state, "transport-error");
    assert.equal((await runtime.start(failed)).state, "transport-error");
    assert.equal(attempts, 1);
    await runtime.shutdown?.();
  });

  it("does not offer a stale continuation when input arrives during card preparation", async (t) => {
    const { transport } = await quotaFixture(t, 5 * 60_000, true);
    assert.deepEqual(buttonLabels(transport.rows), ["Schließen"]);
  });

  for (const delay of [undefined, -60_000, 0, 24 * 60 * 60_000, 72 * 60 * 60_000]) {
    it(`does not offer an unknown, past or too distant reset (${delay ?? "unknown"})`, async (t) => {
      const fixture = await quotaFixture(t, delay);
      assert.deepEqual(buttonLabels(fixture.transport.rows), ["Schließen"]);
      assert.match(fixture.transport.posts[0]?.body ?? "", /Kein bestätigter|24 Stunden/);
      t.mock.timers.tick(100 * 60 * 60_000);
      assert.deepEqual(fixture.executed, []);
    });
  }

  for (const scenario of ["no-click", "cancel", "input", "new-run", "binding", "shutdown"] as const) {
    it(`disarms the quota offer on ${scenario} without starting any turn`, async (t) => {
      const { projectRoot, run, registry, transport, executed, runtime, started } = await quotaFixture(t, 5 * 60_000);
      const schedule = readButtonCustomId(transport.rows, "Um 11:05 fortsetzen");
      const cancel = readButtonCustomId(transport.rows, "Abbrechen");
      if (scenario !== "no-click") {
        assert.equal((await registry.dispatch(interaction(schedule, "operator", "thread-1"))).state, "completed");
        assert.equal((await readNeonDiscordRecoverySession(projectRoot, started.recoveryId))?.status, "scheduled");
      }
      if (scenario === "cancel") {
        assert.equal((await registry.dispatch(interaction(cancel, "other", "thread-1"))).state, "rejected");
        assert.equal((await registry.dispatch(interaction(cancel, "operator", "thread-1"))).state, "completed");
        assert.equal((await readNeonDiscordRecoverySession(projectRoot, started.recoveryId))?.status, "closed");
      }
      if (scenario === "input") runtime.noteInput?.(run.harnessSessionKey, run.request.userId);
      if (scenario === "shutdown") await runtime.shutdown?.();
      if (scenario === "new-run") await writeNeonGatewayRunLatest(projectRoot, { ...run, runId: "newer" });
      if (scenario === "binding") {
        await writeCodexThreadBinding(projectRoot, {
          sessionKey: run.harnessSessionKey, threadId: "replaced", cwd: projectRoot,
          model: "test-model", approvalPolicy: "on-request", sandbox: "workspace-write", memoryState: "skipped"
        });
      }
      t.mock.timers.tick(5 * 60_000);
      if (scenario !== "no-click") {
        for (let i = 0; i < 80; i++) {
          const session = await readNeonDiscordRecoverySession(projectRoot, started.recoveryId);
          if (session?.status === "closed") break;
        }
        assert.equal((await readNeonDiscordRecoverySession(projectRoot, started.recoveryId))?.status, "closed");
      }
      await runtime.shutdown?.();
      assert.deepEqual(executed, []);
    });
  }

  it("does not revive an old quota card after a restart", async (t) => {
    const { projectRoot, registry, transport, executed } = await quotaFixture(t, 5 * 60_000);
    const id = readButtonCustomId(transport.rows, "Um 11:05 fortsetzen");
    const freshRegistry = createNeonDiscordComponentActionRegistry({
      statePath: resolveNeonDiscordComponentActionStatePath(projectRoot),
      resolveHandler: () => (context) => restarted.handleAction(context)
    });
    const restarted = createNeonDiscordRecoveryRuntime({
      projectRoot, registry: freshRegistry, transport,
      canContinue: async () => true,
      execute: async ({ action }) => {
        executed.push(action);
        return { runId: "unexpected", status: "completed" };
      }
    });
    const stale = await freshRegistry.dispatch(interaction(id, "operator", "thread-1"));
    assert.match(stale.message, /nicht mehr aktuell/);
    await registry.dispatch(interaction(id, "operator", "thread-1"));
    t.mock.timers.tick(5 * 60_000);
    await restarted.shutdown?.();
    assert.deepEqual(executed, []);
  });

  it("offers only Close when neither retry nor continuation is safe", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "neon-recovery-close-"));
    const run = failedRun(projectRoot, false);
    const transport = new RecordingRecoveryTransport();
    const registry = createNeonDiscordComponentActionRegistry({
      now: () => new Date(nowIso),
      createActionId: () => "recovery-close"
    });
    const runtime = createNeonDiscordRecoveryRuntime({
      projectRoot,
      registry,
      transport,
      canContinue: () => Promise.resolve(false),
      execute: () => Promise.reject(new Error("must not execute")),
      now: () => new Date(nowIso)
    });

    try {
      await writeNeonGatewayRunLatest(projectRoot, run);
      const started = await runtime.start(run);
      assert.equal(started.state, "recovery-pending");
      assert.deepEqual(buttonLabels(transport.rows), ["Schließen"]);
      const closed = await registry.dispatch(
        interaction(readButtonCustomId(transport.rows, "Schließen"), "operator", "thread-1")
      );
      assert.equal(closed.state, "completed");
      if (started.state === "recovery-pending") {
        assert.equal((await readNeonDiscordRecoverySession(projectRoot, started.recoveryId))?.status, "closed");
      }
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("renders an exhausted Codex plan as the German quota notice with Close only", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "neon-recovery-usage-limit-"));
    const retryAt = "2026-07-10T14:30:00.000Z";
    const notice = formatNeonCodexUsageLimitNotice(new Date(retryAt));
    const run: INeonGatewayShadowRun = {
      ...failedRun(projectRoot, true),
      runId: "failed-run-usage-limit",
      events: [
        { kind: "failed", message: "You've hit your usage limit." },
        { kind: "failed", message: notice, code: "usage-limit-exceeded", retryAt }
      ],
      finalText: notice
    };
    const transport = new RecordingRecoveryTransport();
    const registry = createNeonDiscordComponentActionRegistry({
      now: () => new Date(nowIso),
      createActionId: () => "recovery-usage-limit"
    });
    const runtime = createNeonDiscordRecoveryRuntime({
      projectRoot,
      registry,
      transport,
      canContinue: () => Promise.resolve(true),
      execute: () => Promise.reject(new Error("must not execute")),
      now: () => new Date(nowIso)
    });

    try {
      await writeNeonGatewayRunLatest(projectRoot, run);
      const started = await runtime.start(run);

      assert.equal(started.state, "recovery-pending");
      assert.equal(transport.posts.length, 1);
      assert.equal(
        transport.posts[0]?.body,
        "Das Codex-Kontingent ist gerade aufgebraucht. Wieder verfügbar ab 16:30, 10.07. (Europe/Berlin)."
      );
      assert.deepEqual(buttonLabels(transport.rows), ["Schließen"]);
      assert.equal(transport.embeds, undefined);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });
});

async function quotaFixture(
  t: TestContext, delay?: number, interruptPreparation = false,
  opts: { readonly canContinue?: () => Promise<boolean>; readonly review?: boolean } = {}
) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(nowIso) });
  const projectRoot = await mkdtemp(join(tmpdir(), "neon-quota-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const retryAt = delay === undefined ? undefined : new Date(Date.now() + delay).toISOString();
  const run: INeonGatewayShadowRun = {
    ...failedRun(projectRoot, true),
    runtime: { provider: "openai", runtime: "codex", lane: "codex-app-server", model: "test-model", effort: "high" },
    events: [{ kind: "failed", message: "Limit", code: "usage-limit-exceeded", interruptedThreadId: "codex-thread", ...(retryAt ? { retryAt } : {}) }]
  };
  await writeNeonGatewayRunLatest(projectRoot, run);
  await writeCodexThreadBinding(projectRoot, {
    sessionKey: run.harnessSessionKey, threadId: "codex-thread", cwd: projectRoot,
    model: "test-model", approvalPolicy: "on-request", sandbox: "workspace-write", memoryState: "skipped"
  });
  const transport = new RecordingRecoveryTransport();
  const registry = createNeonDiscordComponentActionRegistry({ statePath: resolveNeonDiscordComponentActionStatePath(projectRoot) });
  const executed: string[] = [];
  const runtime = createNeonDiscordRecoveryRuntime({
    projectRoot, registry, transport,
    canContinue: opts.canContinue ?? (async () => true),
    execute: async ({ action }) => {
      executed.push(action);
      return { runId: "continuation", status: "completed", reply: {
        state: opts.review ? "review-pending" : "delivered", outboundSent: true, messageId: "sent"
      } };
    }
  });
  const posting = runtime.start(run);
  if (interruptPreparation) runtime.noteInput?.(run.harnessSessionKey, run.request.userId);
  const started = await posting;
  assert.equal(started.state, "recovery-pending");
  return { projectRoot, run, registry, transport, executed, runtime, started };
}

class RecordingRecoveryTransport {
  readonly posts: Array<{ readonly body: string }> = [];
  rows: readonly TNeonDiscordActionRow[] = [];
  target?: INeonDeliveryQueueTarget;
  embeds?: readonly INeonDiscordEmbed[] | undefined;

  postComponents(
    target: INeonDeliveryQueueTarget,
    body: string,
    rows: readonly TNeonDiscordActionRow[],
    embeds?: readonly INeonDiscordEmbed[]
  ): Promise<{ readonly messageId: string }> {
    this.target = target;
    this.rows = rows;
    this.embeds = embeds;
    this.posts.push({ body });
    return Promise.resolve({ messageId: "recovery-card-1" });
  }
}

function buttonLabels(rows: readonly TNeonDiscordActionRow[]): readonly string[] {
  const row = rows[0];
  return row && "buttons" in row ? row.buttons.map((button) => button.label) : [];
}

function readButtonCustomId(rows: readonly TNeonDiscordActionRow[], label: string): string {
  const row = rows[0];
  if (!row || !("buttons" in row)) {
    throw new Error("Expected recovery buttons");
  }
  const customId = row.buttons.find((button) => button.label === label)?.customId;
  if (!customId) {
    throw new Error(`Missing recovery button: ${label}`);
  }
  return customId;
}

function interaction(customId: string, userId: string, channelId: string, interactionId = "interaction") {
  return {
    interactionId,
    kind: "button" as const,
    customId,
    userId,
    guildId: "guild-1",
    channelId,
    createdAt: nowIso
  };
}

function failedRun(projectRoot: string, hasMessageId: boolean): INeonGatewayShadowRun {
  return {
    runId: hasMessageId ? "failed-run-1" : "failed-run-close",
    mode: "shadow",
    status: "failed",
    request: {
      channel: "discord",
      accountId: "default",
      guildId: "guild-1",
      channelId: "channel-1",
      threadId: "thread-1",
      ...(hasMessageId ? { messageId: "message-1" } : {}),
      userId: "operator",
      agentId: "chaty",
      workspaceRoot: projectRoot,
      mode: "write",
      contentPreview: "Auftrag",
      receivedAt: nowIso
    },
    harnessId: "codex-app-server",
    harnessSessionKey: "session-1",
    memoryState: "skipped",
    events: [{ kind: "failed", message: "runtime failed" }],
    finalText: "runtime failed",
    delivery: {
      state: "suppressed",
      targetChannel: "discord",
      targetChannelId: "channel-1",
      reason: "shadow-mode",
      finalText: "runtime failed"
    },
    startedAt: nowIso,
    completedAt: "2026-07-10T09:00:10.000Z"
  };
}
