// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { access } from "node:fs/promises";
import { relative } from "node:path";

import type { INeonAutomationJob } from "../automation/neonAutomation.js";
import {
  readNeonCronJobHealth,
  selectNeonCronJobHealth,
  type INeonCronJobHealth
} from "../automation/cronJobHealth.js";
import { parseNeonCronSchedule, type TNeonCronSchedule } from "../automation/cronSchedule.js";
import {
  projectNeonCronStoreJobs,
  readNeonCronStoreEvents,
  type INeonCronStoreJob
} from "../automation/cronStore.js";
import { createNeonCronStoreAutomationSnapshot } from "../automation/cronStoreSnapshot.js";
import type { INeonHeartbeatActiveHours } from "../automation/heartbeatActiveHours.js";
import {
  resolveNeonCronTimerGate,
  type INeonCronTimerGate
} from "../automation/cronTimerRuntime.js";
import {
  readNeonCronDaemonCursor,
  resolveNeonCronDaemonCursorPath,
  type INeonCronDaemonCursor
} from "../automation/cronDaemonRuntime.js";
import {
  isNeonCronDaemonStale,
  readNeonCronDaemonLiveState,
  resolveNeonCronDaemonLivePath,
  type INeonCronDaemonLiveState
} from "../automation/cronDaemonService.js";
import {
  resolveNeonScheduledAgentExecutionGate,
  type INeonScheduledAgentExecutionGate
} from "../automation/scheduledAgentExecution.js";
import {
  isNeonScheduledTurnProposalAwaitingOwner,
  openNeonScheduledTurnProposalStore,
  type INeonScheduledTurnProposal
} from "../automation/scheduledTurnProposals.js";
import { redactNeonOperatorText } from "./operatorText.js";

/**
 * Read-only Mission-Control panel for the cron daemon tick driver
 * (`automation/cronDaemonRuntime.ts`). Surfaces the daemon POSTURE an operator
 * needs to trust it: the `NEON_CRON_TIMER_ENABLED` gate, the persisted dedup
 * cursor (ticks / last tick / per-job last emitted window) read from its
 * isolated state file, the cron-job catalog with its scheduler state, and the
 * persisted execution/retry/delivery counters. Default-off installs show zeros;
 * armed installs expose actual running-to-terminal agent evidence.
 *
 * The snapshot builder is read-only: it reads the gate from env, the cursor
 * from disk (honest empty state when absent), and the automation catalog — it
 * never arms the gate, runs a tick, or writes anything. The panel renderer is
 * pure over that snapshot and contains no fabricated data; when no snapshot is
 * supplied the dashboard renders an explicit "not loaded" empty state.
 *
 * Each job also carries its scheduled-turn fields and run state for the
 * Mission Control cron view. Free text (label, prompt, failure reason) goes
 * through the operator view redaction first, and the prompt only as a short
 * preview: the browser never receives the prompt itself or the owner id.
 */
export interface INeonCronDaemonStatusJob {
  readonly id: string;
  /** Redacted operator-facing name. */
  readonly label?: string;
  readonly schedule: string;
  readonly scheduleKind: TNeonCronSchedule["kind"];
  /** Instant of a one-shot `at:` job. */
  readonly oneShotAt?: string;
  /** IANA zone the schedule is read in; absent means UTC. */
  readonly timeZone?: string;
  readonly intervalMinutes?: number;
  readonly state: INeonAutomationJob["state"];
  readonly nextRunAt?: string;
  readonly lastEmittedWindow?: string;
  /** Redacted, whitespace-folded start of the job's prompt. */
  readonly promptPreview?: string;
  readonly agentId?: string;
  /** Wall-clock window in `timeZone`. */
  readonly activeHours?: INeonHeartbeatActiveHours;
  readonly quiet: boolean;
  /** Failed turns in a row of the current job definition. */
  readonly failures: number;
  readonly backoffUntil?: string;
  /** Set when the failure streak paused the job. */
  readonly pausedAt?: string;
  /** Redacted reason of the latest failure. */
  readonly lastFailure?: string;
}

/** An agent's schedule proposal still waiting for the owner's click; the prompt only as a preview. */
export interface INeonCronDaemonStatusProposal {
  readonly id: string;
  readonly label: string;
  readonly promptPreview: string;
  /** Agent of the run that showed the card; absent before the card. */
  readonly agentId?: string;
  readonly schedule: string;
  readonly timeZone: string;
  readonly proposedAt: string;
}

