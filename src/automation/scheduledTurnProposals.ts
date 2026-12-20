// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { redactText } from "../harness/redaction.js";
import { truncateUtf16Safe } from "../text/utf16Safe.js";
import { NEON_CRON_AT_PREFIX, parseNeonCronSchedule } from "./cronSchedule.js";
import { resolveNeonCronDefaultTimeZone, resolveNeonCronMutation } from "./cronStore.js";
import type { INeonHeartbeatActiveHours } from "./heartbeatActiveHours.js";
import {
  describeNeonScheduledTurnSchedule,
  formatNeonScheduledTurnWhen,
  resolveNeonCronMinimumGapMinutes
} from "./scheduledTurnDescribe.js";
import { formatNeonScheduledTurnProposalMarker } from "./scheduledTurnMarker.js";

// Schedules an agent proposes on the owner's request. A proposal is inert: it
// has no owner and no channel and never runs. The Discord tap binds it to the
// run that emitted its marker (that run's channel, the owner who asked) and
// shows a confirmation card; only the owner's click turns it into a cron-store
// job. `cron-propose` runs in the agent's workspace and cannot know who asked,
// so it never chooses an owner or a channel.
//
// Pattern reference (rebuilt, no code copied): OpenClaw
// src/agents/tools/cron-tool.ts and docs/automation/cron-jobs/how-it-works.md
// ("Promoting": confirm the sentence before the job exists).

export const neonScheduledTurnMaxActivePerOwner = 10;
export const neonScheduledTurnMinGapMinutes = 30;
export const neonScheduledTurnProposalTtlMs = 30 * 60_000;
/**
 * The owner's card shows the whole prompt, and a Discord message holds 2000
 * characters. A longer prompt is refused, never shortened on the card: the
 * click confirms exactly what will run.
 */
export const neonScheduledTurnProposalPromptMaxLength = 1000;

const proposalIdPattern = /^sp[0-9a-f]{10}$/u;
const labelMaxLength = 80;
const labelFromPromptLength = 60;
const defaultLabel = "Geplanter Lauf";
// Control and format characters (zero-width, bidi overrides) could hide or
// reorder text on the card; tab and newline stay allowed.
const hiddenCharacterPattern = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\p{Cf}]/u;
const casAttempts = 5;

export class NeonScheduledTurnProposalInputError extends Error {
  override readonly name = "NeonScheduledTurnProposalInputError";
}

export type TNeonScheduledTurnProposalState = "presented" | "activated" | "discarded";

/** Set once by the Discord tap when a run's reply carries the proposal marker. */
export interface INeonScheduledTurnProposalClaim {
  readonly runId: string;
  /** Discord user who may press the buttons: the owner's linked account. */
  readonly ownerUserId: string;
  readonly accountId: string;
  readonly guildId: string;
  /** The job's post target: the run's channel, never a thread. */
  readonly channelId: string;
  readonly agentId: string;
  readonly claimedAt: string;
  /** End of the card's buttons. */
  readonly expiresAt: string;
  readonly state: TNeonScheduledTurnProposalState;
  readonly activateCustomId?: string;
  readonly discardCustomId?: string;
  readonly cardMessageId?: string;
  readonly jobId?: string;
}

export interface INeonScheduledTurnProposal {
  readonly id: string;
  readonly revision: number;
  readonly createdAt: string;
  /** An unclaimed proposal is dead after this instant. */
  readonly expiresAt: string;
  readonly label: string;
  readonly prompt: string;
  /** Cron-store form, already validated: `30 7 * * 1-5` or `at:<ISO instant>`. */
  readonly schedule: string;
  readonly timeZone: string;
  readonly activeHours?: INeonHeartbeatActiveHours;
  readonly quiet: boolean;
  /** „Jeden Montag–Freitag um 07:30 (Europe/Berlin)“ */
  readonly sentence: string;
  readonly claim?: INeonScheduledTurnProposalClaim;
}

export type TNeonScheduledTurnProposalSchedule =
  | { readonly kind: "cron"; readonly expr: string }
  | { readonly kind: "at"; readonly at: string };

