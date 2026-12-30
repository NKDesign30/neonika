// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import type { INeonChannelRouteRef } from "../channels/routeProjection.js";
import type { INeonGatewayShadowRun } from "../gateway/types.js";
import { sanitizeCronRunIdPart, type INeonCronRunOutcome } from "./cronRunExecutor.js";
import { advanceNeonChecks, isNeonCheckCheckpoint, type INeonCheckCheckpoint } from "./automationChecks.js";
import { isNeonAutomationReview, recordNeonAutomationReview, type INeonAutomationReview } from "./automationReview.js";
import { cronReviewPrompt, isNeonRecurringAgentJob, type INeonCronStoreJob } from "./cronStore.js";
import {
  deliverNeonScheduledNotice,
  type INeonScheduledAgentRuntime,
  type INeonScheduledDeliveryResult
} from "./scheduledAgentExecution.js";

/**
 * Failure policy of the cron daemon: consecutive failed turns back off
 * (1, 5, 15, then 60 minutes) and the fifth one in a row pauses the job and
 * tells its owner once. A post whose delivery is unconfirmed counts as a
 * failure too; it is never sent again.
 *
 * The counts belong to one job definition: every operator change to the job
 * (`cron-enable`, `cron-edit`, ...) moves its `updatedAtMs` and starts over.
 * The state lives in its own file next to the daemon cursor, so pausing works
 * without write access to the operator's cron store.
 *
 * Pattern references (rebuilt, no code copied): OpenClaw
 * src/cron/service/jobs-scheduling.ts (error backoff) and
 * src/cron/service/auto-disable.ts.
 */

export const neonCronFailureBackoffMs = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
export const neonCronAutoDisableAfterFailures = 5;

export interface INeonCronJobHealthEntry {
  /** `updatedAtMs` of the job definition these failures count against. */
  readonly definitionAtMs: number;
  readonly consecutiveFailures: number;
  readonly checkpoint?: readonly INeonCheckCheckpoint[];
  readonly checkedWindow?: string;
  readonly review?: INeonAutomationReview;
  /** No run before this instant. */
  readonly backoffUntil?: string;
  /** Redacted reason of the latest failure. */
  readonly lastFailure?: string;
  /** Set when the streak paused the job. */
  readonly autoDisabledAt?: string;
  /**
   * The pause notice found no channel: the job has no target of its own and
   * the daemon has no fallback. Doctor reports it, since the owner was not told.
   */
  readonly ownerNotice?: "no-target";
}

export interface INeonCronJobHealth {
  readonly version: 1;
  readonly jobs: Readonly<Record<string, INeonCronJobHealthEntry>>;
  /**
   * The file exists but cannot be read or parsed. Which jobs it paused is then
   * unknown, so every store job counts as paused until it is fixed or removed.
   */
  readonly unreadable?: true;
}

export interface INeonCronJobAutoDisable {
  readonly job: INeonCronStoreJob;
  readonly entry: INeonCronJobHealthEntry;
}

export interface INeonCronJobOutcomeRecord {
  readonly health: INeonCronJobHealth;
  readonly changed: boolean;
  readonly autoDisabled: readonly INeonCronJobAutoDisable[];
}

const emptyHealth: INeonCronJobHealth = { version: 1, jobs: {} };
const unreadableHealth: INeonCronJobHealth = { version: 1, jobs: {}, unreadable: true };
const uncertainFailure = "the post was not confirmed and is not sent again";

export function resolveNeonCronJobHealthPath(projectRoot: string): string {
  return join(resolve(projectRoot), "state", "automation", "cron-job-health.json");
}

/**
 * A missing file is no failure history: every job starts clean. A file that
 * exists but does not read as health state fails closed (`unreadable`), since
 * starting clean would resume the jobs it paused.
 */
export async function readNeonCronJobHealth(projectRoot: string): Promise<INeonCronJobHealth> {
  let raw: string;
  try {
    raw = await readFile(resolveNeonCronJobHealthPath(projectRoot), "utf8");
  } catch (error) {
    return isMissingFile(error) ? emptyHealth : unreadableHealth;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isHealthShape(parsed) ? normalizeHealth(parsed) : unreadableHealth;
  } catch {
    return unreadableHealth;
  }
}

