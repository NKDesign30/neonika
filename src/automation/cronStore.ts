// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import {
  describeNeonChannelRoute,
  normalizeNeonChannelRoute,
  type INeonChannelRouteInput,
  type INeonChannelRouteRef
} from "../channels/routeProjection.js";
import { resolveNeonAgentProfile, type INeonAgentProfile } from "../agents/registry.js";
import { readReadyCutoverEnv } from "../core/cutover.js";
import { redactText } from "../harness/redaction.js";
import { truncateUtf16Safe } from "../text/utf16Safe.js";
import {
  automationOfferId,
  isNeonAutomationReview,
  reviewFingerprint,
  type INeonAutomationReview
} from "./automationReview.js";
import {
  computeNeonNextRunAtMs,
  NEON_CRON_AT_PREFIX,
  isNeonValidTimeZone,
  parseNeonCronSchedule,
  resolveNeonZonedWallClockMs,
  type INeonCronScheduleZone
} from "./cronSchedule.js";
import {
  parseNeonHeartbeatActiveHoursTime,
  type INeonHeartbeatActiveHours
} from "./heartbeatActiveHours.js";

/**
 * Gated, persistent Cron-job CRUD store (Automation plane).
 *
 * neonika's automation job catalog is otherwise hardcoded (neonAutomation.ts
 * createAutomationJobs -> heartbeat-review, memory-digest) with no add/edit/
 * remove/enable/disable and no persistence. This module is the upstream cron-store
 * parity slice (src/cron/store.ts saveCronStore + the cron-cli register.* CRUD
 * commands), rebuilt native and shadow-safe:
 *
 *  - Append-only JSONL of mutation EVENTS (never an in-place rewrite), exactly
 *    like commitmentStore.ts. Reading projects the events to the current job set
 *    (latest-per-id; a `remove` event tombstones the id).
 *  - Writing is gated default-OFF behind `NEON_CRON_STORE_ENABLED`. With the gate
 *    closed, `appendNeonCronStoreEvent` is a no-op that reports `blocked` — no file
 *    is created. Reading is always live (read-only never needs the gate).
 *  - Free-text fields (label, prompt) go through `redactText` before they touch disk.
 *  - A job added with a scheduled-turn field (time zone, prompt, agent, active
 *    hours, quiet flag, owner) carries it on its `add` event; later events keep
 *    it. Jobs stored before these fields existed have none and keep their UTC
 *    schedule, so they load and run as before.
 *
 * This persists the job DEFINITION only. It does not arm a scheduler or deliver
 * anything — the cron timer (cronTimerRuntime) and delivery stay separately gated.
 */

const cronStoreEnabledEnvKey = "NEON_CRON_STORE_ENABLED" as const;
/** IANA zone for jobs added without an explicit one. Unset means UTC. */
export const neonCronTimeZoneEnvKey = "NEON_CRON_TIME_ZONE" as const;

const promptMaxLength = 4000;
const promptPreviewLength = 160;
const ownerIdPattern = /^[A-Za-z0-9._-]{1,80}$/u;
const wallClockAtPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::00)?$/u;

export type TNeonCronJobMutation = "add" | "update" | "remove" | "enable" | "disable";

export interface INeonCronStoreJob {
  readonly id: string;
  readonly schedule: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly reviewed?: {
    readonly id: string;
    readonly decision: "accept" | "decline";
    readonly declined?: NonNullable<INeonAutomationReview["declined"]>;
  };
  readonly deliveryTarget?: INeonChannelRouteRef;
  /** IANA zone of the schedule's wall clock. Absent: UTC (jobs from before zones). */
  readonly timeZone?: string;
  /** What the turn should do; absent jobs run the generic cron instruction. */
  readonly prompt?: string;
  /** Agent profile id that runs the turn; absent jobs use the daemon's agent. */
  readonly agentId?: string;
  /** Wall-clock window in `timeZone`; slots outside it do not run. */
  readonly activeHours?: INeonHeartbeatActiveHours;
  /** Quiet jobs post without pinging the owner. */
  readonly quiet?: boolean;
  /** Owner identity linked during onboarding. */
  readonly ownerId?: string;
}

export function isNeonRecurringAgentJob(
  job: INeonCronStoreJob
): job is INeonCronStoreJob & { readonly ownerId: string; readonly prompt: string } {
  const kind = parseNeonCronSchedule(job.schedule).kind;
  return job.enabled && !!job.prompt && !!job.ownerId && (kind === "cron" || kind === "interval");
}

