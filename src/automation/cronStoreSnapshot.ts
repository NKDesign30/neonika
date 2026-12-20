import {
  isNeonCronOneShotFinished,
  parseNeonCronSchedule,
  resolveNeonCronDueWindow
} from "./cronSchedule.js";
import { readNeonCronDaemonCursor, resolveNeonCronDaemonCursorPath } from "./cronDaemonRuntime.js";
import {
  describeNeonCronJobAutoDisabled,
  readNeonCronJobHealth,
  selectNeonCronJobHealth,
  type INeonCronJobHealth
} from "./cronJobHealth.js";
import {
  projectNeonCronStoreJobs,
  readNeonCronStoreEvents,
  type INeonCronStoreJob
} from "./cronStore.js";
import {
  createNeonAutomationSnapshot,
  evaluateNeonCronRunIntent,
  type INeonAutomationDream,
  type INeonAutomationHook,
  type INeonAutomationJob,
  type INeonAutomationSnapshot
} from "./neonAutomation.js";

export interface ICreateNeonCronStoreAutomationSnapshotOptions {
  readonly generatedAt?: Date;
  readonly evaluateCronJobId?: string;
  readonly forceCronJobId?: string;
  readonly lastRunAtByJobId?: Readonly<Record<string, string>>;
  /** Failure streaks, backoffs and pauses; read from the project when omitted. */
  readonly health?: INeonCronJobHealth;
  /** Projected store jobs; read from the project when omitted. */
  readonly storeJobs?: readonly INeonCronStoreJob[];
}

export async function createNeonCronStoreAutomationSnapshot(
  projectRoot: string,
  options: ICreateNeonCronStoreAutomationSnapshotOptions = {}
): Promise<INeonAutomationSnapshot> {
  const generatedAt = options.generatedAt ?? new Date();
  const base = createNeonAutomationSnapshot({
    generatedAt,
    ...(options.evaluateCronJobId ? { evaluateCronJobId: options.evaluateCronJobId } : {}),
    ...(options.forceCronJobId ? { forceCronJobId: options.forceCronJobId } : {}),
    ...(options.lastRunAtByJobId ? { lastRunAtByJobId: options.lastRunAtByJobId } : {})
  });
  const storeJobs = options.storeJobs ?? projectNeonCronStoreJobs(await readNeonCronStoreEvents(projectRoot));
  const runtimeJobs = buildNeonCronStoreAutomationJobs(storeJobs, {
    generatedAt,
    lastRunAtByJobId: options.lastRunAtByJobId ?? {},
    health: options.health ?? (await readNeonCronJobHealth(projectRoot))
  });
  const jobsById = new Map<string, INeonAutomationJob>();
  for (const job of base.jobs) {
    jobsById.set(job.id, job);
  }
  for (const job of runtimeJobs) {
    jobsById.set(job.id, job);
  }
  const jobs = [...jobsById.values()].sort((a, b) => a.id.localeCompare(b.id));
  const runIntent = evaluateNeonCronRunIntent(jobs, {
    evaluatedAt: generatedAt,
    ...(options.evaluateCronJobId ? { evaluateCronJobId: options.evaluateCronJobId } : {}),
    ...(options.forceCronJobId ? { forceCronJobId: options.forceCronJobId } : {})
  });

  return {
    ...base,
    jobs,
    runIntent,
    totals: buildAutomationTotals(jobs, base.hooks, base.dreams)
  };
}

/** What decides whether a stored job still runs: failure streaks and pauses, and the window each job last ran for. */
export interface INeonCronJobRunState {
  readonly health: INeonCronJobHealth;
  readonly lastRunAtByJobId: Readonly<Record<string, string>>;
}

export async function readNeonCronJobRunState(projectRoot: string): Promise<INeonCronJobRunState> {
  const [health, cursor] = await Promise.all([
    readNeonCronJobHealth(projectRoot),
    readNeonCronDaemonCursor(resolveNeonCronDaemonCursorPath(projectRoot))
  ]);
  return { health, lastRunAtByJobId: cursor.emitted };
}

/** Paused by its failure streak, or by health state that cannot be read. */
export function isNeonCronStoreJobPaused(job: INeonCronStoreJob, health: INeonCronJobHealth | undefined): boolean {
  return health?.unreadable === true || selectNeonCronJobHealth(health, job)?.autoDisabledAt !== undefined;
}

/**
 * A job that will still run: enabled, not paused, and not a one-shot whose
 * window ran or passed. The owner limit and Doctor's active count use this.
 */
export function isNeonCronStoreJobActive(job: INeonCronStoreJob, state: INeonCronJobRunState, nowMs: number): boolean {
  if (!job.enabled || isNeonCronStoreJobPaused(job, state.health)) {
    return false;
  }
  const lastRunAtMs = Date.parse(state.lastRunAtByJobId[job.id] ?? "");
  return !isNeonCronOneShotFinished(job.schedule, Number.isFinite(lastRunAtMs) ? lastRunAtMs : undefined, nowMs);
}