export async function writeNeonCronJobHealth(projectRoot: string, health: INeonCronJobHealth): Promise<void> {
  const path = resolveNeonCronJobHealthPath(projectRoot);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(health, null, 2)}\n`, "utf8");
  await rename(temporary, path);
}

/** A lost cursor can emit the same window a second time. It cannot confirm its own repair. */
export function isNewCronCheckWindow(previous: INeonCronJobHealthEntry | undefined, windowKey: string | undefined): boolean {
  return !!windowKey && (!previous?.checkedWindow || Date.parse(windowKey) > Date.parse(previous.checkedWindow));
}

/** The entry of the job's current definition, if there is one. */
export function selectNeonCronJobHealth(
  health: INeonCronJobHealth | undefined,
  job: Pick<INeonCronStoreJob, "id" | "updatedAtMs">
): INeonCronJobHealthEntry | undefined {
  const entry = health?.jobs[job.id];
  return entry?.definitionAtMs === job.updatedAtMs ? entry : undefined;
}

/**
 * Apply one tick's outcomes. A failed or unconfirmed turn extends the streak
 * and sets the backoff; a completed or silent one clears it; shadow and
 * blocked runs leave it alone. Entries of removed jobs or older definitions
 * are dropped. Pure.
 */
export function recordNeonCronJobOutcomes(
  health: INeonCronJobHealth,
  jobs: readonly INeonCronStoreJob[],
  outcomes: readonly INeonCronRunOutcome[],
  nowMs: number
): INeonCronJobOutcomeRecord {
  const next: Record<string, INeonCronJobHealthEntry> = {};
  for (const job of jobs) {
    const entry = selectNeonCronJobHealth(health, job);
    if (entry) {
      next[job.id] = entry;
    }
  }
  const autoDisabled: INeonCronJobAutoDisable[] = [];

  for (const outcome of outcomes) {
    const job = jobs.find((candidate) => candidate.id === outcome.jobId);
    if (!job) {
      continue;
    }
    const previous = next[job.id];
    if (previous?.autoDisabledAt || !isNewCronCheckWindow(previous, outcome.windowKey)) {
      continue;
    }
    if (outcome.state === "executed" || outcome.state === "silent") {
      if (outcome.checks && isNeonRecurringAgentJob(job)) {
        const checkpoint = advanceNeonChecks(previous?.checkpoint, outcome.checks);
        next[job.id] = {
          definitionAtMs: job.updatedAtMs,
          consecutiveFailures: 0,
          checkedWindow: outcome.windowKey,
          review: recordNeonAutomationReview(cronReviewPrompt(job), previous?.review, {
            window: outcome.windowKey,
            partial: outcome.checks.failed.length > 0,
            ...(outcome.messageHash ? { messageHash: outcome.messageHash } : {})
          }),
          ...(checkpoint.length ? { checkpoint } : {})
        };
      } else {
        delete next[job.id];
      }
      continue;
    }
    if (outcome.state !== "failed" && outcome.state !== "uncertain") {
      continue;
    }
    const consecutiveFailures = (previous?.consecutiveFailures ?? 0) + 1;
    const backoffMs =
      neonCronFailureBackoffMs[Math.min(consecutiveFailures, neonCronFailureBackoffMs.length) - 1] ?? 0;
    const lastFailure = outcome.state === "uncertain" ? uncertainFailure : outcome.failure;
    const pause = consecutiveFailures >= neonCronAutoDisableAfterFailures;
    const entry: INeonCronJobHealthEntry = {
      definitionAtMs: job.updatedAtMs,
      consecutiveFailures,
      ...(previous?.checkpoint ? { checkpoint: previous.checkpoint } : {}),
      ...(previous?.checkedWindow ? { checkedWindow: previous.checkedWindow } : {}),
      ...(previous?.review ? { review: previous.review } : {}),
      ...(pause ? {} : { backoffUntil: new Date(nowMs + backoffMs).toISOString() }),
      ...(lastFailure ? { lastFailure } : {}),
      ...(pause ? { autoDisabledAt: new Date(nowMs).toISOString() } : {})
    };
    next[job.id] = entry;
    if (pause) {
      autoDisabled.push({ job, entry });
    }
  }

  const updated: INeonCronJobHealth = { version: 1, jobs: next };
  return {
    health: updated,
    changed: JSON.stringify(updated) !== JSON.stringify(normalizeHealth(health)),
    autoDisabled
  };
}

export function describeNeonCronJobAutoDisabled(
  job: Pick<INeonCronStoreJob, "id">,
  entry: INeonCronJobHealthEntry
): string {
  return `Paused after ${entry.consecutiveFailures} failures in a row; cron-enable ${job.id} turns it back on.`;
}

/**
 * Tell the job's owner that it was paused: in the job's own channel, else in
 * `fallbackTarget` (the tap's single Canary channel). The notice is a terminal
 * run with a run id fixed per job definition, posted through the Canary-gated
 * path: with outbound off it stays a suppressed record, and a repeat of the
 * same pause never posts twice. With neither target there is nobody to post
 * to; the result says so and no run is recorded.
 */
export async function notifyNeonCronJobAutoDisabled(options: {
  readonly projectRoot: string;
  readonly disabled: INeonCronJobAutoDisable;
  readonly agentId: string;
  readonly fallbackTarget?: INeonChannelRouteRef;
  readonly runtime?: Pick<INeonScheduledAgentRuntime, "sender">;
  readonly writeRun?: (projectRoot: string, run: INeonGatewayShadowRun) => Promise<void>;
}): Promise<INeonScheduledDeliveryResult | { readonly outcome: "no-target" }> {
  const { job, entry } = options.disabled;
  const deliveryTarget = job.deliveryTarget ?? options.fallbackTarget;
  if (!deliveryTarget) {
    return { outcome: "no-target" };
  }
  const label = job.label.trim() || job.id;
  const content = [
    `Cron job "${label}" (${job.id}) is paused after ${entry.consecutiveFailures} failures in a row.`,
    ...(entry.lastFailure ? [`Last failure: ${entry.lastFailure}.`] : []),
    `Run \`cron-enable ${job.id}\` to turn it back on.`
  ].join(" ");
  return await deliverNeonScheduledNotice({
    projectRoot: options.projectRoot,
    specification: {
      runId: `cron-${sanitizeCronRunIdPart(job.id)}-auto-disabled-${sanitizeCronRunIdPart(new Date(entry.definitionAtMs).toISOString())}`,
      source: "cron",
      sourceId: job.id,
      agentId: job.agentId ?? options.agentId,
      goal: `cron ${job.id} paused`,
      content,
      receivedAt: entry.autoDisabledAt ?? new Date().toISOString(),
      deliveryTarget
    },
    ...(options.runtime?.sender ? { sender: options.runtime.sender } : {}),
    ...(options.writeRun ? { writeRun: options.writeRun } : {})
  });
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isHealthShape(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const jobs = (value as Record<string, unknown>)["jobs"];
  return typeof jobs === "object" && jobs !== null && !Array.isArray(jobs);
}