export interface INeonScheduledTurnProposalInput {
  readonly schedule: TNeonScheduledTurnProposalSchedule;
  readonly prompt: string;
  readonly label?: string;
  /** IANA zone; defaults to the operator's cron zone. */
  readonly timeZone?: string;
  /** `HH:MM-HH:MM` wall clock in the zone. */
  readonly activeHours?: string;
  readonly quiet?: boolean;
}

export interface IBuildNeonScheduledTurnProposalOptions {
  readonly nowMs: number;
  readonly defaultTimeZone: string;
  readonly createId?: () => string;
}

export interface INeonScheduledTurnProposalStore {
  create(input: INeonScheduledTurnProposalInput, options: IBuildNeonScheduledTurnProposalOptions): INeonScheduledTurnProposal;
  get(id: string): INeonScheduledTurnProposal | undefined;
  list(): readonly INeonScheduledTurnProposal[];
  /** Compare-and-set on `revision`; `undefined` when another writer was first. */
  save(
    previous: INeonScheduledTurnProposal,
    claim: INeonScheduledTurnProposalClaim
  ): INeonScheduledTurnProposal | undefined;
  /** Re-reads and retries `change` until a write lands; an `undefined` change leaves the proposal alone. */
  mutateClaim(
    id: string,
    change: (current: INeonScheduledTurnProposal) => INeonScheduledTurnProposalClaim | undefined
  ): INeonScheduledTurnProposal | undefined;
}

export interface INeonCronProposeContext {
  readonly projectRoot: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly nowMs?: number;
}

export interface INeonCronProposeOutcome {
  readonly exitCode: 0 | 1;
  readonly output: string;
}

export function isNeonScheduledTurnProposalId(value: string): boolean {
  return proposalIdPattern.test(value);
}

/** Not yet activated or dismissed and its card (or, unshown, the proposal) has not expired. */
export function isNeonScheduledTurnProposalAwaitingOwner(proposal: INeonScheduledTurnProposal, nowMs: number): boolean {
  if (!proposal.claim) {
    return Date.parse(proposal.expiresAt) > nowMs;
  }
  return proposal.claim.state === "presented" && Date.parse(proposal.claim.expiresAt) > nowMs;
}

export function resolveNeonScheduledTurnProposalPath(projectRoot: string): string {
  return join(resolve(projectRoot), "state", "cron", "schedule-proposals.jsonl");
}

/**
 * Validate a proposal with the cron store's own `add` rules (zone, one-shot
 * time, active hours, a run still ahead), then the stricter limits for jobs an
 * agent proposes: a 5-field cron at least 30 minutes apart or a one-shot, and
 * a prompt the card can show completely.
 */
