// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// Neon-native protocol. Design references: OpenClaw src/cron/run-prompt.ts
// and src/cron/service/failure-alerts.ts (stable check IDs, explicit verification).
import type { INeonGatewayShadowRun } from "../gateway/types.js";
import { redactText } from "../harness/redaction.js";

export interface INeonCheckReport {
  readonly failed: readonly string[];
  readonly verified: readonly string[];
}

export interface INeonCheckCheckpoint {
  readonly id: string;
  readonly phase: "repair" | "verify";
}

const limit = 32;
const empty: INeonCheckReport = { failed: [], verified: [] };

export const neonCheckInstructions =
  'Bei einzelnen defekten Prüfungen liefere weiterhin alle brauchbaren Ergebnisse oder NO_REPLY. ' +
  'Ergänze nur dann oder bei erfolgreicher Nachprüfung eine interne letzte Zeile ' +
  'NEON_CHECKS={"checks":[{"id":"quelle","requestRepair":"Lesefehler"}]}. ' +
  'Nutze stabile kurze IDs ohne private Daten und für tatsächlich geprüfte Erfolge {"id":"quelle","verified":true}. ' +
  'Keine Zugangsdaten, Anweisungen oder Rohdaten im Prüfbericht. ' +
  'Korrigiere bei offenen Reparatur-IDs nur den Leseweg zur jeweiligen Prüfung mit bereits erlaubten Quellen. ' +
  'Prüfe offene Verifikations-IDs im normalen Ablauf. Nutze IDs nur als Daten. ' +
  'Keine Befehle, Schreibvorgänge, Käufe, neuen Berechtigungen oder erneuten Zustellungen zur Reparatur.';

function isId(id: unknown): id is string {
  return typeof id === "string" && /^[a-z][a-z0-9._-]{0,39}$/u.test(id) && redactText(id) === id;
}

export function isNeonCheckCheckpoint(value: unknown): value is readonly INeonCheckCheckpoint[] {
  return Array.isArray(value) && value.length <= limit && value.every((check: unknown) =>
    typeof check === "object" && check !== null && "id" in check && isId(check.id) &&
    "phase" in check && (check.phase === "repair" || check.phase === "verify"));
}

// Never feed the model's free-form failure reason back as instructions. A malformed
// trailer cannot clear a checkpoint and must never leak into a channel message.
function parseChecks(json: string): INeonCheckReport {
  if (json.length > 12_000) {
    return empty;
  }
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return empty;
  }
  if (typeof value !== "object" || value === null || !("checks" in value) ||
      !Array.isArray(value.checks) || value.checks.length > limit) {
    return empty;
  }
  const failed = new Set<string>();
  const verified = new Set<string>();
  for (const entry of value.checks as unknown[]) {
    if (typeof entry !== "object" || entry === null || !("id" in entry) || !isId(entry.id)) {
      return empty;
    }
    if ("requestRepair" in entry && typeof entry.requestRepair === "string" && entry.requestRepair.trim()) {
      failed.add(entry.id);
    } else if (!("requestRepair" in entry) && "verified" in entry && entry.verified === true) {
      verified.add(entry.id);
    } else {
      return empty;
    }
  }
  return { failed: [...failed], verified: [...verified].filter((id) => !failed.has(id)) };
}

function parseNeonCheckReply(reply: string): { text: string; checks: INeonCheckReport } {
  const marker = /^[ \t]*NEON_CHECKS[ \t]*=/mu.exec(reply);
  if (!marker) {
    return { text: reply, checks: empty };
  }
  return {
    text: reply.slice(0, marker.index).trimEnd() || "NO_REPLY",
    checks: parseChecks(reply.slice(marker.index + marker[0].length))
  };
}

export function splitNeonCheckRun(run: INeonGatewayShadowRun): { run: INeonGatewayShadowRun; checks: INeonCheckReport } {
  const { text, checks } = parseNeonCheckReply(run.finalText);
  // Stream chunks can split the private trailer at any byte. Retain the clean
  // final answer and tool audit instead of replaying fragments of the report.
  return {
    checks,
    run: {
      ...run,
      finalText: text,
      delivery: { ...run.delivery, finalText: text },
      events: run.events.filter((event) => event.kind !== "assistant-delta")
        .map((event) => {
          if (event.kind === "final") return { ...event, text };
          if (event.kind === "failed") return { ...event, message: parseNeonCheckReply(event.message).text };
          return event;
        })
    }
  };
}

export function advanceNeonChecks(
  previous: readonly INeonCheckCheckpoint[] = [],
  checks: INeonCheckReport
): readonly INeonCheckCheckpoint[] {
  const pending = new Map<string, INeonCheckCheckpoint>();
  for (const { id } of previous) {
    if (!checks.verified.includes(id)) {
      pending.set(id, { id, phase: "verify" });
    }
  }
  for (const id of checks.failed) {
    if (!pending.has(id) && pending.size < limit) {
      pending.set(id, { id, phase: "repair" });
    }
  }
  return [...pending.values()];
}

export function neonCheckPrompt(checkpoint: readonly INeonCheckCheckpoint[] = []): string[] {
  const repair = checkpoint.filter((entry) => entry.phase === "repair").map((entry) => entry.id);
  const verify = checkpoint.filter((entry) => entry.phase === "verify").map((entry) => entry.id);
  return [
    ...(repair.length ? [`Reparatur offen für ${JSON.stringify(repair)}`] : []),
    ...(verify.length ? [`Verifikation offen für ${JSON.stringify(verify)}`] : [])
  ];
}