function normalizeHealth(value: unknown): INeonCronJobHealth {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return emptyHealth;
  }
  const jobsRaw = (value as Record<string, unknown>)["jobs"];
  if (typeof jobsRaw !== "object" || jobsRaw === null || Array.isArray(jobsRaw)) {
    return emptyHealth;
  }
  const jobs: Record<string, INeonCronJobHealthEntry> = {};
  for (const [id, raw] of Object.entries(jobsRaw as Record<string, unknown>)) {
    const entry = normalizeEntry(raw);
    if (entry) {
      jobs[id] = entry;
    }
  }
  return { version: 1, jobs };
}

function normalizeEntry(value: unknown): INeonCronJobHealthEntry | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const definitionAtMs = record["definitionAtMs"];
  const consecutiveFailures = record["consecutiveFailures"];
  if (
    typeof definitionAtMs !== "number" ||
    !Number.isFinite(definitionAtMs) ||
    typeof consecutiveFailures !== "number" ||
    !Number.isInteger(consecutiveFailures) ||
    consecutiveFailures < 0
  ) {
    return undefined;
  }
  const checkedWindow = readIsoTime(record["checkedWindow"]);
  const backoffUntil = readIsoTime(record["backoffUntil"]);
  const autoDisabledAt = readIsoTime(record["autoDisabledAt"]);
  const lastFailure = typeof record["lastFailure"] === "string" ? record["lastFailure"] : undefined;
  return {
    definitionAtMs,
    consecutiveFailures,
    ...(isNeonCheckCheckpoint(record["checkpoint"]) ? { checkpoint: record["checkpoint"] } : {}),
    ...(checkedWindow ? { checkedWindow } : {}),
    ...(isNeonAutomationReview(record["review"]) ? { review: record["review"] } : {}),
    ...(backoffUntil ? { backoffUntil } : {}),
    ...(lastFailure ? { lastFailure } : {}),
    ...(autoDisabledAt ? { autoDisabledAt } : {}),
    ...(record["ownerNotice"] === "no-target" ? { ownerNotice: "no-target" as const } : {})
  };
}

function readIsoTime(value: unknown): string | undefined {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
}