export function cronReviewPrompt(job: INeonCronStoreJob & { readonly prompt: string }) {
  return {
    config: reviewFingerprint(job), prompt: job.prompt, maxLength: promptMaxLength,
    ...(job.reviewed?.declined ? { declined: job.reviewed.declined } : {})
  };
}

interface ICronReviewDecision {
  readonly id: string;
  readonly decision: "accept" | "decline";
  readonly config: string;
  readonly offer: NonNullable<INeonAutomationReview["offer"]>;
  readonly proposed: string;
}

function isReviewDecision(value: unknown): value is ICronReviewDecision {
  if (typeof value !== "object" || value === null || !("id" in value) ||
      !("decision" in value) || (value.decision !== "accept" && value.decision !== "decline") ||
      !("offer" in value) || !("config" in value) || !("proposed" in value) ||
      typeof value.proposed !== "string" || !value.proposed.trim() || value.proposed.length > promptMaxLength ||
      redactText(value.proposed) !== value.proposed) return false;
  const review = { samples: [], config: value.config, offer: value.offer };
  return isNeonAutomationReview(review) && !!review.offer &&
    automationOfferId(review.config, review.offer, value.proposed) === value.id;
}

type TNeonCronScheduledTurnFields = Pick<
  INeonCronStoreJob,
  "timeZone" | "prompt" | "agentId" | "activeHours" | "quiet" | "ownerId"
>;

export interface INeonCronStoreEvent extends TNeonCronScheduledTurnFields {
  readonly id: string;
  readonly mutation: TNeonCronJobMutation | "review";
  readonly review?: ICronReviewDecision;
  readonly atMs: number;
  readonly schedule?: string;
  readonly label?: string;
  readonly deliveryTarget?: INeonChannelRouteRef;
}

export interface INeonCronStoreGate {
  readonly enabled: boolean;
  readonly reason: "store-enabled" | "store-disabled";
  readonly envKey: typeof cronStoreEnabledEnvKey;
}

export type TNeonCronStoreAppendState = "appended" | "blocked";

export interface INeonCronStoreAppendResult {
  readonly state: TNeonCronStoreAppendState;
  readonly gate: INeonCronStoreGate;
  readonly storePath?: string;
  readonly diagnostics: readonly string[];
}

export type TNeonCronMutationResolution =
  | { readonly ok: true; readonly event: INeonCronStoreEvent }
  | { readonly ok: false; readonly reason: string };

export interface IResolveNeonCronMutationInput {
  readonly id: string;
  readonly mutation: TNeonCronJobMutation;
  readonly atMs: number;
  readonly schedule?: string;
  readonly label?: string;
  readonly deliveryTarget?: INeonChannelRouteInput;
  /** IANA zone; also the zone of an `at:` wall-clock time without offset. Add only. */
  readonly timeZone?: string;
  /** Add only. */
  readonly prompt?: string;
  /** Agent profile id or alias. Add only. */
  readonly agentId?: string;
  /** `HH:MM-HH:MM` wall clock in the job zone; cron expressions only. Add only. */
  readonly activeHours?: string;
  /** Add only. */
  readonly quiet?: boolean;
  /** Add only. */
  readonly ownerId?: string;
}

export function resolveNeonCronStoreGate(
  env: Readonly<Record<string, string | undefined>> = process.env
): INeonCronStoreGate {
  const enabled = readReadyCutoverEnv(env, cronStoreEnabledEnvKey);
  return {
    enabled,
    reason: enabled ? "store-enabled" : "store-disabled",
    envKey: cronStoreEnabledEnvKey
  };
}

export function resolveNeonCronStorePath(projectRoot: string): string {
  return join(resolve(projectRoot), "state", "cron", "cron-jobs.jsonl");
}

export interface IResolveNeonCronMutationOptions {
  /** Profiles an `agentId` must name; defaults to the built-in roster. Pass the loaded project roster. */
  readonly agentProfiles?: readonly INeonAgentProfile[];
}

/** Zone for a job added without `timeZone`: `NEON_CRON_TIME_ZONE`, else UTC. */
export function resolveNeonCronDefaultTimeZone(
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  return env[neonCronTimeZoneEnvKey]?.trim() || "UTC";
}