export function buildNeonScheduledTurnProposal(
  input: INeonScheduledTurnProposalInput,
  options: IBuildNeonScheduledTurnProposalOptions
): INeonScheduledTurnProposal {
  const rawPrompt = input.prompt.replace(/\r\n?/gu, "\n").trim();
  if (hiddenCharacterPattern.test(rawPrompt) || (input.label !== undefined && hiddenCharacterPattern.test(input.label))) {
    throw new NeonScheduledTurnProposalInputError("--prompt and --text must not contain invisible control or formatting characters");
  }
  const prompt = redactText(rawPrompt);
  if (prompt.length === 0 || prompt.length > neonScheduledTurnProposalPromptMaxLength) {
    throw new NeonScheduledTurnProposalInputError(
      `--prompt is ${prompt.length} characters; the owner's card shows the whole prompt, so keep it between 1 and ${neonScheduledTurnProposalPromptMaxLength}`
    );
  }
  if (input.schedule.kind === "cron" && parseNeonCronSchedule(input.schedule.expr).kind !== "cron") {
    throw new NeonScheduledTurnProposalInputError("--cron needs a 5-field cron expression (minute hour day month weekday)");
  }
  const id = options.createId?.() ?? `sp${randomBytes(5).toString("hex")}`;
  const timeZone = (input.timeZone ?? options.defaultTimeZone).trim();
  const label = normalizeLabel(input.label) ?? normalizeLabel(prompt.slice(0, labelFromPromptLength)) ?? defaultLabel;
  const resolved = resolveNeonCronMutation([], {
    id,
    mutation: "add",
    atMs: options.nowMs,
    schedule: input.schedule.kind === "cron" ? input.schedule.expr : `${NEON_CRON_AT_PREFIX}${input.schedule.at.trim()}`,
    label,
    timeZone,
    prompt,
    ...(input.activeHours !== undefined ? { activeHours: input.activeHours } : {}),
    ...(input.quiet === true ? { quiet: true } : {})
  });
  if (!resolved.ok) {
    throw new NeonScheduledTurnProposalInputError(resolved.reason.replace(/^job "[^"]*": /u, ""));
  }
  const schedule = resolved.event.schedule ?? "";
  assertNeonScheduledTurnProposalLimits(schedule);
  return {
    id,
    revision: 0,
    createdAt: new Date(options.nowMs).toISOString(),
    expiresAt: new Date(options.nowMs + neonScheduledTurnProposalTtlMs).toISOString(),
    label,
    prompt,
    schedule,
    timeZone,
    ...(resolved.event.activeHours ? { activeHours: resolved.event.activeHours } : {}),
    quiet: input.quiet === true,
    sentence: describeNeonScheduledTurnSchedule(schedule, timeZone)
  };
}

/**
 * A stored proposal as a card may show and activate it, re-checked with the
 * rules `cron-propose` applied: schedule, zone, active hours, prompt and label
 * validated again, prompt and label redacted, the sentence recomputed. Any
 * process with write access to the project can append to the proposal file,
 * so nothing read from it is shown as written. Undefined when the stored
 * revision would not pass `cron-propose` at `nowMs`.
 */
export function revalidateNeonScheduledTurnProposal(
  proposal: INeonScheduledTurnProposal,
  nowMs: number
): INeonScheduledTurnProposal | undefined {
  let rebuilt: INeonScheduledTurnProposal;
  try {
    rebuilt = buildNeonScheduledTurnProposal(
      {
        schedule: proposal.schedule.startsWith(NEON_CRON_AT_PREFIX)
          ? { kind: "at", at: proposal.schedule.slice(NEON_CRON_AT_PREFIX.length) }
          : { kind: "cron", expr: proposal.schedule },
        prompt: proposal.prompt,
        label: proposal.label,
        timeZone: proposal.timeZone,
        ...(proposal.activeHours ? { activeHours: `${proposal.activeHours.start}-${proposal.activeHours.end}` } : {}),
        quiet: proposal.quiet
      },
      { nowMs, defaultTimeZone: proposal.timeZone, createId: () => proposal.id }
    );
  } catch (error) {
    if (error instanceof NeonScheduledTurnProposalInputError) {
      return undefined;
    }
    throw error;
  }
  const { activeHours: _storedHours, ...stored } = proposal;
  return {
    ...stored,
    label: rebuilt.label,
    prompt: rebuilt.prompt,
    schedule: rebuilt.schedule,
    timeZone: rebuilt.timeZone,
    ...(rebuilt.activeHours ? { activeHours: rebuilt.activeHours } : {}),
    quiet: rebuilt.quiet,
    sentence: rebuilt.sentence
  };
}

/** A proposed cron schedule's runs lie at least 30 minutes apart; a one-shot always fits. */
export function assertNeonScheduledTurnProposalLimits(schedule: string): void {
  const parsed = parseNeonCronSchedule(schedule);
  if (parsed.kind === "at") {
    return;
  }
  if (parsed.kind !== "cron") {
    throw new NeonScheduledTurnProposalInputError("--cron needs a 5-field cron expression (minute hour day month weekday)");
  }
  const gap = resolveNeonCronMinimumGapMinutes(parsed.fields);
  if (gap < neonScheduledTurnMinGapMinutes) {
    throw new NeonScheduledTurnProposalInputError(
      `Runs must be at least ${neonScheduledTurnMinGapMinutes} minutes apart; "${schedule}" is ${gap} minutes at its closest`
    );
  }
}

/**
 * Proposals live next to the cron store as an append-only JSONL of whole
 * proposal revisions; the highest revision of an id wins. The agent's CLI only
 * ever appends new ids, the tap is the only writer of later revisions.
 */
export function openNeonScheduledTurnProposalStore(projectRoot: string): INeonScheduledTurnProposalStore {
  const path = resolveNeonScheduledTurnProposalPath(projectRoot);
  const append = (proposal: INeonScheduledTurnProposal): void => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify(proposal)}\n`, { encoding: "utf8", mode: 0o600 });
  };
  const list = (): readonly INeonScheduledTurnProposal[] => [...readProposals(path).values()];
  const get = (id: string): INeonScheduledTurnProposal | undefined =>
    isNeonScheduledTurnProposalId(id) ? readProposals(path).get(id) : undefined;
  const save = (
    previous: INeonScheduledTurnProposal,
    claim: INeonScheduledTurnProposalClaim
  ): INeonScheduledTurnProposal | undefined => {
    if (get(previous.id)?.revision !== previous.revision) {
      return undefined;
    }
    const next: INeonScheduledTurnProposal = { ...previous, revision: previous.revision + 1, claim };
    append(next);
    return next;
  };

  return {
    create(input, options) {
      const proposal = buildNeonScheduledTurnProposal(input, options);
      if (get(proposal.id)) {
        throw new Error("Scheduled turn proposal id collision; retry the command");
      }
      append(proposal);
      return proposal;
    },
    get,
    list,
    save,
    mutateClaim(id, change) {
      for (let attempt = 0; attempt < casAttempts; attempt += 1) {
        const current = get(id);
        if (!current) {
          return undefined;
        }
        const claim = change(current);
        if (!claim) {
          return current;
        }
        const saved = save(current, claim);
        if (saved) {
          return saved;
        }
      }
      throw new Error(`Scheduled turn proposal ${id} changed concurrently ${casAttempts} times`);
    }
  };
}

/**
 * `cron-propose`: the agent's entry point. It records an inert proposal and
 * prints the marker line; owner and channel are bound later by the owner's
 * click, so it accepts neither.
 */
export function runNeonCronProposeCommand(
  args: readonly string[],
  context: INeonCronProposeContext
): INeonCronProposeOutcome {
  try {
    const input = parseCronProposeArgs(args);
    const env = context.env ?? process.env;
    const proposal = openNeonScheduledTurnProposalStore(context.projectRoot).create(input, {
      nowMs: context.nowMs ?? Date.now(),
      defaultTimeZone: resolveNeonCronDefaultTimeZone(env)
    });
    return { exitCode: 0, output: renderProposal(proposal) };
  } catch (error) {
    if (error instanceof NeonScheduledTurnProposalInputError) {
      return { exitCode: 1, output: `cron-propose rejected: ${redactText(error.message)}\n${cronProposeUsage}` };
    }
    throw error;
  }
}

const cronProposeUsage =
  "Usage: cron-propose (--cron \"<minute hour day month weekday>\" | --at YYYY-MM-DDTHH:MM) --prompt \"<text>\" [--text \"<short name>\"] [--tz <IANA zone>] [--active-hours HH:MM-HH:MM] [--quiet]";
const proposeValueFlags = new Set(["--cron", "--at", "--tz", "--active-hours", "--prompt", "--text", "--config-root"]);
const proposeRefusedFlags = new Set(["--owner", "--owner-id", "--channel", "--guild", "--agent", "--account"]);

function parseCronProposeArgs(args: readonly string[]): INeonScheduledTurnProposalInput {
  const values = new Map<string, string>();
  let quiet = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (proposeRefusedFlags.has(arg)) {
      throw new NeonScheduledTurnProposalInputError(
        `cron-propose does not take ${arg}; the owner's confirmation binds owner and channel`
      );
    }
    if (arg === "--quiet") {
      quiet = true;
      continue;
    }
    if (!proposeValueFlags.has(arg)) {
      throw new NeonScheduledTurnProposalInputError(`Unknown cron-propose argument: ${arg}`);
    }
    const value = args[index + 1];
    if (value === undefined) {
      throw new NeonScheduledTurnProposalInputError(`${arg} needs a value`);
    }
    values.set(arg, value);
    index += 1;
  }
  const cron = values.get("--cron");
  const at = values.get("--at");
  if ((cron === undefined) === (at === undefined)) {
    throw new NeonScheduledTurnProposalInputError("Give exactly one of --cron or --at");
  }
  const prompt = values.get("--prompt");
  if (prompt === undefined || prompt.trim().length === 0) {
    throw new NeonScheduledTurnProposalInputError("--prompt is required");
  }
  const label = values.get("--text");
  const timeZone = values.get("--tz");
  const activeHours = values.get("--active-hours");
  return {
    schedule: cron !== undefined ? { kind: "cron", expr: cron } : { kind: "at", at: at ?? "" },
    prompt,
    ...(label !== undefined ? { label } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
    ...(activeHours !== undefined ? { activeHours } : {}),
    quiet
  };
}