export interface INeonCronDaemonStatusSnapshot {
  readonly generatedAt: string;
  readonly gate: INeonCronTimerGate;
  readonly executionGate: INeonScheduledAgentExecutionGate;
  /** Relative to the project root: the browser gets no host path. */
  readonly cursorPath: string;
  readonly cursorPresent: boolean;
  /** `unreadable` when the cron store or the proposals could not be read; jobs and proposals are then empty. */
  readonly storeState: "ready" | "unreadable";
  readonly cursor: INeonCronDaemonCursor;
  readonly jobs: readonly INeonCronDaemonStatusJob[];
  readonly proposals: readonly INeonCronDaemonStatusProposal[];
  readonly daemon?: INeonCronDaemonLiveState;
  readonly daemonStale: boolean;
  readonly safety: {
    readonly agentExecuted: boolean;
    readonly outboundSent: boolean;
    readonly wroteLiveRun: boolean;
  };
}

export interface ICreateNeonCronDaemonStatusSnapshotOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
}

const labelLimit = 80;
const promptPreviewLimit = 140;
const lastFailureLimit = 240;

export async function createNeonCronDaemonStatusSnapshot(
  projectRoot: string,
  options: ICreateNeonCronDaemonStatusSnapshotOptions = {}
): Promise<INeonCronDaemonStatusSnapshot> {
  const now = (options.now ?? (() => new Date()))();
  const gate = resolveNeonCronTimerGate(options.env ?? process.env);
  const executionGate = resolveNeonScheduledAgentExecutionGate(options.env ?? process.env);
  const cursorPath = resolveNeonCronDaemonCursorPath(projectRoot);
  const livePath = resolveNeonCronDaemonLivePath(projectRoot);
  const [cursorPresent, cursor, daemon, store, health] = await Promise.all([
    fileExists(cursorPath),
    readNeonCronDaemonCursor(cursorPath),
    readNeonCronDaemonLiveState(livePath),
    readStoreAndProposals(projectRoot),
    readNeonCronJobHealth(projectRoot)
  ]);
  const daemonStale = daemon ? isNeonCronDaemonStale(daemon, now.getTime()) : false;
  const storeJobs = store?.jobs ?? [];
  const automation = await createNeonCronStoreAutomationSnapshot(projectRoot, {
    generatedAt: now,
    lastRunAtByJobId: cursor.emitted,
    storeJobs,
    health
  });
  const storeJobsById = new Map(storeJobs.map((job) => [job.id, job]));
  const jobs: INeonCronDaemonStatusJob[] = automation.jobs
    .filter((job) => job.kind === "cron")
    .map((job) => projectCronStatusJob(job, storeJobsById.get(job.id), health, cursor.emitted[job.id]));
  const proposals = (store?.proposals ?? [])
    .filter((proposal) => isNeonScheduledTurnProposalAwaitingOwner(proposal, now.getTime()))
    .map(projectCronStatusProposal);

  return {
    generatedAt: now.toISOString(),
    gate,
    executionGate,
    cursorPath: relative(projectRoot, cursorPath),
    cursorPresent,
    storeState: store ? "ready" : "unreadable",
    cursor,
    jobs,
    proposals,
    ...(daemon ? { daemon } : {}),
    daemonStale,
    safety: {
      agentExecuted: (daemon?.executedRunsTotal ?? 0) > 0,
      outboundSent: (daemon?.deliveredRunsTotal ?? 0) > 0,
      wroteLiveRun: (daemon?.executedRunsTotal ?? 0) > 0
    }
  };
}

// A store this process cannot read (a directory in its place, no permission)
// must not take /api/neon-cron or the Mission Control index down with it.
async function readStoreAndProposals(projectRoot: string): Promise<
  { readonly jobs: readonly INeonCronStoreJob[]; readonly proposals: readonly INeonScheduledTurnProposal[] } | undefined
> {
  try {
    return {
      jobs: projectNeonCronStoreJobs(await readNeonCronStoreEvents(projectRoot)),
      proposals: openNeonScheduledTurnProposalStore(projectRoot).list()
    };
  } catch {
    return undefined;
  }
}