/**
 * Validate a requested mutation against the CURRENT projected job set and produce
 * the event to append. Pure: never touches disk. `add` requires the id to be free
 * and a schedule; `update/remove/enable/disable` require the id to exist. A
 * schedule must parse and still have a run ahead; an `at:` wall-clock time is
 * resolved in the job zone and stored as an instant.
 */
export function resolveNeonCronMutation(
  current: readonly INeonCronStoreJob[],
  input: IResolveNeonCronMutationInput,
  options: IResolveNeonCronMutationOptions = {}
): TNeonCronMutationResolution {
  const existing = current.find((job) => job.id === input.id);

  if (input.mutation === "add") {
    if (existing) {
      return { ok: false, reason: `job "${input.id}" already exists` };
    }
    if (!input.schedule || input.schedule.trim().length === 0) {
      return { ok: false, reason: `job "${input.id}" needs a schedule to add` };
    }
  } else if (!existing) {
    return { ok: false, reason: `job "${input.id}" does not exist for ${input.mutation}` };
  }

  const fields = resolveScheduledTurnFields(input, options);
  if (!fields.ok) {
    return { ok: false, reason: `job "${input.id}": ${fields.reason}` };
  }
  let schedule: string | undefined;
  if (input.schedule !== undefined && input.schedule.trim().length > 0) {
    const timeZone = fields.value.timeZone ?? existing?.timeZone;
    const activeHours = fields.value.activeHours ?? existing?.activeHours;
    const resolved = resolveScheduleInput(input.schedule, {
      ...(timeZone ? { timeZone } : {}),
      ...(activeHours ? { activeHours } : {})
    }, input.atMs);
    if (!resolved.ok) {
      return { ok: false, reason: `job "${input.id}": ${resolved.reason}` };
    }
    schedule = resolved.value;
  }

  let deliveryTarget: INeonChannelRouteRef | undefined;
  if (input.deliveryTarget !== undefined) {
    deliveryTarget = normalizeNeonChannelRoute(input.deliveryTarget);
    if (!deliveryTarget) {
      return { ok: false, reason: `job "${input.id}" delivery target is not routable` };
    }
  }

  return {
    ok: true,
    event: {
      id: input.id,
      mutation: input.mutation,
      atMs: input.atMs,
      ...(schedule ? { schedule } : {}),
      ...(input.label !== undefined ? { label: redactText(input.label) } : {}),
      ...(deliveryTarget ? { deliveryTarget } : {}),
      ...fields.value
    }
  };
}

export async function appendNeonCronStoreEvent(
  projectRoot: string,
  gate: INeonCronStoreGate,
  event: INeonCronStoreEvent
): Promise<INeonCronStoreAppendResult> {
  if (!gate.enabled) {
    return {
      state: "blocked",
      gate,
      diagnostics: [`cron-store write blocked: requires ${gate.envKey}`]
    };
  }

  if (event.mutation === "review" && !isReviewDecision(event.review)) {
    return { state: "blocked", gate, diagnostics: ["Ungültiger Änderungsvorschlag."] };
  }
  const storePath = resolveNeonCronStorePath(projectRoot);
  await mkdir(dirname(storePath), { recursive: true });
  await appendFile(storePath, `${JSON.stringify(event)}\n`, "utf8");

  return { state: "appended", gate, storePath, diagnostics: [] };
}

export async function readNeonCronStoreEvents(projectRoot: string): Promise<readonly INeonCronStoreEvent[]> {
  const storePath = resolveNeonCronStorePath(projectRoot);
  let raw: string;
  try {
    raw = await readFile(storePath, "utf8");
  } catch (error) {
    if (isNodeErrorWithCode(error, "ENOENT")) {
      return [];
    }
    throw error;
  }

  const events: INeonCronStoreEvent[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) {
      continue;
    }
    const parsed = parseNeonCronStoreEvent(line);
    if (parsed) {
      events.push(parsed);
    }
  }
  return events;
}

/**
 * Project an append-only event log to the current job set. Events apply in order;
 * `remove` tombstones an id, every other mutation upserts it. Pure, total.
 */
