// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { writeNeonGatewayRunLatest } from "../gateway/runStore.js";
import { redactText } from "../harness/redaction.js";
import { truncateUtf16Safe } from "../text/utf16Safe.js";
import type { INeonGatewayShadowRun } from "../gateway/types.js";
import {
  appendNeonWorkspaceNote,
  resolveNeonWorkspaceNotesGate,
  type INeonWorkspaceNotesGate
} from "../workspace/workspaceNotes.js";
import { neonCheckPrompt, type INeonCheckCheckpoint, type INeonCheckReport } from "./automationChecks.js";
import { reviewFingerprint } from "./automationReview.js";
import type { INeonCronDaemonTickResult } from "./cronDaemonRuntime.js";
import { isNeonRecurringAgentJob, type INeonCronStoreJob } from "./cronStore.js";
import {
  executeNeonScheduledAgentRun,
  neonScheduledNoReplyToken,
  type INeonScheduledAgentRuntime,
  type TNeonScheduledAgentExecutionState
} from "./scheduledAgentExecution.js";

type TNeonCronShadowRunKind = "current" | "catch-up";

export interface INeonCronShadowRunEmission {
  readonly jobId: string;
  readonly windowKey: string;
  readonly kind: TNeonCronShadowRunKind;
}

/** What one emitted window ended as; `shadow` when no agent ran. */
export interface INeonCronRunOutcome {
  readonly jobId: string;
  readonly windowKey: string;
  readonly runId: string;
  readonly state: TNeonScheduledAgentExecutionState | "shadow";
  /** Redacted reason of a failed turn. */
  readonly failure?: string;
  readonly checks?: INeonCheckReport;
  readonly messageHash?: string;
}

export interface INeonCronExecutionResult {
  readonly createdRunIds: readonly string[];
  readonly createdRunCount: number;
  readonly createdWorkspaceNoteCount: number;
  readonly executedRunCount: number;
  readonly failedRunCount: number;
  readonly retryCount: number;
  readonly deliveredRunCount: number;
  /** Turns that answered NO_REPLY and posted nothing. */
  readonly silentRunCount: number;
  /** Posts that may have gone out unconfirmed; never sent again. */
  readonly uncertainRunCount: number;
  readonly outcomes: readonly INeonCronRunOutcome[];
  readonly safety: {
    readonly outboundSent: boolean;
    readonly sentDiscord: boolean;
    readonly wroteRunStore: boolean;
    readonly wroteWorkspaceNotes: boolean;
    readonly executed: boolean;
  };
  readonly diagnostics: readonly string[];
}

export interface IExecuteNeonCronRunIntentsOptions {
  readonly projectRoot: string;
  readonly tick: INeonCronDaemonTickResult;
  readonly agentId?: string;
  readonly workspaceNotesGate?: INeonWorkspaceNotesGate;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly agentRuntime?: INeonScheduledAgentRuntime;
  readonly jobs?: readonly INeonCronStoreJob[];
  readonly checkpoints?: ReadonlyMap<string, readonly INeonCheckCheckpoint[] | undefined>;
  /** Injectable writer for tests; defaults to the real gateway run store. */
  readonly writeRun?: (projectRoot: string, run: INeonGatewayShadowRun) => Promise<void>;
}

const cronRunChannel = "cli" as const;
const cronRunChannelId = "cron-daemon";
/** Agent of a cron turn when neither the job nor the daemon names one. */
export const neonCronDefaultAgentId = "chaty";
const failureMaxLength = 200;