function projectCronStatusJob(
  job: INeonAutomationJob,
  stored: INeonCronStoreJob | undefined,
  health: INeonCronJobHealth,
  lastEmittedWindow: string | undefined
): INeonCronDaemonStatusJob {
  const parsed = parseNeonCronSchedule(job.schedule);
  const entry = stored ? selectNeonCronJobHealth(health, stored) : undefined;
  const label = job.label.trim();

  return {
    id: job.id,
    ...(label ? { label: redactNeonOperatorText(label, labelLimit) } : {}),
    schedule: job.schedule,
    scheduleKind: parsed.kind,
    ...(parsed.kind === "at" ? { oneShotAt: new Date(parsed.atMs).toISOString() } : {}),
    ...(job.timeZone ? { timeZone: job.timeZone } : {}),
    ...(job.intervalMinutes !== undefined ? { intervalMinutes: job.intervalMinutes } : {}),
    state: job.state,
    ...(job.nextRunAt ? { nextRunAt: job.nextRunAt } : {}),
    ...(lastEmittedWindow ? { lastEmittedWindow } : {}),
    ...(stored?.prompt
      ? { promptPreview: redactNeonOperatorText(stored.prompt.replace(/\s+/gu, " "), promptPreviewLimit) }
      : {}),
    ...(stored?.agentId ? { agentId: stored.agentId } : {}),
    ...(stored?.activeHours ? { activeHours: { start: stored.activeHours.start, end: stored.activeHours.end } } : {}),
    quiet: stored?.quiet === true,
    failures: entry?.consecutiveFailures ?? 0,
    ...(job.backoffUntil ? { backoffUntil: job.backoffUntil } : {}),
    ...(entry?.autoDisabledAt ? { pausedAt: entry.autoDisabledAt } : {}),
    ...(entry?.lastFailure ? { lastFailure: redactNeonOperatorText(entry.lastFailure, lastFailureLimit) } : {})
  };
}

function projectCronStatusProposal(proposal: INeonScheduledTurnProposal): INeonCronDaemonStatusProposal {
  return {
    id: proposal.id,
    label: redactNeonOperatorText(proposal.label, labelLimit),
    promptPreview: redactNeonOperatorText(proposal.prompt.replace(/\s+/gu, " "), promptPreviewLimit),
    ...(proposal.claim ? { agentId: proposal.claim.agentId } : {}),
    schedule: proposal.schedule,
    timeZone: proposal.timeZone,
    proposedAt: proposal.createdAt
  };
}

