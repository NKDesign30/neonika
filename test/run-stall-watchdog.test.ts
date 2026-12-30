// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  buildNeonRunStallRecoveryPrompt,
  createNeonActivitySnapshot,
  createNeonChatSnapshot,
  createNeonReplaySnapshot,
  createNeonRunStallMarkerEvent,
  createNeonSlackTapHarness,
  writeNeonGatewayRunLatest,
  createNeonInFlightRunRegistry,
  decideNeonRunStall,
  evaluateNeonRunStallWatchdogSmoke,
  NEON_RUN_STALL_INTERRUPT_FAILED_MESSAGE,
  NEON_RUN_STALL_RECOVERY_FAILED_MESSAGE,
  NEON_RUN_STALL_RECOVERY_PROMPT,
  readNeonRunStallMarker,
  resolveNeonInFlightRunGate,
  resolveNeonRunStallWatchdogConfig,
  runNeonRunStallWatchdogSmoke,
  withNeonRunStallWatchdog,
  type ICodexHarness,
  type ICodexHarnessInput,
  type ICodexHarnessResult,
  type INeonInFlightRunRegistry,
  type INeonRunStallScheduler,
  type INeonRunStallTurn,
  type INeonRunStallWatchdogConfig,
  type TAgentHarnessTurnState,
  type INeonGatewayShadowRun,
  type TCodexHarnessEvent,
  type TNeonRunStallStage
} from "../src/index.js";

