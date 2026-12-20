// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { redactText } from "../harness/redaction.js";
import { deriveCodexSessionKey } from "../harness/sessionKey.js";
import type {
  ICodexHarness,
  ICodexHarnessInput,
  ICodexHarnessResult,
  TAgentHarnessTurnState,
  TCodexHarnessEvent
} from "../harness/types.js";
import { truncateUtf16Safe } from "../text/utf16Safe.js";
import type { INeonInFlightRunRecord, INeonInFlightRunRegistry } from "./inFlightRunRegistry.js";

/**
 * Stall watchdog for agent runs. Thresholds follow OpenClaw
 * `src/sessions/session-controller.watchdog-state.ts` (warning after 2 min
 * without progress, quiet tools tolerated for 15 min); the single recovery
 * turn over the same session follows `src/auto-reply/reply/stalled-turn-recovery.ts`.
 * Rebuilt for Neonika as an `ICodexHarness` decorator:
 *
 * - Activity is every harness event, every `onActivity` call (streamed
 *   reasoning, command output) and, when its gate is set, the in-flight
 *   registry's `lastActivityAt`.
 * - The warning and the restart reach the progress card as hidden
 *   `tool-output` markers (`toolName: "stall-watchdog"`); nothing is posted.
 * - Both turns live inside one `run()` call, so the gateway still persists one
 *   run with one final text and the channel renders exactly one reply.
 * - An abort from outside (Stop, shutdown, queue cancellation) always wins:
 *   no recovery turn follows it.
 * - A recovery turn only starts once the stalled turn is confirmed interrupted
 *   by its own ids, which the harness reports through `onTurnState`; the
 *   in-flight registry is only a fallback and is off unless its gate is set.
 *   Without a confirmed interrupt the run ends failed instead of letting two
 *   turns work in one thread.
 * - Only a harness that reported "preparing" and nothing later provably hung
 *   before the model saw the request; that request is sent again unchanged.
 */

export const NEON_RUN_STALL_WARN_MS = 2 * 60_000;
export const NEON_RUN_STALL_ABORT_MS = 6 * 60_000;
export const NEON_RUN_STALL_TOOL_ABORT_MS = 15 * 60_000;
export const NEON_RUN_STALL_WATCHDOG_TOOL_NAME = "stall-watchdog";
export const NEON_RUN_STALL_RECOVERY_PROMPT =
  "Der vorige Lauf hing ohne Aktivität und wurde abgebrochen. Prüfe den Stand der Arbeit (Dateien, Entwürfe) und mache dort weiter, wo es sinnvoll ist. Wiederhole keine Aktionen mit Außenwirkung, deren Ergebnis unklar ist.";
export const NEON_RUN_STALL_INTERRUPT_FAILED_MESSAGE =
  "Der Lauf hing ohne Aktivität und ließ sich nicht sauber abbrechen.";
export const NEON_RUN_STALL_RECOVERY_FAILED_MESSAGE =
  "Der Lauf hing auch nach einem neuen Anlauf ohne Aktivität und wurde abgebrochen.";

const DEFAULT_CHECK_INTERVAL_MS = 5_000;
const DEFAULT_INTERRUPT_SETTLE_MS = 15_000;
const MAX_LISTED_EXTERNAL_ACTIONS = 5;
const MAX_EXTERNAL_ACTION_DETAIL_CHARS = 120;
const STALL_ABORT_REASON = "neon_run_stall";
const OFF_VALUES = new Set(["off", "0", "false", "no", "disabled"]);

export interface INeonRunStallWatchdogConfig {
  readonly enabled: boolean;
  readonly warnMs: number;
  readonly abortMs: number;
  readonly toolAbortMs: number;
}

export type TNeonRunStallDecision = "observe" | "warn" | "abort";

export type TNeonRunStallStage =
  | "warning"
  | "resumed"
  | "abort"
  | "recovery-start"
  | "recovery-warning"
  | "recovery-abort";

export interface INeonRunStallMarker {
  readonly stage: TNeonRunStallStage;
  readonly idleMs: number;
}

/** The ids a protocol-level interrupt needs (Codex `turn/interrupt`). */
export interface INeonRunStallTurn {
  readonly threadId: string;
  readonly turnId: string;
}

export interface INeonRunExternalAction {
  readonly label: string;
  readonly detail: string;
}