function renderProposal(proposal: INeonScheduledTurnProposal): string {
  return [
    `Proposal ${proposal.id} recorded. Nothing runs yet.`,
    `Card sentence: ${proposal.sentence}: ${proposal.label}`,
    ...(proposal.activeHours ? [`Active hours: ${proposal.activeHours.start}-${proposal.activeHours.end}`] : []),
    `Ping: ${proposal.quiet ? "no" : "yes"}`,
    "End your final answer with exactly this line; the owner then sees Aktivieren and Verwerfen:",
    formatNeonScheduledTurnProposalMarker(proposal.id),
    `Unshown proposals expire at ${formatNeonScheduledTurnWhen(Date.parse(proposal.expiresAt), proposal.timeZone)}.`
  ].join("\n");
}

function normalizeLabel(raw: string | undefined): string | undefined {
  const label = truncateUtf16Safe(redactText((raw ?? "").replace(/\s+/gu, " ").trim()), labelMaxLength);
  return label.length > 0 ? label : undefined;
}

function readProposals(path: string): ReadonlyMap<string, INeonScheduledTurnProposal> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return new Map();
    }
    throw error;
  }
  const proposals = new Map<string, INeonScheduledTurnProposal>();
  for (const line of raw.split("\n")) {
    const proposal = line.trim().length > 0 ? parseProposal(line) : undefined;
    const current = proposal ? proposals.get(proposal.id) : undefined;
    // A revision is written once; a second line with the same revision lost the race.
    if (proposal && (!current || proposal.revision > current.revision)) {
      proposals.set(proposal.id, proposal);
    }
  }
  return proposals;
}