export function projectNeonCronStoreJobs(
  events: readonly INeonCronStoreEvent[]
): readonly INeonCronStoreJob[] {
  const jobs = new Map<string, INeonCronStoreJob>();

  for (const event of events) {
    if (event.mutation === "remove") {
      jobs.delete(event.id);
      continue;
    }

    const previous = jobs.get(event.id);
    // Compare at projection time, including against a concurrent disable/remove.
    // Review decisions never reset the failure streak or activate a job.
    if (event.mutation === "review") {
      const review = event.review;
      if (!previous || !isNeonRecurringAgentJob(previous) || !isReviewDecision(review) ||
          previous.ownerId !== event.ownerId || cronReviewPrompt(previous).config !== review.config) continue;
      const declined = new Set(previous.reviewed?.declined);
      if (review.decision === "decline") declined.add(review.offer.kind);
      jobs.set(event.id, {
        ...previous,
        reviewed: { id: review.id, decision: review.decision, ...(declined.size ? { declined: [...declined] } : {}) },
        ...(review.decision === "accept" ? { prompt: review.proposed } : {})
      });
      continue;
    }
    const enabled = event.mutation === "disable" ? false : event.mutation === "enable" ? true : previous?.enabled ?? true;
    const deliveryTarget = event.deliveryTarget ?? previous?.deliveryTarget;
    const timeZone = event.timeZone ?? previous?.timeZone;
    const prompt = event.prompt ?? previous?.prompt;
    const agentId = event.agentId ?? previous?.agentId;
    const activeHours = event.activeHours ?? previous?.activeHours;
    const ownerId = event.ownerId ?? previous?.ownerId;

    jobs.set(event.id, {
      id: event.id,
      schedule: event.schedule ?? previous?.schedule ?? "",
      label: event.label ?? previous?.label ?? "",
      enabled,
      createdAtMs: previous?.createdAtMs ?? event.atMs,
      updatedAtMs: event.atMs,
      ...(deliveryTarget ? { deliveryTarget } : {}),
      ...(timeZone ? { timeZone } : {}),
      ...(prompt ? { prompt } : {}),
      ...(agentId ? { agentId } : {}),
      ...(activeHours ? { activeHours } : {}),
      ...(event.quiet === true || previous?.quiet === true ? { quiet: true } : {}),
      ...(ownerId ? { ownerId } : {})
    });
  }

  return [...jobs.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function renderNeonCronStoreJobs(jobs: readonly INeonCronStoreJob[]): string {
  if (jobs.length === 0) {
    return "Neonika Cron store: 0 job(s)";
  }
  const lines = [`Neonika Cron store: ${jobs.length} job(s)`];
  for (const job of jobs) {
    const details = describeScheduledTurnFields(job);
    lines.push(
      `- ${job.id} [${job.enabled ? "enabled" : "disabled"}] ${job.schedule} :: ${job.label}` +
        (details.length > 0 ? ` (${details.join(", ")})` : "")
    );
    if (job.prompt) {
      lines.push(`  prompt: ${truncateUtf16Safe(job.prompt.replace(/\s+/gu, " ").trim(), promptPreviewLength)}`);
    }
  }
  return lines.join("\n");
}

/** Owner ids stay out of listings (as in the onboarding report); only the link shows. */
function describeScheduledTurnFields(job: INeonCronStoreJob): string[] {
  return [
    ...(job.timeZone ? [`tz=${job.timeZone}`] : []),
    ...(job.agentId ? [`agent=${job.agentId}`] : []),
    ...(job.activeHours ? [`active=${job.activeHours.start}-${job.activeHours.end}`] : []),
    ...(job.quiet ? ["quiet"] : []),
    ...(job.ownerId ? ["owner=linked"] : [])
  ];
}

/**
 * Read-only preview of where each job WOULD deliver. Always suppressed — it
 * describes the route, it never sends (mirrors the Shadow outbound seam
 * createNeonDryRunOutboundSender). Routes render leak-safe via
 * describeNeonChannelRoute (target ids redacted). Pure.
 */
export function renderNeonCronDeliveryPreview(jobs: readonly INeonCronStoreJob[]): string {
  if (jobs.length === 0) {
    return "Neonika Cron delivery preview: 0 job(s)";
  }
  const lines = [`Neonika Cron delivery preview: ${jobs.length} job(s) (suppressed, no send)`];
  for (const job of jobs) {
    lines.push(
      job.deliveryTarget
        ? `- ${job.id}: would deliver to ${describeNeonChannelRoute(job.deliveryTarget)} — suppressed`
        : `- ${job.id}: no delivery target`
    );
  }
  return lines.join("\n");
}

function parseNeonCronStoreEvent(line: string): INeonCronStoreEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as {
    readonly id?: unknown;
    readonly mutation?: unknown;
    readonly review?: unknown;
    readonly atMs?: unknown;
    readonly schedule?: unknown;
    readonly label?: unknown;
    readonly deliveryTarget?: unknown;
    readonly timeZone?: unknown;
    readonly prompt?: unknown;
    readonly agentId?: unknown;
    readonly activeHours?: unknown;
    readonly quiet?: unknown;
    readonly ownerId?: unknown;
  };
  if (record.mutation === "review") {
    if (typeof record.id !== "string" || typeof record.atMs !== "number" ||
        typeof record.ownerId !== "string" || !isReviewDecision(record.review)) return undefined;
    return { id: record.id, atMs: record.atMs, ownerId: record.ownerId, mutation: "review", review: record.review };
  }
  if (typeof record.id !== "string" || !isCronMutation(record.mutation) || typeof record.atMs !== "number") {
    return undefined;
  }
  const deliveryTarget = parseNeonCronDeliveryTarget(record.deliveryTarget);
  const activeHours = parseStoredActiveHours(record.activeHours);
  return {
    id: record.id,
    mutation: record.mutation,
    atMs: record.atMs,
    ...(typeof record.schedule === "string" ? { schedule: record.schedule } : {}),
    ...(typeof record.label === "string" ? { label: record.label } : {}),
    ...(deliveryTarget ? { deliveryTarget } : {}),
    ...(typeof record.timeZone === "string" ? { timeZone: record.timeZone } : {}),
    ...(typeof record.prompt === "string" ? { prompt: record.prompt } : {}),
    ...(typeof record.agentId === "string" ? { agentId: record.agentId } : {}),
    ...(activeHours ? { activeHours } : {}),
    ...(record.quiet === true ? { quiet: true } : {}),
    ...(typeof record.ownerId === "string" ? { ownerId: record.ownerId } : {})
  };
}

function parseStoredActiveHours(value: unknown): INeonHeartbeatActiveHours | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const start = record["start"];
  const end = record["end"];
  return typeof start === "string" && typeof end === "string" ? { start, end } : undefined;
}