const MIN = 60_000;
const config: INeonRunStallWatchdogConfig = {
  enabled: true,
  warnMs: 2 * MIN,
  abortMs: 6 * MIN,
  toolAbortMs: 15 * MIN
};
const INTERRUPTED_FINAL = "Codex app-server turn interrupted by local abort signal.";
// Assembled at runtime so no secret-shaped literal sits in the source.
const FAKE_TOKEN = ["sk", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");

describe("Neonika run stall watchdog", () => {
  it("reads thresholds and the kill switch from env", () => {
    assert.deepEqual(resolveNeonRunStallWatchdogConfig({}), config);
    assert.deepEqual(
      resolveNeonRunStallWatchdogConfig({
        NEON_RUN_STALL_WARN_MS: "1000",
        NEON_RUN_STALL_ABORT_MS: "5000",
        NEON_RUN_STALL_TOOL_ABORT_MS: "9000"
      }),
      { enabled: true, warnMs: 1_000, abortMs: 5_000, toolAbortMs: 9_000 }
    );
    // Garbage falls back; a tool window shorter than the turn window is raised.
    assert.deepEqual(
      resolveNeonRunStallWatchdogConfig({
        NEON_RUN_STALL_WARN_MS: "-5",
        NEON_RUN_STALL_ABORT_MS: "600000",
        NEON_RUN_STALL_TOOL_ABORT_MS: "1000"
      }),
      { enabled: true, warnMs: 2 * MIN, abortMs: 10 * MIN, toolAbortMs: 10 * MIN }
    );
    assert.equal(resolveNeonRunStallWatchdogConfig({ NEON_RUN_STALL_WATCHDOG: "off" }).enabled, false);
    assert.equal(resolveNeonRunStallWatchdogConfig({ NEON_RUN_STALL_WATCHDOG: "on" }).enabled, true);

    const harness = new ScriptedHarness([answer("ok")]);
    assert.equal(withNeonRunStallWatchdog(harness, { config: { ...config, enabled: false } }), harness);
  });

  it("decides warn and abort from idle time and open tools", () => {
    const decide = (idleMs: number, toolActive = false, warned = false) =>
      decideNeonRunStall({ idleMs, toolActive, warned, config });

    assert.equal(decide(2 * MIN - 1), "observe");
    assert.equal(decide(2 * MIN), "warn");
    assert.equal(decide(3 * MIN, false, true), "observe");
    assert.equal(decide(6 * MIN, false, true), "abort");
    assert.equal(decide(6 * MIN, true, true), "observe");
    assert.equal(decide(15 * MIN, true, true), "abort");
  });

  it("warns once after two quiet minutes and lets a Stop end the run without recovery", async () => {
    const env = createEnv();
    const harness = new ScriptedHarness([hang(env.registry), answer("must not run")]);
    const stop = new AbortController();
    const watched = withNeonRunStallWatchdog(harness, env.options());
    const pending = watched.run(env.input({ abortSignal: stop.signal }));
    await waitFor(() => harness.inputs.length === 1);

    await env.advance(2 * MIN - 1);
    assert.deepEqual(env.stages(), []);
    await env.advance(1);
    assert.deepEqual(env.stages(), ["warning"]);
    await env.advance(MIN);
    assert.deepEqual(env.stages(), ["warning"], "no second warning for the same quiet stretch");
    assert.match(env.logs.join("\n"), /run-stall-watchdog stage=warning attempt=turn run=run-stall-1 idleMs=120000 tool=false/u);

    stop.abort("neon_discord_stop");
    const result = await pending;

    assert.equal(result.cancelled, true);
    assert.equal(harness.inputs.length, 1);
    assert.equal(env.interrupts.length, 0);
    assert.equal(result.events.at(-1)?.kind, "final");
    assert.ok(result.events.some((event) => readNeonRunStallMarker(event)?.stage === "warning"));
  });

  it("never adds a second attempt to a single owner-scheduled quota continuation", async () => {
    const env = createEnv();
    const harness = new ScriptedHarness([hang(env.registry), answer("must not run")]);
    const pending = withNeonRunStallWatchdog(harness, env.options()).run({
      ...env.input(), requiredThreadId: "thread-1"
    });
    await waitFor(() => harness.inputs.length === 1);
    await env.advance(6 * MIN);
    const result = await pending;
    assert.equal(harness.inputs.length, 1);
    assert.equal(result.events.at(-1)?.kind, "failed");
  });

  it("interrupts after six quiet minutes and answers through exactly one recovery turn", async () => {
    const env = createEnv();
    const harness = new ScriptedHarness([hang(env.registry), answer("Fertig nach neuem Anlauf.")]);
    const watched = withNeonRunStallWatchdog(harness, env.options());
    const pending = watched.run(env.input());
    await waitFor(() => harness.inputs.length === 1);

    await env.advance(2 * MIN);
    await env.advance(4 * MIN);
    const result = await pending;

    assert.deepEqual(env.interrupts.map((record) => [record.turnId, record.state]), [["turn-1", "interrupting"]]);
    assert.equal(harness.inputs.length, 2);
    const recoveryInput = harness.inputs[1];
    assert.equal(recoveryInput?.prompt, NEON_RUN_STALL_RECOVERY_PROMPT);
    assert.equal(recoveryInput?.runId, "run-stall-1");
    assert.deepEqual(env.stages(), ["warning", "abort", "recovery-start"]);
    assert.equal(result.finalText, "Fertig nach neuem Anlauf.");
    assert.equal(result.cancelled, undefined);
    assert.equal(result.events.at(-1)?.kind, "final");
    assert.deepEqual(
      result.events.filter((event) => event.kind === "final").map((event) => event.kind === "final" ? event.text : ""),
      ["Fertig nach neuem Anlauf."],
      "the aborted turn leaves no final behind"
    );
    assert.ok(!env.forwarded.some((event) => event.kind === "final" && event.text === INTERRUPTED_FINAL));
    assert.match(env.logs.join("\n"), /stage=abort attempt=turn run=run-stall-1 idleMs=360000/u);
    assert.equal(env.scheduler.active, 0);
  });

  it("gives an open command or open reasoning fifteen minutes", async () => {
    const env = createEnv();
    const harness = new ScriptedHarness([
      hang(env.registry, [{ kind: "tool-start", toolName: "command", detail: "npm test" }]),
      answer("ok")
    ]);
    const pending = withNeonRunStallWatchdog(harness, env.options()).run(env.input());
    await waitFor(() => harness.inputs.length === 1);

    await env.advance(2 * MIN);
    await env.advance(7 * MIN);
    assert.deepEqual(env.stages(), ["warning"]);
    assert.match(env.logs.join("\n"), /tool=true/u);
    await env.advance(6 * MIN);
    assert.deepEqual(env.stages(), ["warning", "abort", "recovery-start"]);
    await pending;

    const reasoningEnv = createEnv();
    const thinking = new ScriptedHarness([
      hang(reasoningEnv.registry, [{ kind: "tool-start", toolName: "reasoning" }]),
      answer("ok")
    ]);
    const thinkingRun = withNeonRunStallWatchdog(thinking, reasoningEnv.options()).run(reasoningEnv.input());
    await waitFor(() => thinking.inputs.length === 1);
    await reasoningEnv.advance(6 * MIN);
    assert.deepEqual(reasoningEnv.stages(), ["warning"], "a long think without deltas is not killed at 6 min");
    await reasoningEnv.advance(9 * MIN);
    assert.deepEqual(reasoningEnv.stages(), ["warning", "abort", "recovery-start"]);
    await thinkingRun;
  });

  it("lets a Stop win over recovery and over the failed ending", async () => {
    // Stop lands in the same moment as the stall abort: no recovery turn.
    const env = createEnv();
    const stop = new AbortController();
    const harness = new ScriptedHarness([hang(env.registry), answer("must not run")]);
    const pending = withNeonRunStallWatchdog(harness, {
      ...env.options(),
      interruptRun: async () => {
        stop.abort("neon_discord_stop");
      }
    }).run(env.input({ abortSignal: stop.signal }));
    await waitFor(() => harness.inputs.length === 1);
    await env.advance(6 * MIN);
    const stopped = await pending;

    assert.equal(harness.inputs.length, 1);
    assert.equal(stopped.cancelled, true);
    assert.deepEqual(env.stages(), ["abort"]);

    // Stop during a hung recovery turn: cancelled, not failed.
    const recoveryEnv = createEnv();
    const recoveryStop = new AbortController();
    const twice = new ScriptedHarness([hang(recoveryEnv.registry), hang(recoveryEnv.registry)]);
    const recovering = withNeonRunStallWatchdog(twice, recoveryEnv.options())
      .run(recoveryEnv.input({ abortSignal: recoveryStop.signal }));
    await waitFor(() => twice.inputs.length === 1);
    await recoveryEnv.advance(6 * MIN);
    await waitFor(() => twice.inputs.length === 2);
    await recoveryEnv.advance(MIN);
    recoveryStop.abort("neon_discord_stop");
    const cancelled = await recovering;

    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.events.some((event) => event.kind === "failed"), false);
    assert.equal(cancelled.events.at(-1)?.kind, "final");
  });

  it("ends failed with no second recovery when the recovery turn hangs too", async () => {
    const env = createEnv();
    const harness = new ScriptedHarness([hang(env.registry), hang(env.registry), answer("must not run")]);
    const pending = withNeonRunStallWatchdog(harness, env.options()).run(env.input());
    await waitFor(() => harness.inputs.length === 1);

    await env.advance(6 * MIN);
    await waitFor(() => harness.inputs.length === 2);
    await env.advance(2 * MIN);
    await env.advance(4 * MIN);
    const result = await pending;

    assert.equal(harness.inputs.length, 2);
    assert.deepEqual(env.interrupts.map((record) => record.turnId), ["turn-1", "turn-2"]);
    assert.deepEqual(env.stages(), ["abort", "recovery-start", "recovery-warning", "recovery-abort"]);
    assert.equal(result.cancelled, undefined);
    assert.equal(result.finalText, NEON_RUN_STALL_RECOVERY_FAILED_MESSAGE);
    assert.deepEqual(result.events.at(-1), { kind: "failed", message: NEON_RUN_STALL_RECOVERY_FAILED_MESSAGE });
    assert.equal(result.events.filter((event) => event.kind === "final").length, 0);
  });

  it("resets the quiet clock on harness events and on registry activity", async () => {
    const env = createEnv();
    const harness = new ScriptedHarness([hang(env.registry), answer("ok")]);
    const pending = withNeonRunStallWatchdog(harness, env.options()).run(env.input());
    await waitFor(() => harness.inputs.length === 1);
    const live = harness.inputs[0];

    await env.advance(100_000);
    live?.onEvent?.({ kind: "tool-output", toolName: "codex-app-server", output: "noise", hideFromChannelProgress: true });
    await env.advance(100_000);
    assert.deepEqual(env.stages(), []);
    await env.advance(30_000);
    assert.deepEqual(env.stages(), ["warning"]);

    // Command output deltas only reach the registry, not the harness events.
    env.registry.recordActivity("run-stall-1");
    await env.advance(5_000);
    assert.deepEqual(env.stages(), ["warning", "resumed"]);

    await env.advance(6 * MIN - 5_001);
    assert.deepEqual(env.stages(), ["warning", "resumed", "warning"]);
    await env.advance(1);
    assert.deepEqual(env.stages(), ["warning", "resumed", "warning", "abort", "recovery-start"]);
    await pending;
  });

  it("leaves a finished run alone", async () => {
    const env = createEnv();
    const harness = new ScriptedHarness([answer("Moin.")]);
    const result = await withNeonRunStallWatchdog(harness, env.options()).run(env.input());

    assert.equal(env.scheduler.active, 0);
    await env.advance(60 * MIN);
    assert.deepEqual(env.stages(), []);
    assert.equal(harness.inputs.length, 1);
    assert.equal(result.finalText, "Moin.");
    assert.deepEqual(result.events.map((event) => event.kind), ["assistant-delta", "final"]);
  });

  it("names open mail and Discord steps as unknown in the recovery prompt", async () => {
    const env = createEnv();
    const harness = new ScriptedHarness([
      hang(env.registry, [
        { kind: "tool-start", toolName: "command", detail: "gmail draft create --thread reply" },
        { kind: "tool-start", toolName: "command", detail: "sendmail operator@example.org" },
        // Completes the later start: matching by detail, not by order.
        { kind: "tool-output", toolName: "command", output: "item.completed commandExecution", detail: "sendmail operator@example.org" },
        { kind: "tool-start", toolName: "command", detail: "curl -X POST https://discord.com/api/v10/channels/1/messages" },
        { kind: "tool-start", toolName: "command", detail: "ls deliverables" }
      ]),
      answer("ok")
    ]);
    const pending = withNeonRunStallWatchdog(harness, env.options()).run(env.input());
    await waitFor(() => harness.inputs.length === 1);
    await env.advance(15 * MIN);
    await pending;

    const prompt = harness.inputs[1]?.prompt ?? "";
    assert.ok(prompt.startsWith(NEON_RUN_STALL_RECOVERY_PROMPT));
    assert.match(prompt, /- Mail\/Entwurf \(gmail draft create --thread reply\): Ergebnis unbekannt, erst prüfen\./u);
    assert.match(prompt, /- Discord \(.+\): Ergebnis unbekannt, erst prüfen\./u);
    assert.doesNotMatch(prompt, /sendmail/u, "completed steps are not listed");
    assert.doesNotMatch(prompt, /ls deliverables/u, "local commands are not listed");
    assert.equal(buildNeonRunStallRecoveryPrompt([]), NEON_RUN_STALL_RECOVERY_PROMPT);
  });

  it("ends failed without a recovery turn when the interrupt fails or never settles", async () => {
    const env = createEnv();
    const harness = new ScriptedHarness([hang(env.registry), answer("must not run")]);
    const pending = withNeonRunStallWatchdog(harness, {
      ...env.options(),
      interruptRun: async () => {
        throw new Error(`app-server gone token=${FAKE_TOKEN}`);
      }
    }).run(env.input());
    await waitFor(() => harness.inputs.length === 1);
    await env.advance(6 * MIN);
    const failed = await pending;

    assert.equal(harness.inputs.length, 1);
    assert.deepEqual(failed.events.at(-1), { kind: "failed", message: NEON_RUN_STALL_INTERRUPT_FAILED_MESSAGE });
    assert.deepEqual(env.stages(), ["abort"]);
    assert.match(env.logs.join("\n"), /stage=interrupt-failed attempt=turn run=run-stall-1 reason=app-server gone/u);
    assert.doesNotMatch(env.logs.join("\n"), /abcdefghijklmnop/u);

    const slowEnv = createEnv();
    const slow = new ScriptedHarness([hang(slowEnv.registry), answer("must not run")]);
    const waiting = withNeonRunStallWatchdog(slow, {
      ...slowEnv.options(),
      interruptRun: () => new Promise<void>(() => undefined)
    }).run(slowEnv.input());
    await waitFor(() => slow.inputs.length === 1);
    await slowEnv.advance(6 * MIN);
    slowEnv.scheduler.fireTimeouts();
    const unsettled = await waiting;

    assert.equal(slow.inputs.length, 1);
    assert.equal(unsettled.finalText, NEON_RUN_STALL_INTERRUPT_FAILED_MESSAGE);
    assert.match(slowEnv.logs.join("\n"), /stage=interrupt-pending attempt=turn run=run-stall-1/u);
  });

  it("retries the original request when the turn never started", async () => {
    const env = createEnv();
    const harness = new ScriptedHarness([preTurnHang(), answer("Prospekt fertig.")]);
    const pending = withNeonRunStallWatchdog(harness, env.options()).run(env.input());
    await waitFor(() => harness.inputs.length === 1);
    await env.advance(6 * MIN);
    const result = await pending;

    assert.equal(env.interrupts.length, 0, "nothing tracked, nothing to interrupt");
    assert.equal(harness.inputs[1]?.prompt, "Baue das Prospekt.");
    assert.equal(result.finalText, "Prospekt fertig.");
  });

  it("interrupts by the harness-reported turn when the in-flight gate is off", async () => {
    const env = createEnv("disabled");
    const harness = new ScriptedHarness([
      reportedHang([
        { state: "preparing" },
        { state: "requested" },
        { state: "started", threadId: "thread-9", turnId: "turn-9" }
      ]),
      answer("Fertig.")
    ]);
    const pending = withNeonRunStallWatchdog(harness, env.options()).run(env.input());
    await waitFor(() => harness.inputs.length === 1);
    await env.advance(6 * MIN);
    const result = await pending;

    assert.equal(env.registry.snapshot().activeRuns, 0, "the gate stayed off");
    assert.deepEqual(env.interrupts.map((turn) => [turn.threadId, turn.turnId]), [["thread-9", "turn-9"]]);
    assert.equal(harness.inputs.length, 2);
    assert.ok(harness.inputs[1]?.prompt.startsWith(NEON_RUN_STALL_RECOVERY_PROMPT));
    assert.equal(result.finalText, "Fertig.");
  });

  it("never starts a second turn after turn/start without a confirmed interrupt", async () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly states: readonly TAgentHarnessTurnState[];
      readonly interruptRun?: () => Promise<void>;
      readonly withoutInterrupt?: true;
      readonly expectedInterrupts: number;
    }> = [
      {
        name: "interrupt rejected",
        states: [{ state: "preparing" }, { state: "requested" }, { state: "started", threadId: "thread-1", turnId: "turn-1" }],
        interruptRun: async () => {
          throw new Error("turn/interrupt failed");
        },
        expectedInterrupts: 0
      },
      {
        name: "hung inside turn/start, no ids yet",
        states: [{ state: "preparing" }, { state: "requested" }],
        expectedInterrupts: 0
      },
      {
        name: "harness reports nothing",
        states: [],
        expectedInterrupts: 0
      },
      {
        name: "no interrupt transport configured",
        states: [{ state: "preparing" }, { state: "requested" }, { state: "started", threadId: "thread-1", turnId: "turn-1" }],
        withoutInterrupt: true,
        expectedInterrupts: 0
      }
    ];

    for (const testCase of cases) {
      const env = createEnv("disabled");
      const harness = new ScriptedHarness([reportedHang(testCase.states), answer("must not run")]);
      const { interruptRun: defaultInterrupt, ...baseOptions } = env.options();
      const options = testCase.withoutInterrupt
        ? baseOptions
        : { ...baseOptions, interruptRun: testCase.interruptRun ?? defaultInterrupt };
      const pending = withNeonRunStallWatchdog(harness, options).run(env.input());
      await waitFor(() => harness.inputs.length === 1);
      await env.advance(6 * MIN);
      const result = await pending;

      assert.equal(harness.inputs.length, 1, `${testCase.name}: no second turn`);
      assert.equal(result.finalText, NEON_RUN_STALL_INTERRUPT_FAILED_MESSAGE, testCase.name);
      assert.equal(result.events.at(-1)?.kind, "failed", testCase.name);
      assert.equal(env.interrupts.length, testCase.expectedInterrupts, testCase.name);
      assert.deepEqual(env.stages(), ["abort"], testCase.name);
    }
  });

  it("keeps a turn alive on harness liveness alone when the in-flight gate is off", async () => {
    const env = createEnv("disabled");
    const stop = new AbortController();
    const harness = new ScriptedHarness([
      reportedHang([{ state: "preparing" }, { state: "requested" }, { state: "started", threadId: "thread-1", turnId: "turn-1" }]),
      answer("must not run")
    ]);
    const pending = withNeonRunStallWatchdog(harness, env.options()).run(env.input({ abortSignal: stop.signal }));
    await waitFor(() => harness.inputs.length === 1);
    const live = harness.inputs[0];

    // A command streams output once a minute for ten minutes: no harness events,
    // no registry record, only onActivity.
    for (let minute = 0; minute < 10; minute += 1) {
      await env.advance(MIN);
      live?.onActivity?.();
    }
    assert.deepEqual(env.stages(), []);
    assert.equal(env.registry.snapshot().activeRuns, 0);

    stop.abort("neon_discord_stop");
    const result = await pending;
    assert.equal(result.cancelled, true);
    assert.equal(harness.inputs.length, 1);
    assert.equal(env.interrupts.length, 0);
  });

  it("returns the real answer when the turn completes in the moment of the abort", async () => {
    const env = createEnv("disabled");
    const harness = new ScriptedHarness([
      async (input) => {
        input.onTurnState?.({ state: "started", threadId: "thread-1", turnId: "turn-1" });
        await new Promise<void>((resolve) => {
          input.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        const events: TCodexHarnessEvent[] = [
          { kind: "assistant-delta", text: "Echte Antwort." },
          { kind: "final", text: "Echte Antwort." }
        ];
        return { sessionKey: "session-1", memoryState: input.memory.state, events, finalText: "Echte Antwort." };
      },
      answer("must not run")
    ]);
    const pending = withNeonRunStallWatchdog(harness, {
      ...env.options(),
      interruptRun: async () => {
        throw new Error("turn already completed");
      }
    }).run(env.input());
    await waitFor(() => harness.inputs.length === 1);
    await env.advance(6 * MIN);
    const result = await pending;

    assert.equal(harness.inputs.length, 1, "no recovery turn");
    assert.equal(result.finalText, "Echte Antwort.");
    assert.equal(result.cancelled, undefined);
    assert.deepEqual(result.events.at(-1), { kind: "final", text: "Echte Antwort." });
    assert.equal(result.events.some((event) => event.kind === "failed"), false);
    assert.ok(result.events.some((event) => readNeonRunStallMarker(event)?.stage === "abort"));
  });

  it("delivers exactly one reply through the Discord tap after a stalled turn", async () => {
    const recovered = await runNeonRunStallWatchdogSmoke();
    assert.deepEqual(evaluateNeonRunStallWatchdogSmoke(recovered, false), []);
    assert.equal(recovered.deliveries.length, 1);
    assert.equal(recovered.cardPosts, 1, "warning and restart edit the card, they never post");
    assert.doesNotMatch(recovered.deliveries.join("\n"), /interrupted/u);

    const hung = await runNeonRunStallWatchdogSmoke({ recoveryHangs: true });
    assert.deepEqual(evaluateNeonRunStallWatchdogSmoke(hung, true), []);
    assert.equal(hung.harnessTurns, 2);
    assert.equal(hung.recoveryCardsStarted, 1);
  });
});