/** Repeating and one-shot timers; returns cancel functions so tests can drive ticks by hand. */
export interface INeonRunStallScheduler {
  every(callback: () => void, intervalMs: number): () => void;
  after(callback: () => void, delayMs: number): () => void;
}

export interface INeonRunStallWatchdogOptions {
  readonly config: INeonRunStallWatchdogConfig;
  /** Second activity source and interrupt fallback; only filled when its gate is set. */
  readonly inFlightRuns?: Pick<INeonInFlightRunRegistry, "snapshot" | "markInterrupting">;
  /** Protocol-level interrupt that resolves once the runtime accepted it. Local abort always follows. */
  readonly interruptRun?: (turn: INeonRunStallTurn) => Promise<void>;
  readonly now?: () => number;
  readonly scheduler?: INeonRunStallScheduler;
  readonly checkIntervalMs?: number;
  readonly interruptSettleMs?: number;
  readonly log?: (line: string) => void;
}

type TNeonRunStallAttempt = "turn" | "recovery";
/** none: no turn ids to interrupt; pending: did not settle in time. */
type TNeonRunStallInterruptOutcome = "none" | "confirmed" | "failed" | "pending";
type TNeonRunStallTurnPhase = "unknown" | TAgentHarnessTurnState["state"];

type TWatchedAttempt =
  | {
      readonly stalled: false;
      readonly result: ICodexHarnessResult;
      readonly markers: readonly TCodexHarnessEvent[];
    }
  | {
      readonly stalled: true;
      /** Absent when the harness threw after the stall abort. */
      readonly result?: ICodexHarnessResult;
      readonly markers: readonly TCodexHarnessEvent[];
      readonly abortIdleMs: number;
      readonly unresolvedExternalActions: readonly INeonRunExternalAction[];
      readonly interrupt: TNeonRunStallInterruptOutcome;
      /** False only when the harness reported "preparing" and nothing after it. */
      readonly modelReached: boolean;
    };

const defaultScheduler: INeonRunStallScheduler = {
  every(callback, intervalMs) {
    const handle = setInterval(callback, intervalMs);
    handle.unref();
    return () => clearInterval(handle);
  },
  after(callback, delayMs) {
    const handle = setTimeout(callback, delayMs);
    handle.unref();
    return () => clearTimeout(handle);
  }
};

export function resolveNeonRunStallWatchdogConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): INeonRunStallWatchdogConfig {
  const switchValue = env["NEON_RUN_STALL_WATCHDOG"]?.trim().toLowerCase();
  const abortMs = readPositiveMs(env["NEON_RUN_STALL_ABORT_MS"], NEON_RUN_STALL_ABORT_MS);

  return {
    enabled: !(switchValue !== undefined && OFF_VALUES.has(switchValue)),
    warnMs: readPositiveMs(env["NEON_RUN_STALL_WARN_MS"], NEON_RUN_STALL_WARN_MS),
    abortMs,
    // A quiet tool never gets less time than a quiet turn.
    toolAbortMs: Math.max(abortMs, readPositiveMs(env["NEON_RUN_STALL_TOOL_ABORT_MS"], NEON_RUN_STALL_TOOL_ABORT_MS))
  };
}

export function decideNeonRunStall(input: {
  readonly idleMs: number;
  readonly toolActive: boolean;
  readonly warned: boolean;
  readonly config: INeonRunStallWatchdogConfig;
}): TNeonRunStallDecision {
  const abortAfterMs = input.toolActive ? input.config.toolAbortMs : input.config.abortMs;
  if (input.idleMs >= abortAfterMs) {
    return "abort";
  }
  return !input.warned && input.idleMs >= input.config.warnMs ? "warn" : "observe";
}

export function createNeonRunStallMarkerEvent(marker: INeonRunStallMarker): TCodexHarnessEvent {
  return {
    kind: "tool-output",
    toolName: NEON_RUN_STALL_WATCHDOG_TOOL_NAME,
    output: `${marker.stage} idleMs=${Math.max(0, Math.round(marker.idleMs))}`,
    hideFromChannelProgress: true
  };
}

const MARKER_PATTERN =
  /^(warning|resumed|abort|recovery-start|recovery-warning|recovery-abort) idleMs=(\d+)$/u;