type TNeonCronInputResolution<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

/**
 * Scheduled-turn fields of an `add`, validated and normalized: a known zone and
 * agent, a bounded redacted prompt, a well-formed active-hours window. Other
 * mutations may not carry them; the fields stay as the job was added.
 */
function resolveScheduledTurnFields(
  input: IResolveNeonCronMutationInput,
  options: IResolveNeonCronMutationOptions
): TNeonCronInputResolution<TNeonCronScheduledTurnFields> {
  const given = (["timeZone", "prompt", "agentId", "activeHours", "quiet", "ownerId"] as const)
    .filter((key) => input[key] !== undefined);
  if (input.mutation !== "add") {
    return given.length > 0
      ? { ok: false, reason: `${given.join(", ")} can only be set when the job is added` }
      : { ok: true, value: {} };
  }

  let timeZone: string | undefined;
  if (input.timeZone !== undefined) {
    timeZone = input.timeZone.trim();
    if (!isNeonValidTimeZone(timeZone)) {
      return { ok: false, reason: `unknown time zone: ${redactText(timeZone)}` };
    }
  }

  let prompt: string | undefined;
  if (input.prompt !== undefined) {
    prompt = redactText(input.prompt.replace(/\r\n?/gu, "\n").trim());
    if (prompt.length === 0 || prompt.length > promptMaxLength) {
      return { ok: false, reason: `prompt must be 1-${promptMaxLength} characters` };
    }
  }

  let agentId: string | undefined;
  if (input.agentId !== undefined) {
    agentId = (options.agentProfiles
      ? resolveNeonAgentProfile(input.agentId.trim(), options.agentProfiles)
      : resolveNeonAgentProfile(input.agentId.trim()))?.id;
    if (!agentId) {
      return { ok: false, reason: `unknown agent: ${redactText(input.agentId.trim())}` };
    }
  }

  let activeHours: INeonHeartbeatActiveHours | undefined;
  if (input.activeHours !== undefined) {
    activeHours = parseActiveHoursInput(input.activeHours);
    if (!activeHours) {
      return { ok: false, reason: "active hours need HH:MM-HH:MM with different start and end" };
    }
  }

  let ownerId: string | undefined;
  if (input.ownerId !== undefined) {
    ownerId = input.ownerId.trim();
    if (!ownerIdPattern.test(ownerId)) {
      return { ok: false, reason: "owner id must use 1-80 letters, digits, dots, underscores, or hyphens" };
    }
  }

  return {
    ok: true,
    value: {
      ...(timeZone ? { timeZone } : {}),
      ...(prompt ? { prompt } : {}),
      ...(agentId ? { agentId } : {}),
      ...(activeHours ? { activeHours } : {}),
      ...(input.quiet === true ? { quiet: true } : {}),
      ...(ownerId ? { ownerId } : {})
    }
  };
}