export function buildNeonCronShadowRun(params: {
  readonly projectRoot: string;
  readonly tickAt: string;
  readonly agentId?: string;
  readonly emission: INeonCronShadowRunEmission;
}): INeonGatewayShadowRun {
  const agentId = params.agentId ?? neonCronDefaultAgentId;
  const safeJobId = sanitizeCronRunIdPart(params.emission.jobId);
  const safeWindow = sanitizeCronRunIdPart(params.emission.windowKey);
  const runId = `cron-${safeJobId}-${safeWindow}-${params.emission.kind}`;

  return {
    runId,
    mode: "shadow",
    status: "completed",
    request: {
      channel: cronRunChannel,
      accountId: "cron",
      channelId: cronRunChannelId,
      userId: "system",
      agentId,
      workspaceRoot: params.projectRoot,
      mode: "read-only",
      goal: `cron ${params.emission.jobId}`,
      contentPreview: `cron shadow run (${params.emission.jobId}, ${params.emission.kind}, ${params.emission.windowKey})`,
      receivedAt: params.tickAt
    },
    harnessId: "claude-cli",
    harnessSessionKey: `cron:${params.emission.jobId}`,
    memoryState: "skipped",
    events: [],
    finalText: "",
    delivery: {
      state: "suppressed",
      targetChannel: cronRunChannel,
      targetChannelId: cronRunChannelId,
      reason: "cron shadow run — outbound suppressed",
      finalText: ""
    },
    startedAt: params.emission.windowKey,
    completedAt: params.tickAt
  };
}

export async function executeNeonCronRunIntents(
  options: IExecuteNeonCronRunIntentsOptions
): Promise<INeonCronExecutionResult> {
  const writeRun = options.writeRun ?? writeNeonGatewayRunLatest;
  const workspaceNotesGate =
    options.workspaceNotesGate ?? resolveNeonWorkspaceNotesGate(options.env ?? {});
  const createdRunIds: string[] = [];
  let createdWorkspaceNoteCount = 0;
  let executedRunCount = 0;
  let failedRunCount = 0;
  let retryCount = 0;
  let deliveredRunCount = 0;
  let silentRunCount = 0;
  let uncertainRunCount = 0;
  const outcomes: INeonCronRunOutcome[] = [];
  const emissions = buildCronShadowRunEmissions(options.tick);

  for (const emission of emissions) {
    const job = options.jobs?.find((candidate) => candidate.id === emission.jobId);
    const agentId = job?.agentId ?? options.agentId;
    const shadowRun = buildNeonCronShadowRun({
      projectRoot: options.projectRoot,
      tickAt: options.tick.tickAt,
      ...(agentId ? { agentId } : {}),
      emission
    });
    const scheduled = options.agentRuntime?.gate.enabled
      ? await executeNeonScheduledAgentRun({
          projectRoot: options.projectRoot,
          specification: {
            runId: shadowRun.runId,
            source: "cron",
            ...(job && isNeonRecurringAgentJob(job) ? { scheduledChecks: true } : {}),
            sourceId: emission.jobId,
            agentId: shadowRun.request.agentId,
            goal: `cron ${emission.jobId}`,
            content: buildCronAgentPrompt(emission, job, options.checkpoints?.get(emission.jobId)),
            receivedAt: options.tick.tickAt,
            ...(job?.deliveryTarget ? { deliveryTarget: job.deliveryTarget } : {})
          },
          runtime: options.agentRuntime,
          writeRun
        })
      : undefined;
    const run = scheduled?.run ?? shadowRun;
    if (!scheduled) {
      await writeRun(options.projectRoot, run);
    } else {
      executedRunCount += scheduled.attempts > 0 ? 1 : 0;
      failedRunCount += scheduled.state === "failed" ? 1 : 0;
      retryCount += scheduled.retryCount;
      deliveredRunCount += scheduled.outboundSent ? 1 : 0;
      silentRunCount += scheduled.state === "silent" ? 1 : 0;
      uncertainRunCount += scheduled.state === "uncertain" ? 1 : 0;
    }
    createdRunIds.push(run.runId);
    const failure = scheduled?.state === "failed" ? describeCronRunFailure(run) : undefined;
    outcomes.push({
      jobId: emission.jobId,
      windowKey: emission.windowKey,
      runId: run.runId,
      state: scheduled?.state ?? "shadow",
      ...(scheduled?.checks && job && isNeonRecurringAgentJob(job) ? {
        checks: scheduled.checks,
        ...(scheduled.state === "executed" && run.finalText.trim() ? { messageHash: reviewFingerprint(run.finalText.trim()) } : {})
      } : {}),
      ...(failure ? { failure } : {})
    });

    const noteResult = await appendNeonWorkspaceNote({
      projectRoot: options.projectRoot,
      gate: workspaceNotesGate,
      note: {
        kind: "cron",
        title: `Cron ${emission.jobId} ${emission.kind}`,
        source: `cron:${emission.jobId}:${emission.kind}`,
        body: scheduled
          ? `Cron window ${emission.windowKey} produced terminal run-record ${run.runId} with status ${run.status}; delivery ${run.delivery.state}.`
          : `Cron window ${emission.windowKey} emitted a terminal shadow run-record ${run.runId}. Delivery stayed suppressed.`
      },
      now: () => new Date(options.tick.tickAt)
    });
    if (noteResult.state === "appended") {
      createdWorkspaceNoteCount += 1;
    }
  }

  const wroteRunStore = createdRunIds.length > 0;
  const wroteWorkspaceNotes = createdWorkspaceNoteCount > 0;
  const outboundSent = deliveredRunCount > 0;
  const executed = executedRunCount > 0;
  const scheduledAgentEnabled = options.agentRuntime?.gate.enabled === true;
  return {
    createdRunIds,
    createdRunCount: createdRunIds.length,
    createdWorkspaceNoteCount,
    executedRunCount,
    failedRunCount,
    retryCount,
    deliveredRunCount,
    silentRunCount,
    uncertainRunCount,
    outcomes,
    safety: {
      outboundSent,
      sentDiscord: outboundSent,
      wroteRunStore,
      wroteWorkspaceNotes,
      executed
    },
    diagnostics: [
      scheduledAgentEnabled && wroteRunStore
        ? `Processed ${createdRunIds.length} scheduled cron run(s); ${executedRunCount} invoked a harness, ${failedRunCount} failed, ${retryCount} retry attempt(s), ${deliveredRunCount} delivered.`
        : wroteRunStore
          ? `Wrote ${createdRunIds.length} terminal shadow cron run-record(s); delivery suppressed on every record.`
        : "No cron run intents to execute; no run-store write.",
      wroteWorkspaceNotes
        ? `Wrote ${createdWorkspaceNoteCount} local workspace note(s).`
        : `No workspace note written (${workspaceNotesGate.reason}).`
    ]
  };
}

