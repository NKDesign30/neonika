// Adapted in part from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { redactText } from "../harness/redaction.js";
import { currentNeonAutomationOffer } from "./automationReview.js";
import { readNeonCronJobHealth, selectNeonCronJobHealth, type INeonCronJobHealth } from "./cronJobHealth.js";
import {
  appendNeonCronStoreEvent,
  cronReviewPrompt,
  isNeonRecurringAgentJob,
  projectNeonCronStoreJobs,
  readNeonCronStoreEvents,
  resolveNeonCronStoreGate,
  type INeonCronStoreJob
} from "./cronStore.js";

function pendingOffer(job: INeonCronStoreJob, health: INeonCronJobHealth, owner: string | undefined) {
  const entry = selectNeonCronJobHealth(health, job);
  if (!isNeonRecurringAgentJob(job) || job.ownerId !== owner || health.unreadable ||
      !entry?.review?.offer || entry.consecutiveFailures || entry.autoDisabledAt) return undefined;
  const offer = currentNeonAutomationOffer(cronReviewPrompt(job), entry.review);
  if (!offer) return undefined;
  return { ...offer, config: entry.review.config, offer: entry.review.offer };
}

export async function listCronReviewHints(
  root: string,
  jobs: readonly INeonCronStoreJob[],
  owner: string | undefined
): Promise<readonly string[]> {
  if (!owner) return [];
  const health = await readNeonCronJobHealth(root);
  const hints: string[] = [];
  for (const job of jobs) {
    if (job.ownerId !== owner) continue;
    const pending = selectNeonCronJobHealth(health, job)?.checkpoint;
    // Keep the lookup key intact. Only advertise commands that can be copied
    // safely, without interpolating control characters or redacted identifiers.
    const id = redactText(job.id).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "_");
    if (pending?.length) hints.push(`${id} · Offene Prüfungen ${pending.map((entry) => entry.id).join(", ")}`);
    if (pendingOffer(job, health, owner)) {
      if (id !== job.id || id.startsWith("--")) {
        hints.push("Vorschlag verfügbar. Mit cron-review und der ursprünglichen Job-ID prüfen.");
        continue;
      }
      const arg = /^[a-zA-Z0-9._/-]+$/u.test(id) ? id : "'" + id.replaceAll("'", "'\\''") + "'";
      hints.push("Vorschlag prüfen mit cron-review " + arg);
    }
  }
  return hints;
}

export async function runCronReviewCommand(
  root: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>
): Promise<{ readonly ok: boolean; readonly output: string }> {
  const tokens = [...args];
  const configRoot = tokens.indexOf("--config-root");
  if (configRoot !== -1 && tokens[configRoot + 1] && !tokens[configRoot + 1]?.startsWith("--")) {
    tokens.splice(configRoot, 2);
  }
  const [id, flag, offerId] = tokens;
  if (!id || (tokens.length !== 1 && (tokens.length !== 3 || (flag !== "--accept" && flag !== "--decline")))) {
    return { ok: false, output: "cron-review <id> [--accept|--decline <offer-id>]" };
  }
  const owner = env["NEON_OWNER_ID"]?.trim();
  const jobs = projectNeonCronStoreJobs(await readNeonCronStoreEvents(root));
  const job = jobs.find((entry) => entry.id === id);
  const pending = job && pendingOffer(job, await readNeonCronJobHealth(root), owner);
  if (!owner || !pending || (flag && pending.id !== offerId)) {
    return { ok: false, output: "Kein aktueller Vorschlag für diesen Job und Owner." };
  }
  if (!flag) return { ok: true, output: pending.preview };
  const decision = flag === "--accept" ? "accept" : "decline";
  const result = await appendNeonCronStoreEvent(root, resolveNeonCronStoreGate(env), {
    id,
    ownerId: owner,
    mutation: "review",
    atMs: Date.now(),
    review: { id: pending.id, decision, config: pending.config, offer: pending.offer, proposed: pending.proposed }
  });
  if (result.state === "blocked") return { ok: false, output: result.diagnostics.join("\n") };
  const updated = projectNeonCronStoreJobs(await readNeonCronStoreEvents(root)).find((entry) => entry.id === id);
  if (updated?.reviewed?.id !== pending.id || updated.reviewed.decision !== decision) {
    return { ok: false, output: "Der Job wurde inzwischen geändert." };
  }
  return { ok: true, output: decision === "accept" ? "Vorschlag übernommen." : "Vorschlag abgelehnt." };
}