export function renderNeonCronDaemonStatusReport(snapshot: INeonCronDaemonStatusSnapshot): string {
  const daemon = snapshot.daemon;
  const daemonLine = daemon
    ? `Daemon: ${daemon.alive ? (snapshot.daemonStale ? "alive (STALE — next tick overdue)" : "alive") : "stopped"} · daemonGate=${daemon.gateEnabled ? "armed" : "disabled"} · pid ${daemon.pid} · ticks ${daemon.tickCount} · lastTick ${daemon.lastTickAt ?? "none"} · nextTick ${daemon.nextTickAt ?? "none"} · dueIntents(lastTick) ${daemon.dueIntentsLastTick} · catchup(lastTick) ${daemon.catchupIntentsLastTick} · createdRuns ${daemon.createdRunsTotal} · executed ${daemon.executedRunsTotal} · failed ${daemon.failedRunsTotal} · retries ${daemon.retryAttemptsTotal} · delivered ${daemon.deliveredRunsTotal} · workspaceNotes ${daemon.createdWorkspaceNotesTotal}`
    : "Daemon: not running (no liveness state)";
  const lines = [
    `Neonika Cron Daemon Status: view gate ${snapshot.gate.enabled ? "armed" : "disabled"} (${snapshot.gate.reason}, env ${snapshot.gate.envKey})`,
    `Agent execution: ${snapshot.executionGate.enabled ? "armed" : "disabled"} (${snapshot.executionGate.reason}, env ${snapshot.executionGate.envKey})`,
    daemonLine,
    `Cursor: ${snapshot.cursorPresent ? `present @ ${snapshot.cursorPath} (tick #${snapshot.cursor.ticks}${snapshot.cursor.lastTickAt ? `, last ${snapshot.cursor.lastTickAt}` : ""})` : `absent @ ${snapshot.cursorPath} (never ticked)`}`,
    ...(snapshot.storeState === "unreadable" ? ["Cron store: unreadable (state/cron); jobs and proposals are not listed"] : []),
    `Evidence: agentExecuted=${snapshot.safety.agentExecuted} outboundSent=${snapshot.safety.outboundSent} wroteLiveRun=${snapshot.safety.wroteLiveRun} (latest store keeps one terminal record per window)`,
    "Cron jobs:"
  ];

  if (snapshot.jobs.length === 0) {
    lines.push("- none");
  }

  for (const job of snapshot.jobs) {
    lines.push(
      `- ${job.id}: ${job.state} / schedule=${job.schedule}${job.intervalMinutes !== undefined ? `(${job.intervalMinutes}m)` : ""} / last-emitted=${job.lastEmittedWindow ?? "none"}`
    );
  }

  return lines.join("\n");
}

export function renderNeonMissionControlCronDaemonStatusPanel(
  snapshot?: INeonCronDaemonStatusSnapshot
): string {
  if (!snapshot) {
    return `<article class="panel" id="cronDaemonPanel">
          <div class="panel-header">
            <h2 class="panel-title">Cron Daemon</h2>
            <span class="tag muted">not loaded</span>
          </div>
          <div class="panel-body stack">
            <div class="line muted">Cron daemon status is not loaded for this view.</div>
          </div>
        </article>`;
  }

  const gateTag = snapshot.gate.enabled
    ? '<span class="tag warn" id="cronDaemonGate">ARMED</span>'
    : '<span class="tag shadow" id="cronDaemonGate">shadow</span>';
  const cursorLine = snapshot.cursorPresent
    ? `present · tick #${snapshot.cursor.ticks}${snapshot.cursor.lastTickAt ? ` · last ${escapeCronDaemonHtml(snapshot.cursor.lastTickAt)}` : ""}`
    : "absent · never ticked";
  const daemon = snapshot.daemon;
  const daemonStateLabel = daemon
    ? daemon.alive
      ? snapshot.daemonStale
        ? "alive · STALE"
        : "alive"
      : "stopped"
    : "not running";
  const daemonTag = daemon && daemon.alive && !snapshot.daemonStale
    ? '<span class="tag ok" id="cronDaemonAlive">alive</span>'
    : daemon && snapshot.daemonStale
      ? '<span class="tag warn" id="cronDaemonAlive">stale</span>'
      : '<span class="tag muted" id="cronDaemonAlive">stopped</span>';
  const daemonLine = daemon
    ? `${daemonStateLabel} · daemonGate ${daemon.gateEnabled ? "armed" : "disabled"} · pid ${daemon.pid} · ticks ${daemon.tickCount} · lastTick ${escapeCronDaemonHtml(daemon.lastTickAt ?? "none")} · nextTick ${escapeCronDaemonHtml(daemon.nextTickAt ?? "none")} · due(lastTick) ${daemon.dueIntentsLastTick} · catchup(lastTick) ${daemon.catchupIntentsLastTick} · createdRuns ${daemon.createdRunsTotal} · executed ${daemon.executedRunsTotal} · failed ${daemon.failedRunsTotal} · retries ${daemon.retryAttemptsTotal} · delivered ${daemon.deliveredRunsTotal} · workspaceNotes ${daemon.createdWorkspaceNotesTotal}`
    : "not running (no liveness state)";
  const jobRows =
    snapshot.jobs.length > 0
      ? snapshot.jobs
          .map((job) => {
            const stateTag =
              job.state === "ready"
                ? '<span class="tag ok">ready</span>'
                : '<span class="tag shadow">disabled</span>';
            return `<div class="line">${stateTag} <strong>${escapeCronDaemonHtml(
              job.id
            )}</strong> <span class="muted">${escapeCronDaemonHtml(job.schedule)}${
              job.intervalMinutes !== undefined ? ` (${job.intervalMinutes}m)` : ""
            }</span> last-emitted ${escapeCronDaemonHtml(job.lastEmittedWindow ?? "none")}</div>`;
          })
          .join("\n            ")
      : '<div class="line muted">No cron jobs in the catalog.</div>';

  return `<article class="panel" id="cronDaemonPanel">
          <div class="panel-header">
            <h2 class="panel-title">Cron Daemon</h2>
            ${gateTag}
            ${daemonTag}
          </div>
          <div class="panel-body stack">
            <div class="line"><strong>view gate</strong> <span class="muted">${escapeCronDaemonHtml(snapshot.gate.envKey)} · ${escapeCronDaemonHtml(snapshot.gate.reason)}</span></div>
            <div class="line"><strong>agent execution</strong> <span class="muted">${escapeCronDaemonHtml(snapshot.executionGate.envKey)} · ${escapeCronDaemonHtml(snapshot.executionGate.reason)}</span></div>
            <div class="line"><strong>daemon</strong> <span id="cronDaemonLive">${daemonLine}</span></div>
            <div class="line"><strong>cursor</strong> <span id="cronDaemonCursor">${cursorLine}</span></div>
            <div class="line"><strong>evidence</strong> <span class="muted">agentExecuted=${snapshot.safety.agentExecuted} · outboundSent=${snapshot.safety.outboundSent} · wroteLiveRun=${snapshot.safety.wroteLiveRun} · latest store terminal per window</span></div>
            ${jobRows}
          </div>
        </article>`;
}

function escapeCronDaemonHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