function buildCronAgentPrompt(
  emission: INeonCronShadowRunEmission,
  job: INeonCronStoreJob | undefined,
  checkpoint: readonly INeonCheckCheckpoint[] | undefined
): string {
  const label = job?.label.trim() || emission.jobId;
  return [
    `Execute scheduled cron job "${label}" (${emission.jobId}).`,
    `Window: ${emission.windowKey}.`,
    `Emission: ${emission.kind}.`,
    `This is a scheduled run; nobody is waiting for a direct reply. If there is nothing new to report, reply with exactly ${neonScheduledNoReplyToken}.`,
    ...(job && isNeonRecurringAgentJob(job) ? neonCheckPrompt(checkpoint) : []),
    job?.prompt ?? "Perform the configured work in read-only mode and report the result concisely."
  ].join("\n");
}

function describeCronRunFailure(run: INeonGatewayShadowRun): string {
  const failed = [...run.events].reverse().find((event) => event.kind === "failed");
  const message = failed?.kind === "failed" ? failed.message : "the turn failed";
  return truncateUtf16Safe(redactText(message).replace(/\s+/gu, " ").trim(), failureMaxLength);
}

function buildCronShadowRunEmissions(tick: INeonCronDaemonTickResult): readonly INeonCronShadowRunEmission[] {
  const emissions: INeonCronShadowRunEmission[] = [];
  for (const entry of tick.catchup) {
    emissions.push({
      jobId: entry.jobId,
      windowKey: entry.window,
      kind: "catch-up"
    });
  }
  for (const jobId of tick.tick.emitted) {
    const windowKey = tick.tick.nextEmitted[jobId];
    if (!windowKey) {
      continue;
    }
    emissions.push({
      jobId,
      windowKey,
      kind: "current"
    });
  }
  return emissions;
}

/** A job id or window key as a run-id part: lowercase, `[a-z0-9._-]` only. */
export function sanitizeCronRunIdPart(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  return normalized.length > 0 ? normalized : "unknown";
}
