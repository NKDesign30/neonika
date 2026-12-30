// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// Neon-native alternative to OpenClaw src/cron/review/review.ts. Review five
// completed runs locally. No model call, generated code, or delivery side effect.
import { createHash } from "node:crypto";
import { redactText } from "../harness/redaction.js";

const improvements = {
  partial: {
    reason: "In den fünf ausgewerteten Läufen ist mindestens zweimal eine Teilprüfung ausgefallen.",
    instruction: "Prüfe jede Quelle einzeln. Begrenze einen Lesefehler auf die betroffene Quelle. Melde verwertbare Ergebnisse der anderen Quellen weiter und kennzeichne fehlende Daten, ohne sie zu erraten."
  },
  duplicate: {
    reason: "In den fünf ausgewerteten Läufen war die Antwort mindestens dreimal identisch.",
    instruction: "Vergleiche das Ergebnis mit dem letzten Bericht. Bei unverändertem Stand antworte NO_REPLY, außer wenn ein Bericht oder eine Erinnerung ausdrücklich bei jedem Lauf gewünscht ist."
  }
};

type TImprovement = keyof typeof improvements;

export interface INeonAutomationReview {
  readonly config: string;
  readonly samples: readonly string[];
  readonly offer?: { readonly kind: TImprovement; readonly window: string };
  readonly declined?: readonly TImprovement[];
}

interface IReviewPrompt {
  readonly config: string;
  readonly prompt: string;
  readonly maxLength: number;
  readonly declined?: NonNullable<INeonAutomationReview["declined"]>;
}

export function reviewFingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
}

function isFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{24}$/u.test(value);
}

// A partial run can also have a delivered response. Keep legacy "partial"
// samples and count the optional fingerprint independently of the check.
function sampleHash(sample: string): string {
  return sample.startsWith("partial:") ? sample.slice("partial:".length) : sample;
}

function isImprovement(value: unknown): value is TImprovement {
  return value === "partial" || value === "duplicate";
}

export function isNeonAutomationReview(value: unknown): value is INeonAutomationReview {
  if (typeof value !== "object" || value === null || !("config" in value) || !isFingerprint(value.config) ||
      !("samples" in value) || !Array.isArray(value.samples) || value.samples.length >= 5 ||
      !value.samples.every((item: unknown) => typeof item === "string" &&
        (item === "partial" || item === "silent" || isFingerprint(sampleHash(item))))) {
    return false;
  }
  if ("declined" in value && (!Array.isArray(value.declined) || value.declined.length > 2 || !value.declined.every(isImprovement))) {
    return false;
  }
  return !("offer" in value) || (typeof value.offer === "object" && value.offer !== null &&
    "kind" in value.offer && isImprovement(value.offer.kind) && "window" in value.offer && isFingerprint(value.offer.window));
}

function improvedPrompt(job: IReviewPrompt, kind: TImprovement): string | undefined {
  const { instruction } = improvements[kind];
  const proposed = job.prompt + "\n\n" + instruction;
  if (job.prompt.includes(instruction) || proposed.length > job.maxLength || redactText(proposed) !== proposed) {
    return undefined;
  }
  return proposed;
}

export function recordNeonAutomationReview(
  job: IReviewPrompt,
  previous: INeonAutomationReview | undefined,
  run: { readonly window: string; readonly partial: boolean; readonly messageHash?: string }
): INeonAutomationReview {
  const review = previous?.config === job.config
    ? previous
    : { config: job.config, samples: [], ...(job.declined ? { declined: job.declined } : {}) };
  if (review.offer) return review;
  const sample = run.partial
    ? run.messageHash ? "partial:" + run.messageHash : "partial"
    : run.messageHash ?? "silent";
  const samples = [...review.samples, sample];
  if (samples.length < 5) return { ...review, samples };
  const hashes = samples.map(sampleHash).filter(isFingerprint);
  const duplicate = hashes.some((hash) => hashes.filter((entry) => hash === entry).length >= 3);
  const partial = samples.filter((entry) => entry.startsWith("partial")).length >= 2;
  const kind = (["partial", "duplicate"] as const).find((candidate) =>
    (candidate === "partial" ? partial : duplicate) &&
    !review.declined?.includes(candidate) && improvedPrompt(job, candidate));
  if (!kind) {
    return { ...review, samples: [] };
  }
  return { ...review, samples: [], offer: { kind, window: reviewFingerprint(run.window) } };
}

export function automationOfferId(
  config: string, offer: NonNullable<INeonAutomationReview["offer"]>, proposed: string
): string {
  return reviewFingerprint([config, offer, proposed]);
}

export function currentNeonAutomationOffer(job: IReviewPrompt, review: INeonAutomationReview | undefined) {
  if (!review?.offer || review.config !== job.config) return undefined;
  const { kind } = review.offer;
  const proposed = improvedPrompt(job, kind);
  if (!proposed) return undefined;
  const id = automationOfferId(job.config, review.offer, proposed);
  return {
    id,
    proposed,
    declined: { config: job.config, samples: [], declined: [...(review.declined ?? []), kind] },
    preview: [
      improvements[kind].reason,
      "Original " + JSON.stringify(job.prompt),
      "Vorschlag " + JSON.stringify(proposed),
      "Mit --accept " + id + " übernehmen oder mit --decline " + id + " ablehnen."
    ].join("\n")
  };
}