export function readNeonRunStallMarker(event: TCodexHarnessEvent): INeonRunStallMarker | undefined {
  if (event.kind !== "tool-output" || event.toolName !== NEON_RUN_STALL_WATCHDOG_TOOL_NAME) {
    return undefined;
  }
  const match = MARKER_PATTERN.exec(event.output);
  const stage = match?.[1];
  const idleMs = Number(match?.[2]);
  if (!isStallStage(stage) || !Number.isFinite(idleMs)) {
    return undefined;
  }
  return { stage, idleMs };
}

/**
 * Names an external-effect step (mail/draft, CRM write, Discord post) from its
 * leak-safe tool label. Codex details are pre-redacted command lines or
 * `server/tool`; Claude passes MCP tool names verbatim.
 */
export function classifyNeonRunExternalAction(event: TCodexHarnessEvent): INeonRunExternalAction | undefined {
  if (event.kind !== "tool-start") {
    return undefined;
  }
  const text = `${event.toolName} ${event.detail ?? ""}`;
  const label = resolveExternalActionLabel(text);
  if (!label) {
    return undefined;
  }
  return {
    label,
    detail: truncateUtf16Safe(redactText(event.detail ?? event.toolName).replace(/\s+/gu, " ").trim(), MAX_EXTERNAL_ACTION_DETAIL_CHARS)
  };
}

export function buildNeonRunStallRecoveryPrompt(actions: readonly INeonRunExternalAction[]): string {
  if (actions.length === 0) {
    return NEON_RUN_STALL_RECOVERY_PROMPT;
  }
  return [
    NEON_RUN_STALL_RECOVERY_PROMPT,
    "",
    "Beim Abbruch noch offen:",
    ...actions
      .slice(0, MAX_LISTED_EXTERNAL_ACTIONS)
      .map((action) => `- ${action.label} (${action.detail}): Ergebnis unbekannt, erst prüfen.`)
  ].join("\n");
}

export function withNeonRunStallWatchdog(
  harness: ICodexHarness,
  options: INeonRunStallWatchdogOptions
): ICodexHarness {
  if (!options.config.enabled) {
    return harness;
  }
  return {
    ...harness,
    run: async (input) => await runWatchedHarnessTurn(harness, options, input)
  };
}

async function runWatchedHarnessTurn(
  harness: ICodexHarness,
  options: INeonRunStallWatchdogOptions,
  input: ICodexHarnessInput
): Promise<ICodexHarnessResult> {
  const first = await runWatchedAttempt(harness, options, input, "turn");
  if (!first.stalled) {
    return withAttemptMarkers(first.result, first.markers);
  }
  // The turn finished on its own in the moment of the abort: that is the answer.
  if (first.result && isCompletedAnswer(first.result)) {
    return withAttemptMarkers(first.result, first.markers);
  }

  if (input.abortSignal?.aborted) {
    return first.result
      ? withAttemptMarkers(first.result, first.markers)
      : createStoppedResult(input, first.markers);
  }

  const firstEvents = [...stripAbortedTerminal(first.result?.events ?? []), ...first.markers];
  const retryRequest = first.interrupt === "none" && !first.modelReached;
  if (first.interrupt !== "confirmed" && !retryRequest) {
    // The stalled turn may still be running in the thread (interrupt failed,
    // still pending, or no ids to send it to); a second turn there could repeat
    // mails, drafts or posts. The failed run hands over to the recovery card.
    return createStalledFailure(input, NEON_RUN_STALL_INTERRUPT_FAILED_MESSAGE, firstEvents, first.result);
  }

  const recoveryStart = createNeonRunStallMarkerEvent({ stage: "recovery-start", idleMs: first.abortIdleMs });
  input.onEvent?.(recoveryStart);
  logStage(options, input.runId, "recovery-start", "recovery", first.abortIdleMs, false);

  // A request the model never saw goes out again unchanged; an interrupted
  // turn is continued from the thread with the recovery prompt.
  const second = await runWatchedAttempt(
    harness,
    options,
    retryRequest
      ? input
      : { ...input, prompt: buildNeonRunStallRecoveryPrompt(first.unresolvedExternalActions) },
    "recovery"
  );
  const lead = [...firstEvents, recoveryStart];
  const afterLead = (result: ICodexHarnessResult): ICodexHarnessResult => ({
    ...result,
    events: [...lead, ...insertBeforeTerminal(result.events, second.markers)]
  });

  if (!second.stalled) {
    return afterLead(second.result);
  }
  if (second.result && (isCompletedAnswer(second.result) || input.abortSignal?.aborted)) {
    return afterLead(second.result);
  }
  if (input.abortSignal?.aborted) {
    return createStoppedResult(input, [...lead, ...second.markers]);
  }
  // No second recovery: the failed run hands over to the recovery card.
  return createStalledFailure(input, NEON_RUN_STALL_RECOVERY_FAILED_MESSAGE, [
    ...lead,
    ...stripAbortedTerminal(second.result?.events ?? []),
    ...second.markers
  ], second.result ?? first.result);
}