type TScriptStep = (input: ICodexHarnessInput, turn: number) => Promise<ICodexHarnessResult>;

class ScriptedHarness implements ICodexHarness {
  readonly id = "codex-app-server" as const;
  readonly inputs: ICodexHarnessInput[] = [];

  constructor(private readonly steps: readonly TScriptStep[]) {}

  async run(input: ICodexHarnessInput): Promise<ICodexHarnessResult> {
    this.inputs.push(input);
    const step = this.steps[this.inputs.length - 1];
    if (!step) {
      throw new Error(`no scripted step for turn ${this.inputs.length}`);
    }
    return await step(input, this.inputs.length);
  }
}

function hang(registry: INeonInFlightRunRegistry, startEvents: readonly TCodexHarnessEvent[] = []): TScriptStep {
  return async (input, turn) => {
    const runId = input.runId ?? "run";
    registry.onRunStart({
      runId,
      threadId: "thread-1",
      turnId: `turn-${turn}`,
      sessionKey: "session-1",
      agentId: "chaty",
      channel: "discord"
    });
    try {
      for (const event of startEvents) {
        input.onEvent?.(event);
      }
      await new Promise<void>((resolve) => {
        if (input.abortSignal?.aborted) {
          resolve();
          return;
        }
        input.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
      });
      const final: TCodexHarnessEvent = { kind: "final", text: INTERRUPTED_FINAL };
      input.onEvent?.(final);
      return {
        sessionKey: "session-1",
        memoryState: input.memory.state,
        events: [...startEvents, final],
        finalText: INTERRUPTED_FINAL,
        cancelled: true
      };
    } finally {
      registry.onRunEnd(runId);
    }
  };
}