function parseActiveHoursInput(raw: string): INeonHeartbeatActiveHours | undefined {
  const [start, end, extra] = raw.trim().split("-");
  const startMin = parseNeonHeartbeatActiveHoursTime({ allow24: false }, start);
  const endMin = parseNeonHeartbeatActiveHoursTime({ allow24: true }, end);
  if (extra !== undefined || start === undefined || end === undefined || startMin === null || endMin === null ||
      startMin === endMin) {
    return undefined;
  }
  return { start, end };
}

/**
 * A schedule as it will be stored: parsed, an `at:` wall-clock time resolved in
 * the job zone (minute precision, UTC instant), and proven to have a run after
 * `nowMs`. Legacy UTC cron expressions without zone keep their seed semantics and
 * only need to parse.
 */
function resolveScheduleInput(
  raw: string,
  zone: INeonCronScheduleZone,
  nowMs: number
): TNeonCronInputResolution<string> {
  const trimmed = raw.trim().replace(/\s+/gu, " ");
  let schedule = trimmed;
  if (trimmed.startsWith(NEON_CRON_AT_PREFIX)) {
    const at = trimmed.slice(NEON_CRON_AT_PREFIX.length).trim();
    const timeZone = zone.timeZone ?? "UTC";
    const wall = wallClockAtPattern.exec(at);
    const atMs = wall
      ? resolveNeonZonedWallClockMs({
          year: Number(wall[1]),
          month: Number(wall[2]),
          day: Number(wall[3]),
          hour: Number(wall[4]),
          minute: Number(wall[5])
        }, timeZone)
      : undefined;
    if (wall && atMs === undefined) {
      return { ok: false, reason: `at:${at} does not exist in ${timeZone} (invalid date or clock change)` };
    }
    if (atMs !== undefined) {
      schedule = `${NEON_CRON_AT_PREFIX}${new Date(atMs).toISOString()}`;
    }
  }

  const parsed = parseNeonCronSchedule(schedule);
  if (parsed.kind === "invalid") {
    return { ok: false, reason: parsed.reason };
  }
  // Only cron expressions honour active hours; storing them on a one-shot or
  // an interval would promise a window the daemon ignores.
  if (zone.activeHours && parsed.kind !== "cron") {
    return { ok: false, reason: "active hours apply to cron expressions only" };
  }
  if (parsed.kind === "at") {
    const minuteMs = Math.floor(parsed.atMs / 60_000) * 60_000;
    return minuteMs > nowMs
      ? { ok: true, value: `${NEON_CRON_AT_PREFIX}${new Date(minuteMs).toISOString()}` }
      : { ok: false, reason: `${trimmed} lies in the past` };
  }
  if (parsed.kind === "cron" && (zone.timeZone !== undefined || zone.activeHours !== undefined) &&
      computeNeonNextRunAtMs(schedule, nowMs, zone) === undefined) {
    return {
      ok: false,
      reason: zone.activeHours ? "the schedule has no upcoming run inside its active hours" : "the schedule has no upcoming run"
    };
  }
  return { ok: true, value: schedule };
}

/** Tolerant parse of a persisted delivery target; normalization drops anything invalid. */
function parseNeonCronDeliveryTarget(value: unknown): INeonChannelRouteRef | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  return normalizeNeonChannelRoute({
    channel: typeof record["channel"] === "string" ? record["channel"] : undefined,
    accountId: typeof record["accountId"] === "string" ? record["accountId"] : undefined,
    to: typeof record["to"] === "string" ? record["to"] : undefined,
    threadId: typeof record["threadId"] === "string" ? record["threadId"] : undefined,
    chatType: typeof record["chatType"] === "string" ? record["chatType"] : undefined
  });
}

function isCronMutation(value: unknown): value is TNeonCronJobMutation {
  return (
    value === "add" ||
    value === "update" ||
    value === "remove" ||
    value === "enable" ||
    value === "disable"
  );
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof (error as { readonly code?: unknown }).code === "string" &&
    (error as { readonly code: string }).code === code
  );
}