async function runWatchedAttempt(
  harness: ICodexHarness,
  options: INeonRunStallWatchdogOptions,
  input: ICodexHarnessInput,
  attempt: TNeonRunStallAttempt
): Promise<TWatchedAttempt> {
  const now = options.now ?? Date.now;
  const scheduler = options.scheduler ?? defaultScheduler;
  const controller = new AbortController();
  const signal = input.abortSignal ? AbortSignal.any([input.abortSignal, controller.signal]) : controller.signal;
  const tools = createOpenToolTracker();
  const markers: TCodexHarnessEvent[] = [];
  let lastActivityAtMs = now();
  let warnedAtActivityMs: number | undefined;
  let stalled = false;
  let settled = false;
  let abortIdleMs = 0;
  let unresolvedExternalActions: readonly INeonRunExternalAction[] = [];
  let interruptDone: Promise<TNeonRunStallInterruptOutcome> = Promise.resolve("none");
  // Mutated from the harness callback; a holder keeps TS from narrowing it away.
  const reported: { phase: TNeonRunStallTurnPhase; turn?: INeonRunStallTurn } = { phase: "unknown" };

  const findRecord = (): INeonInFlightRunRecord | undefined =>
    input.runId ? options.inFlightRuns?.snapshot().running.find((entry) => entry.runId === input.runId) : undefined;
  const onTurnState = (turn: TAgentHarnessTurnState): void => {
    if (!stalled) {
      if (turn.state === "started") {
        reported.turn = { threadId: turn.threadId, turnId: turn.turnId };
        reported.phase = "started";
      } else if (turn.state === "requested" && reported.phase !== "started") {
        reported.phase = "requested";
      } else if (turn.state === "preparing" && reported.phase === "unknown") {
        reported.phase = "preparing";
      }
    }
    input.onTurnState?.(turn);
  };
  const onActivity = (): void => {
    if (!stalled) {
      lastActivityAtMs = now();
      resumeIfActive();
    }
    input.onActivity?.();
  };
  const effectiveLastActivityMs = (): number => {
    const recordMs = Date.parse(findRecord()?.lastActivityAt ?? "");
    return Number.isFinite(recordMs) ? Math.max(lastActivityAtMs, recordMs) : lastActivityAtMs;
  };
  const emitMarker = (stage: TNeonRunStallStage, idleMs: number): void => {
    const event = createNeonRunStallMarkerEvent({ stage, idleMs });
    markers.push(event);
    input.onEvent?.(event);
    logStage(options, input.runId, stage, attempt, idleMs, tools.hasOpenTool());
  };
  const resumeIfActive = (): void => {
    if (warnedAtActivityMs !== undefined && effectiveLastActivityMs() > warnedAtActivityMs) {
      warnedAtActivityMs = undefined;
      emitMarker("resumed", 0);
    }
  };
  const interruptTrackedTurn = async (): Promise<TNeonRunStallInterruptOutcome> => {
    const record = findRecord();
    if (record) {
      options.inFlightRuns?.markInterrupting(record.runId);
    }
    // The harness's own report needs no gate; the registry record is the fallback.
    const turn = reported.turn ?? (record ? { threadId: record.threadId, turnId: record.turnId } : undefined);
    if (!turn || !options.interruptRun) {
      return "none";
    }
    try {
      await options.interruptRun(turn);
      return "confirmed";
    } catch (error) {
      // Redact first: a token cut in half by truncation no longer matches.
      const reason = truncateUtf16Safe(
        redactText(error instanceof Error ? error.message : "unknown error").replace(/\s+/gu, " "),
        160
      );
      writeLog(options, `run-stall-watchdog stage=interrupt-failed attempt=${attempt} run=${redactText(input.runId ?? "none")} reason=${reason}`);
      return "failed";
    }
  };
  const tick = (): void => {
    if (settled || stalled) {
      return;
    }
    resumeIfActive();
    const lastMs = effectiveLastActivityMs();
    const idleMs = Math.max(0, now() - lastMs);
    const decision = decideNeonRunStall({
      idleMs,
      toolActive: tools.hasOpenTool(),
      warned: warnedAtActivityMs !== undefined,
      config: options.config
    });
    if (decision === "warn") {
      warnedAtActivityMs = lastMs;
      emitMarker(attempt === "turn" ? "warning" : "recovery-warning", idleMs);
      return;
    }
    if (decision === "abort") {
      stalled = true;
      abortIdleMs = idleMs;
      unresolvedExternalActions = tools.openExternalActions();
      emitMarker(attempt === "turn" ? "abort" : "recovery-abort", idleMs);
      // Reads the record before the local abort ends the turn and drops it.
      interruptDone = interruptTrackedTurn();
      controller.abort(STALL_ABORT_REASON);
    }
  };
  const onEvent = (event: TCodexHarnessEvent): void => {
    if (stalled) {
      // The dying turn's own "interrupted" final is an artifact of the abort.
      if (event.kind !== "final" && event.kind !== "failed") {
        input.onEvent?.(event);
      }
      return;
    }
    lastActivityAtMs = now();
    tools.observe(event);
    resumeIfActive();
    input.onEvent?.(event);
  };

  const cancelTicker = scheduler.every(tick, options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS);
  let result: ICodexHarnessResult | undefined;
  try {
    result = await harness.run({ ...input, abortSignal: signal, onEvent, onTurnState, onActivity });
  } catch (error) {
    if (!stalled) {
      throw error;
    }
  } finally {
    settled = true;
    cancelTicker();
  }

  if (!stalled && result) {
    return { stalled: false, result, markers };
  }

  const interrupt = await settleWithin(interruptDone, options.interruptSettleMs ?? DEFAULT_INTERRUPT_SETTLE_MS, scheduler);
  if (interrupt === "pending") {
    writeLog(options, `run-stall-watchdog stage=interrupt-pending attempt=${attempt} run=${redactText(input.runId ?? "none")}`);
  }
  return {
    stalled: true,
    ...(result ? { result } : {}),
    markers,
    abortIdleMs,
    unresolvedExternalActions,
    interrupt,
    // "unknown": a harness without reports may have reached the model.
    modelReached: reported.phase !== "preparing"
  };
}

