// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { readNeonCronJobHealth, selectNeonCronJobHealth } from "../automation/cronJobHealth.js";
import {
  projectNeonCronStoreJobs,
  readNeonCronStoreEvents,
  resolveNeonCronStoreGate,
  type INeonCronStoreJob
} from "../automation/cronStore.js";
import {
  openNeonScheduledTurnProposalStore,
  type INeonScheduledTurnProposal
} from "../automation/scheduledTurnProposals.js";
import type { INeonDoctorCheck } from "./neonDoctor.js";

/**
 * Scheduled turns as the owner sees them: cron-store jobs that will run
 * (active), proposals still waiting for the owner's click (proposed), jobs the
 * operator turned off or the failure streak paused (disabled), and jobs whose
 * latest turns failed (failing). Read-only and never fails: a failing job
 * warns, everything else passes.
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
  const health = await readNeonCronJobHealth(projectRoot);
  const autoPaused = jobs.filter((job) => selectNeonCronJobHealth(health, job)?.autoDisabledAt !== undefined);
  const active = jobs.filter((job) => job.enabled && !autoPaused.includes(job));
  const failing = jobs.filter((job) => (selectNeonCronJobHealth(health, job)?.consecutiveFailures ?? 0) > 0);
  const proposed = proposals.filter((proposal) => isAwaitingOwner(proposal, options.nowMs));
  const ids = (items: readonly { readonly id: string }[]): string => items.map((item) => item.id).join(",") || "none";

  return {
    id: "scheduled-turns",
    label: "Scheduled Turns",
    state: failing.length > 0 ? "warn" : "pass",
    summary: `${active.length} active, ${proposed.length} proposed, ${jobs.length - active.length} disabled, ${failing.length} failing.`,
    details: [
      `jobs=${jobs.length}`,
      `failing=${ids(failing)}`,
      `autoPaused=${ids(autoPaused)}`,
      `proposed=${ids(proposed)}`,
      storeDetail
    ]
  };
}

function isAwaitingOwner(proposal: INeonScheduledTurnProposal, nowMs: number): boolean {
  if (!proposal.claim) {
    return Date.parse(proposal.expiresAt) > nowMs;
  }
  return proposal.claim.state === "presented" && Date.parse(proposal.claim.expiresAt) > nowMs;
}