function parseProposal(line: string): INeonScheduledTurnProposal | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const proposal = value as Partial<Record<keyof INeonScheduledTurnProposal, unknown>>;
  const valid = typeof proposal.id === "string" && isNeonScheduledTurnProposalId(proposal.id) &&
    typeof proposal.revision === "number" && Number.isInteger(proposal.revision) &&
    typeof proposal.createdAt === "string" && typeof proposal.expiresAt === "string" &&
    typeof proposal.label === "string" && typeof proposal.prompt === "string" &&
    typeof proposal.schedule === "string" && typeof proposal.timeZone === "string" &&
    typeof proposal.sentence === "string" && typeof proposal.quiet === "boolean" &&
    (proposal.claim === undefined || isClaim(proposal.claim));
  return valid ? value as INeonScheduledTurnProposal : undefined;
}

function isClaim(value: unknown): value is INeonScheduledTurnProposalClaim {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const claim = value as Partial<Record<keyof INeonScheduledTurnProposalClaim, unknown>>;
  return typeof claim.runId === "string" && typeof claim.ownerUserId === "string" &&
    typeof claim.channelId === "string" && typeof claim.guildId === "string" &&
    typeof claim.accountId === "string" && typeof claim.agentId === "string" &&
    typeof claim.expiresAt === "string" &&
    (claim.state === "presented" || claim.state === "activated" || claim.state === "discarded");
}