function preTurnHang(): TScriptStep {
  return async (input) => {
    input.onTurnState?.({ state: "preparing" });
    input.onEvent?.({ kind: "tool-output", toolName: "codex-app-server", output: "thread.started thread-1", hideFromChannelProgress: true });
    await new Promise<void>((resolve) => {
      input.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
    });
    return {
      sessionKey: "session-1",
      memoryState: input.memory.state,
      events: [{ kind: "final", text: INTERRUPTED_FINAL }],
      finalText: INTERRUPTED_FINAL,
      cancelled: true
    };
  };
}

function reportedHang(states: readonly TAgentHarnessTurnState[]): TScriptStep {
  return async (input) => {
    for (const state of states) {
      input.onTurnState?.(state);
    }
    await new Promise<void>((resolve) => {
      input.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
    });
    return {
      sessionKey: "session-1",
      memoryState: input.memory.state,
      events: [{ kind: "final", text: INTERRUPTED_FINAL }],
      finalText: INTERRUPTED_FINAL,
      cancelled: true
    };
  };
}

function answer(text: string): TScriptStep {
  return async (input) => {
    const events: TCodexHarnessEvent[] = [
      { kind: "assistant-delta", text },
      { kind: "final", text }
    ];
    for (const event of events) {
      input.onEvent?.(event);
    }
    return { sessionKey: "session-1", memoryState: input.memory.state, events, finalText: text };
  };
}