function createOpenToolTracker(): {
  observe(event: TCodexHarnessEvent): void;
  hasOpenTool(): boolean;
  openExternalActions(): readonly INeonRunExternalAction[];
} {
  const open = new Map<string, TCodexHarnessEvent[]>();

  return {
    observe(event) {
      if (event.kind === "final") {
        open.clear();
        return;
      }
      if (event.kind !== "tool-start" && event.kind !== "tool-output") {
        return;
      }
      const key = event.toolCallId ?? event.toolName;
      if (event.kind === "tool-start") {
        open.set(key, [...(open.get(key) ?? []), event]);
        return;
      }
      const started = open.get(key);
      if (!started) {
        return;
      }
      // Codex items carry no call id, but start and completion share the
      // same detail (command line, server/tool); fall back to the oldest start.
      const matched = started.findIndex((start) => start.kind === "tool-start" && start.detail === event.detail);
      const remaining = started.filter((_start, index) => index !== (matched >= 0 ? matched : 0));
      if (remaining.length === 0) {
        open.delete(key);
      } else {
        open.set(key, remaining);
      }
    },
    // Open reasoning counts too: without summary deltas a long think is as
    // quiet as a long command, and killing it after 6 min loses real work.
    hasOpenTool() {
      for (const events of open.values()) {
        if (events.length > 0) {
          return true;
        }
      }
      return false;
    },
    openExternalActions() {
      const actions: INeonRunExternalAction[] = [];
      const seen = new Set<string>();
      for (const events of open.values()) {
        for (const event of events) {
          const action = classifyNeonRunExternalAction(event);
          const key = action ? `${action.label}|${action.detail}` : "";
          if (action && !seen.has(key)) {
            seen.add(key);
            actions.push(action);
          }
        }
      }
      return actions;
    }
  };
}