export function buildNeonCronStoreAutomationJobs(
  jobs: readonly INeonCronStoreJob[],
  options: {
    readonly generatedAt: Date;
    readonly lastRunAtByJobId: Readonly<Record<string, string>>;
    readonly health?: INeonCronJobHealth;
  }
): readonly INeonAutomationJob[] {
  return jobs.map((job) => buildNeonCronStoreAutomationJob(job, options));
}

function buildNeonCronStoreAutomationJob(
  job: INeonCronStoreJob,
  options: {
    readonly generatedAt: Date;
    readonly lastRunAtByJobId: Readonly<Record<string, string>>;
    readonly health?: INeonCronJobHealth;
  }
): INeonAutomationJob {
  const parsedSchedule = parseNeonCronSchedule(job.schedule);
  const lastRunAt = options.lastRunAtByJobId[job.id];
  const lastRunAtMs = lastRunAt ? Date.parse(lastRunAt) : undefined;
  const hasLastRunAt = typeof lastRunAtMs === "number" && Number.isFinite(lastRunAtMs);
  // Zoned and one-shot jobs count from their creation until they first ran, so
  // they fire without a seed; zone-less cron (jobs from before zones) still waits.
  const anchoredOnCreation = job.timeZone !== undefined || parsedSchedule.kind === "at";
  const zone = {
    ...(job.timeZone ? { timeZone: job.timeZone } : {}),
    ...(job.activeHours ? { activeHours: job.activeHours } : {})
  };
  const nowMs = options.generatedAt.getTime();
  const health = selectNeonCronJobHealth(options.health, job);
  const healthUnreadable = options.health?.unreadable === true;
  const paused = isNeonCronStoreJobPaused(job, options.health);
  const runnable = job.enabled && !paused;
  // After downtime a job runs once, for its latest missed window; windows older
  // than 24 hours are skipped and the next one ahead becomes nextRunAt. A job
  // that does not run gets no window at all.
  const window = !runnable
    ? {}
    : parsedSchedule.kind === "interval"
      ? resolveNeonCronDueWindow(job.schedule, hasLastRunAt ? lastRunAtMs : nowMs - parsedSchedule.intervalMs, nowMs)
      : anchoredOnCreation
        ? resolveNeonCronDueWindow(job.schedule, hasLastRunAt ? lastRunAtMs : job.createdAtMs, nowMs, zone)
        : hasLastRunAt
          ? resolveNeonCronDueWindow(job.schedule, lastRunAtMs, nowMs)
          : {};
  const nextRunAtMs = window.dueAtMs ?? window.nextAtMs;
  const intervalMinutes =
    parsedSchedule.kind === "interval" ? Math.max(1, Math.round(parsedSchedule.intervalMs / 60_000)) : undefined;
  const oneShotDone = runnable && parsedSchedule.kind === "at" && hasLastRunAt && nextRunAtMs === undefined;
  const oneShotMissed = runnable && parsedSchedule.kind === "at" && !hasLastRunAt && nextRunAtMs === undefined;
  const backoffUntil = !paused && health?.backoffUntil && Date.parse(health.backoffUntil) > nowMs
    ? health.backoffUntil
    : undefined;

  return {
    id: job.id,
    kind: "cron",
    label: job.label,
    state: job.enabled && !paused ? "ready" : "disabled",
    policy: "operator-approval-required",
    schedule: job.schedule,
    ...(job.timeZone ? { timeZone: job.timeZone } : {}),
    ...(intervalMinutes !== undefined ? { intervalMinutes } : {}),
    ...(hasLastRunAt && lastRunAt ? { lastRunAt } : {}),
    ...(nextRunAtMs !== undefined ? { nextRunAt: new Date(nextRunAtMs).toISOString() } : {}),
    ...(backoffUntil ? { backoffUntil } : {}),
    source: "cron-store",
    summary: healthUnreadable
      ? "Paused: state/automation/cron-job-health.json is unreadable, so which jobs failed is unknown. Fix or remove the file to resume."
      : health && paused
      ? describeNeonCronJobAutoDisabled(job, health)
      : oneShotDone
      ? "Operator-defined one-shot job; it ran for its time and is done."
      : oneShotMissed
        ? "Operator-defined one-shot job; its time passed more than 24 h ago without a run, so it was skipped."
        : job.deliveryTarget
          ? "Operator-defined cron job with a delivery target; outbound remains subject to the Canary policy."
          : "Operator-defined cron job; default execution remains a terminal shadow marker."
  };
}

function buildAutomationTotals(
  jobs: readonly INeonAutomationJob[],
  hooks: readonly INeonAutomationHook[],
  dreams: readonly INeonAutomationDream[]
): INeonAutomationSnapshot["totals"] {
  const allStates = [
    ...jobs.map((job) => job.state),
    ...hooks.map((hook) => hook.state),
    ...dreams.map((dream) => dream.state)
  ];
  return {
    jobs: jobs.length,
    hooks: hooks.length,
    dreams: dreams.length,
    enabled: allStates.filter((state) => state === "ready").length,
    disabled: allStates.filter((state) => state === "disabled").length
  };
}