class ManualScheduler implements INeonRunStallScheduler {
  private readonly intervals = new Set<() => void>();

  get active(): number {
    return this.intervals.size;
  }

  every(callback: () => void): () => void {
    this.intervals.add(callback);
    return () => {
      this.intervals.delete(callback);
    };
  }

  private readonly timeouts = new Set<() => void>();

  after(callback: () => void): () => void {
    this.timeouts.add(callback);
    return () => {
      this.timeouts.delete(callback);
    };
  }

  fireTimeouts(): void {
    for (const callback of [...this.timeouts]) {
      this.timeouts.delete(callback);
      callback();
    }
  }

  tick(): void {
    for (const callback of [...this.intervals]) {
      callback();
    }
  }
}

function createEnv(lifecycleGate: "enabled" | "disabled" = "enabled") {
  // Anchored to the real clock: the registry stamps ISO times from this source.
  const clock = { nowMs: Date.now() };
  const scheduler = new ManualScheduler();
  const registry = createNeonInFlightRunRegistry({
    gate: resolveNeonInFlightRunGate(
      lifecycleGate === "enabled" ? { NEON_LIVE_RUN_LIFECYCLE_ENABLED: "ready" } : {}
    ),
    now: () => new Date(clock.nowMs)
  });
  const forwarded: TCodexHarnessEvent[] = [];
  const interrupts: Array<INeonRunStallTurn & { readonly state: string | undefined }> = [];
  const logs: string[] = [];

  return {
    registry,
    scheduler,
    forwarded,
    interrupts,
    logs,
    options() {
      return {
        config,
        inFlightRuns: registry,
        interruptRun: async (turn: INeonRunStallTurn) => {
          interrupts.push({ ...turn, state: registry.snapshot().running.find((entry) => entry.turnId === turn.turnId)?.state });
        },
        now: () => clock.nowMs,
        scheduler,
        log: (line: string) => logs.push(line)
      };
    },
    input(overrides: Partial<ICodexHarnessInput> = {}): ICodexHarnessInput {
      return {
        runId: "run-stall-1",
        prompt: "Baue das Prospekt.",
        binding: {
          channel: "discord",
          accountId: "default",
          channelId: "channel-1",
          agentId: "chaty",
          workspaceRoot: "/tmp/neonika-stall",
          mode: "read-only"
        },
        memory: { state: "skipped", hitCount: 0, note: "stall test" },
        onEvent: (event) => forwarded.push(event),
        ...overrides
      };
    },
    stages(): TNeonRunStallStage[] {
      return forwarded.flatMap((event) => {
        const marker = readNeonRunStallMarker(event);
        return marker ? [marker.stage] : [];
      });
    },
    async advance(ms: number): Promise<void> {
      clock.nowMs += ms;
      scheduler.tick();
      await drain();
    }
  };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (condition()) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("condition not reached");
}