function resolveExternalActionLabel(text: string): string | undefined {
  const crmTools = text.match(/crm_[a-z_]+/giu) ?? [];
  if (crmTools.some((tool) => !/^crm_(get|list|search|pipeline)/iu.test(tool))) {
    return "CRM";
  }
  if (/gmail[\s/_.:-]*(send|draft|reply|forward)|\b(send|create)[_-]?(mail|email|draft)\b|sendmail|\bsmtp\b/iu.test(text)) {
    return "Mail/Entwurf";
  }
  if (/discord(app)?\.com\/api|discord[\s/_.:-]*(send|post|message|webhook|reply)|\/webhooks\/\d+/iu.test(text)) {
    return "Discord";
  }
  return undefined;
}

function isCompletedAnswer(result: ICodexHarnessResult): boolean {
  // Harnesses mark aborted and interrupted turns as cancelled; a final as last
  // event without that mark is a real answer.
  return result.cancelled !== true && result.events.at(-1)?.kind === "final";
}

function stripAbortedTerminal(events: readonly TCodexHarnessEvent[]): readonly TCodexHarnessEvent[] {
  // The aborted turn's final/failed only records the local abort, never an answer.
  return events.filter((event) => event.kind !== "final" && event.kind !== "failed");
}

function insertBeforeTerminal(
  events: readonly TCodexHarnessEvent[],
  markers: readonly TCodexHarnessEvent[]
): readonly TCodexHarnessEvent[] {
  if (markers.length === 0) {
    return events;
  }
  const last = events.at(-1);
  // Run status reads the last event, so markers never take the terminal slot.
  return last && (last.kind === "final" || last.kind === "failed")
    ? [...events.slice(0, -1), ...markers, last]
    : [...events, ...markers];
}

function withAttemptMarkers(
  result: ICodexHarnessResult,
  markers: readonly TCodexHarnessEvent[]
): ICodexHarnessResult {
  return { ...result, events: insertBeforeTerminal(result.events, markers) };
}

function createStalledFailure(
  input: ICodexHarnessInput,
  message: string,
  events: readonly TCodexHarnessEvent[],
  lastResult: ICodexHarnessResult | undefined
): ICodexHarnessResult {
  const failed: TCodexHarnessEvent = { kind: "failed", message };
  input.onEvent?.(failed);
  return {
    sessionKey: lastResult?.sessionKey ?? deriveCodexSessionKey(input.binding),
    memoryState: lastResult?.memoryState ?? input.memory.state,
    events: [...events, failed],
    finalText: message
  };
}

function createStoppedResult(
  input: ICodexHarnessInput,
  events: readonly TCodexHarnessEvent[]
): ICodexHarnessResult {
  const message = "Lauf gestoppt.";
  return {
    sessionKey: deriveCodexSessionKey(input.binding),
    memoryState: input.memory.state,
    events: [...events, { kind: "final", text: message }],
    finalText: message,
    cancelled: true
  };
}

async function settleWithin(
  promise: Promise<TNeonRunStallInterruptOutcome>,
  timeoutMs: number,
  scheduler: INeonRunStallScheduler
): Promise<TNeonRunStallInterruptOutcome> {
  let cancel: (() => void) | undefined;
  const outcome = await Promise.race([
    promise,
    new Promise<TNeonRunStallInterruptOutcome>((resolve) => {
      cancel = scheduler.after(() => resolve("pending"), timeoutMs);
    })
  ]);
  cancel?.();
  return outcome;
}

function logStage(
  options: INeonRunStallWatchdogOptions,
  runId: string | undefined,
  stage: TNeonRunStallStage,
  attempt: TNeonRunStallAttempt,
  idleMs: number,
  toolActive: boolean
): void {
  writeLog(
    options,
    `run-stall-watchdog stage=${stage} attempt=${attempt} run=${redactText(runId ?? "none")} idleMs=${Math.round(idleMs)} tool=${toolActive}`
  );
}

function writeLog(options: INeonRunStallWatchdogOptions, line: string): void {
  (options.log ?? ((entry: string): void => console.log(entry)))(line);
}

function readPositiveMs(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/u.test(trimmed)) {
    return fallback;
  }
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function isStallStage(value: string | undefined): value is TNeonRunStallStage {
  return value === "warning" ||
    value === "resumed" ||
    value === "abort" ||
    value === "recovery-start" ||
    value === "recovery-warning" ||
    value === "recovery-abort";
}
