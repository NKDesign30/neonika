// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { selectNeonCronJobHealth } from "../automation/cronJobHealth.js";
import {
  projectNeonCronStoreJobs,
  readNeonCronStoreEvents,
  resolveNeonCronStoreGate,
  type INeonCronStoreJob
} from "../automation/cronStore.js";
import {
  isNeonCronStoreJobActive,
  isNeonCronStoreJobPaused,
  readNeonCronJobRunState
} from "../automation/cronStoreSnapshot.js";
import {
  isNeonScheduledTurnProposalAwaitingOwner,
  openNeonScheduledTurnProposalStore,
  type INeonScheduledTurnProposal
} from "../automation/scheduledTurnProposals.js";
import type { INeonDoctorCheck } from "./neonDoctor.js";

/**
 * Scheduled turns as the owner sees them: cron-store jobs that will run
 * (active), proposals still waiting for the owner's click (proposed), jobs the
 * operator turned off, the failure streak paused or that finished as a
 * one-shot (disabled), and jobs whose latest turns failed (failing).
 * Read-only and never fails: a failing job or unreadable health state warns,
 * everything else passes.
 */
export async function buildNeonScheduledTurnsDoctorCheck(
  projectRoot: string,
  options: { readonly nowMs: number; readonly env: Readonly<Record<string, string | undefined>> }
): Promise<INeonDoctorCheck> {
  const gate = resolveNeonCronStoreGate(options.env);
  const storeDetail = `store=${gate.enabled ? "writable" : "read-only"} (${gate.envKey})`;
  let jobs: readonly INeonCronStoreJob[];
  let proposals: readonly INeonScheduledTurnProposal[];
  try {
    jobs = projectNeonCronStoreJobs(await readNeonCronStoreEvents(projectRoot));
    proposals = openNeonScheduledTurnProposalStore(projectRoot).list();
  } catch {
    return {
      id: "scheduled-turns",
      label: "Scheduled Turns",
      state: "warn",
      summary: "Cron store or schedule proposals under state/cron are unreadable.",
      details: [storeDetail]
    };
  }
  const runState = await readNeonCronJobRunState(projectRoot);
  const { health } = runState;
  const autoPaused = jobs.filter((job) => job.enabled && isNeonCronStoreJobPaused(job, health));
  const active = jobs.filter((job) => isNeonCronStoreJobActive(job, runState, options.nowMs));
  const finished = jobs.filter((job) => job.enabled && !autoPaused.includes(job) && !active.includes(job));
  const failing = jobs.filter((job) => (selectNeonCronJobHealth(health, job)?.consecutiveFailures ?? 0) > 0);
  const unnotified = autoPaused.filter((job) => selectNeonCronJobHealth(health, job)?.ownerNotice === "no-target");
  const proposed = proposals.filter((proposal) => isNeonScheduledTurnProposalAwaitingOwner(proposal, options.nowMs));
  const ids = (items: readonly { readonly id: string }[]): string => items.map((item) => item.id).join(",") || "none";
  const counts = `${active.length} active, ${proposed.length} proposed, ${jobs.length - active.length} disabled, ${failing.length} failing.`;
  const unnotifiedNote = unnotified.length > 0
    ? ` ${unnotified.length} paused without telling the owner: no channel reached the owner (the job has no target and the tap has no single Canary channel).`
    : "";

  return {
    id: "scheduled-turns",
    label: "Scheduled Turns",
    state: failing.length > 0 || health.unreadable ? "warn" : "pass",
    summary: health.unreadable
      ? `state/automation/cron-job-health.json is unreadable; every job stays paused until it is fixed or removed. ${counts}`
      : `${counts}${unnotifiedNote}`,
    details: [
      `jobs=${jobs.length}`,
      `failing=${ids(failing)}`,
      `autoPaused=${ids(autoPaused)}`,
      ...(unnotified.length > 0 ? [`unnotified=${ids(unnotified)}`] : []),
      `finished=${ids(finished)}`,
      `proposed=${ids(proposed)}`,
      storeDetail
    ]
  };
}