async function drain(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe("Slack tap harness", () => {
  it("runs Codex under the stall watchdog and the dry harness as it is", async () => {
    const env = createEnv();
    const codex = new ScriptedHarness([hang(env.registry), answer("Fertig nach neuem Anlauf.")]);
    const dry = new ScriptedHarness([answer("dry")]);
    const factories = { createDryHarness: () => dry, createCodexHarness: () => codex, watchdog: env.options() };

    assert.equal(createNeonSlackTapHarness({ harnessMode: "dry", ...factories }), dry);

    const watched = createNeonSlackTapHarness({ harnessMode: "codex", ...factories });
    const pending = watched.run(env.input());
    await waitFor(() => codex.inputs.length === 1);
    await env.advance(2 * MIN);
    await env.advance(4 * MIN);
    const result = await pending;

    assert.deepEqual(env.stages(), ["warning", "abort", "recovery-start"]);
    assert.equal(result.finalText, "Fertig nach neuem Anlauf.");
  });
});

describe("Watchdog markers in Mission Control", () => {
  it("keep out of the activity, chat and replay views", async () => {
    const root = await mkdtemp(join(tmpdir(), "neonika-stall-views-"));
    try {
      const at = new Date().toISOString();
      const run: INeonGatewayShadowRun = {
        runId: "run-stall-views",
        mode: "shadow",
        status: "completed",
        request: {
          channel: "discord",
          accountId: "default",
          guildId: "900000000000000001",
          channelId: "900000000000000002",
          messageId: "900000000000000003",
          userId: "900000000000000004",
          userDisplayName: "Operator",
          agentId: "chaty",
          workspaceRoot: root,
          mode: "read-only",
          contentPreview: "Baue das Release.",
          receivedAt: at
        },
        harnessId: "codex-app-server",
        harnessSessionKey: "discord:stall-views",
        memoryState: "skipped",
        events: [
          createNeonRunStallMarkerEvent({ stage: "warning", idleMs: 2 * MIN }),
          { kind: "tool-output", toolName: "command", output: "ok" },
          { kind: "final", text: "Fertig." }
        ],
        finalText: "Fertig.",
        delivery: { state: "suppressed", targetChannel: "discord", targetChannelId: "900000000000000002", reason: "shadow-mode", finalText: "" },
        startedAt: at,
        completedAt: at
      };
      await writeNeonGatewayRunLatest(root, run);

      const views = [
        await createNeonActivitySnapshot(root),
        await createNeonChatSnapshot(root),
        await createNeonReplaySnapshot(root, { runId: run.runId })
      ];
      for (const view of views) {
        const serialized = JSON.stringify(view);
        assert.ok(serialized.includes("command"), serialized.slice(0, 200));
        assert.ok(!serialized.includes("stall-watchdog"), serialized.slice(0, 400));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
