// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

/**
 * Cron schedule parsing + next-run computation (rebuild-native, pure).
 *
 * neonika stores a job's schedule as a single `schedule: string`: `manual-only`,
 * `every-<N>m|h|d`, a one-shot `at:` time or a 5-field cron expression. This
 * module parses it and computes the next slot and the latest due window.
 *
 * Deliberately rebuild-native instead of pulling `croner` as a dependency
 * (consistent with the no-new-dep posture that blocks the media utilities):
 * no supply chain, no croner year-rollback workarounds, fully deterministic and
 * `nowMs`-driven for tests.
 *
 * Intentional reductions vs upstream `src/cron/schedule.ts` (cite for parity):
 * - A cron expression is matched in UTC unless the job names an IANA zone; then
 *   `computeNeonNextZonedCronSlot` matches the zone's wall clock across DST.
 * - No seconds field, no month/weekday names (numeric 5-field only).
 * - A one-shot is `at:<ISO time with Z or offset>`. A wall-clock time without
 *   an offset is resolved in the job zone before it is stored (cronStore.ts).
 * Standard Vixie day-of-month vs day-of-week OR-semantics is honored.
 *
 * Pure: no I/O, no side effect, no gate. The real consumer is
 * `resolveNeonCronDueWindow` in cronStoreSnapshot.ts, whose `nextRunAt` the
 * cron daemon tick reads through `isCronJobDue` (neonAutomation.ts).
 */

import {
  isNeonWallMinuteWithinActiveHours,
  type INeonHeartbeatActiveHours
} from "./heartbeatActiveHours.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_LOOKAHEAD_DAYS = 366;

export interface INeonCronFields {
  readonly minute: ReadonlySet<number>;
  readonly hour: ReadonlySet<number>;
  readonly dayOfMonth: ReadonlySet<number>;
  readonly month: ReadonlySet<number>;
  readonly dayOfWeek: ReadonlySet<number>;
  readonly dayOfMonthRestricted: boolean;
  readonly dayOfWeekRestricted: boolean;
}

export type TNeonCronSchedule =
  | { readonly kind: "manual" }
  | { readonly kind: "interval"; readonly intervalMs: number }
  | { readonly kind: "cron"; readonly fields: INeonCronFields }
  | { readonly kind: "at"; readonly atMs: number }
  | { readonly kind: "invalid"; readonly reason: string };

/** Where a schedule is read: the zone of its wall clock and the hours it may run in. */
export interface INeonCronScheduleZone {
  /** IANA zone. Absent means UTC, the behaviour of jobs stored before zones existed. */
  readonly timeZone?: string;
  /** Wall-clock window in `timeZone`; only cron expressions honour it. */
  readonly activeHours?: INeonHeartbeatActiveHours;
}

const INTERVAL_PATTERN = /^every-(\d+)(m|h|d)$/;
/** Prefix of a one-shot schedule: `at:<ISO time>`. */
export const NEON_CRON_AT_PREFIX = "at:";
const ABSOLUTE_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u;

const INTERVAL_UNIT_MS: Record<"m" | "h" | "d", number> = {
  m: MINUTE_MS,
  h: HOUR_MS,
  d: DAY_MS
};

export function parseNeonCronSchedule(schedule: string): TNeonCronSchedule {
  const trimmed = schedule.trim();
  if (trimmed.length === 0) {
    return { kind: "invalid", reason: "empty schedule" };
  }
  if (trimmed === "manual-only") {
    return { kind: "manual" };
  }
  if (trimmed.startsWith(NEON_CRON_AT_PREFIX)) {
    return parseNeonOneShotSchedule(trimmed.slice(NEON_CRON_AT_PREFIX.length).trim());
  }

  const intervalMatch = INTERVAL_PATTERN.exec(trimmed);
  if (intervalMatch) {
    const amount = Number(intervalMatch[1]);
    const unit = intervalMatch[2] as "m" | "h" | "d";
    if (!Number.isInteger(amount) || amount <= 0) {
      return { kind: "invalid", reason: `invalid interval amount: ${trimmed}` };
    }
    return { kind: "interval", intervalMs: amount * INTERVAL_UNIT_MS[unit] };
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    return {
      kind: "invalid",
      reason: `expected manual-only, every-<N>m|h|d, at:<ISO time>, or a 5-field cron expression (got ${parts.length} fields)`
    };
  }

  const [minuteSpec, hourSpec, domSpec, monthSpec, dowSpec] = parts as [
    string,
    string,
    string,
    string,
    string
  ];

  const minute = parseCronField(minuteSpec, 0, 59);
  const hour = parseCronField(hourSpec, 0, 23);
  const dayOfMonth = parseCronField(domSpec, 1, 31);
  const month = parseCronField(monthSpec, 1, 12);
  const dayOfWeek = parseDayOfWeekField(dowSpec);

  if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek) {
    return { kind: "invalid", reason: `invalid cron field in: ${trimmed}` };
  }

  return {
    kind: "cron",
    fields: {
      minute,
      hour,
      dayOfMonth,
      month,
      dayOfWeek,
      dayOfMonthRestricted: domSpec !== "*",
      dayOfWeekRestricted: dowSpec !== "*"
    }
  };
}

/**
 * Earliest scheduled time strictly after `afterMs`. For interval, that is
 * `afterMs + intervalMs`. For cron, the next minute-boundary match within a
 * bounded look-ahead window: in UTC, or on the wall clock of `zone.timeZone`
 * (inside `zone.activeHours` when given). A one-shot has its single time, or
 * nothing once that time is not after `afterMs`. `undefined` for manual /
 * invalid / no match.
 */
export function computeNeonNextRunAtMs(
  schedule: string,
  afterMs: number,
  zone: INeonCronScheduleZone = {}
): number | undefined {
  const parsed = parseNeonCronSchedule(schedule);
  switch (parsed.kind) {
    case "manual":
    case "invalid":
      return undefined;
    case "interval":
      return afterMs + parsed.intervalMs;
    case "at":
      return parsed.atMs > afterMs ? parsed.atMs : undefined;
    case "cron":
      return zone.timeZone === undefined && zone.activeHours === undefined
        ? computeNextCronMatchMs(parsed.fields, afterMs)
        : computeNeonNextZonedCronSlot(schedule, afterMs, zone.timeZone ?? "UTC", zone.activeHours)?.atMs;
  }
}

/** A missed window older than this is skipped instead of run late. */
export const neonCronMaxCatchUpMs = 24 * HOUR_MS;

export interface INeonCronDueWindow {
  /** The latest scheduled time in (`afterMs`, `nowMs`] that is at most `maxCatchUpMs` old. */
  readonly dueAtMs?: number;
  /** The first scheduled time after `nowMs`. */
  readonly nextAtMs?: number;
}

/**
 * Which window a schedule runs for at `nowMs`, given the last window that ran
 * (or the anchor it counts from). After downtime only the most recent missed
 * window runs; earlier ones are passed over, and a window older than
 * `maxCatchUpMs` does not run at all. Without a due window, `nextAtMs` is the
 * first one ahead.
 */
export function resolveNeonCronDueWindow(
  schedule: string,
  afterMs: number,
  nowMs: number,
  zone: INeonCronScheduleZone = {},
  maxCatchUpMs: number = neonCronMaxCatchUpMs
): INeonCronDueWindow {
  const first = computeNeonNextRunAtMs(schedule, afterMs, zone);
  if (first === undefined || first > nowMs) {
    return first === undefined ? {} : { nextAtMs: first };
  }
  const floorMs = nowMs - Math.max(0, maxCatchUpMs);
  const parsed = parseNeonCronSchedule(schedule);
  if (parsed.kind === "interval") {
    const latest = first + Math.floor((nowMs - first) / parsed.intervalMs) * parsed.intervalMs;
    const next = latest + parsed.intervalMs;
    return latest >= floorMs ? { dueAtMs: latest, nextAtMs: next } : { nextAtMs: next };
  }
  // `first` is at or before now, so the latest slot at or before now lies after
  // `afterMs`; only the catch-up bound can still rule it out.
  const latest =
    parsed.kind === "cron"
      ? computeLatestCronSlotMs(parsed.fields, nowMs, floorMs, zone.timeZone ?? "UTC", zone.activeHours)
      : first >= floorMs
        ? first
        : undefined;
  const next = computeNeonNextRunAtMs(schedule, nowMs, zone);
  return {
    ...(latest !== undefined ? { dueAtMs: latest } : {}),
    ...(next !== undefined ? { nextAtMs: next } : {})
  };
}

/**
 * Latest cron occurrence in [`notBeforeMs`, `atOrBeforeMs`] on the wall clock
 * of `timeZone`, inside `activeHours` when given. The mirror of
 * `computeNeonNextZonedCronSlot`: it walks wall days, hours and minutes
 * backwards from `atOrBeforeMs`, so its cost depends on the distance to the
 * answer, not on how many slots the catch-up window holds. Wall times resolve
 * to their first instant, so the walk meets instants in descending order and
 * the first one at or before `atOrBeforeMs` is the latest.
 */
function computeLatestCronSlotMs(
  fields: INeonCronFields,
  atOrBeforeMs: number,
  notBeforeMs: number,
  timeZone: string,
  activeHours?: INeonHeartbeatActiveHours
): number | undefined {
  if (!isNeonValidTimeZone(timeZone) || notBeforeMs > atOrBeforeMs) {
    return undefined;
  }
  const hours = [...fields.hour].sort((left, right) => right - left);
  const minutes = [...fields.minute].sort((left, right) => right - left);
  const start = resolveNeonZonedWallClock(atOrBeforeMs, timeZone);
  const floor = resolveNeonZonedWallClock(notBeforeMs, timeZone);
  const firstDay = Date.UTC(start.year, start.month - 1, start.day);
  const lastDay = Date.UTC(floor.year, floor.month - 1, floor.day) - DAY_MS;

  for (let dayMs = firstDay; dayMs >= lastDay; dayMs -= DAY_MS) {
    const day = new Date(dayMs);
    if (!fields.month.has(day.getUTCMonth() + 1) || !dayMatches(fields, day)) {
      continue;
    }
    for (const hour of hours) {
      // Later wall hours of the first day lie after `atOrBeforeMs`; the margin
      // keeps a repeated autumn hour, whose first instant is earlier, in reach.
      if (dayMs === firstDay && hour > start.hour + 3) {
        continue;
      }
      for (const minute of minutes) {
        if (activeHours && !isNeonWallMinuteWithinActiveHours(activeHours, hour * 60 + minute)) {
          continue;
        }
        const wall = { year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate(), hour, minute };
        const atMs = resolveNeonZonedWallClockMs(wall, timeZone);
        if (atMs === undefined || atMs > atOrBeforeMs) {
          continue;
        }
        return atMs >= notBeforeMs ? atMs : undefined;
      }
    }
  }
  return undefined;
}

/**
 * A one-shot that never runs again: its window ran (`lastRunAtMs` at or after
 * its time) or its time lies beyond the catch-up bound. False for every other
 * schedule kind.
 */
export function isNeonCronOneShotFinished(
  schedule: string,
  lastRunAtMs: number | undefined,
  nowMs: number,
  maxCatchUpMs: number = neonCronMaxCatchUpMs
): boolean {
  const parsed = parseNeonCronSchedule(schedule);
  if (parsed.kind !== "at") {
    return false;
  }
  return (lastRunAtMs !== undefined && lastRunAtMs >= parsed.atMs) || parsed.atMs < nowMs - Math.max(0, maxCatchUpMs);
}

/**
 * Is a schedule due at `nowMs` given the last run? A cron/interval job is due
 * when its next scheduled time after the last run is at or before now. A
 * cron-expr job that never ran is conservatively NOT due (needs an explicit
 * seed/force) so loading a catalog cannot surprise-fire.
 */
export function isNeonCronScheduleDue(
  schedule: string,
  nowMs: number,
  lastRunAtMs?: number
): boolean {
  const parsed = parseNeonCronSchedule(schedule);
  if (parsed.kind === "manual" || parsed.kind === "invalid") {
    return false;
  }
  if (parsed.kind === "at") {
    // The time itself is the anchor; once a run at or after it exists, it is done.
    return parsed.atMs <= nowMs && (lastRunAtMs === undefined || lastRunAtMs < parsed.atMs);
  }
  if (lastRunAtMs === undefined) {
    // No anchor: interval is due immediately; cron-expr waits for a seed.
    return parsed.kind === "interval";
  }
  const next = computeNeonNextRunAtMs(schedule, lastRunAtMs);
  return next !== undefined && next <= nowMs;
}

export function describeNeonCronSchedule(schedule: string, timeZone = "UTC"): string {
  const parsed = parseNeonCronSchedule(schedule);
  switch (parsed.kind) {
    case "manual":
      return "manual-only (no automatic run)";
    case "interval":
      return `interval: every ${Math.round(parsed.intervalMs / MINUTE_MS)}m`;
    case "cron":
      return `cron (${timeZone}): ${schedule.trim()}`;
    case "at":
      return `one-shot: ${new Date(parsed.atMs).toISOString()}`;
    case "invalid":
      return `invalid: ${parsed.reason}`;
  }
}

function parseNeonOneShotSchedule(raw: string): TNeonCronSchedule {
  if (!ABSOLUTE_AT_PATTERN.test(raw)) {
    return {
      kind: "invalid",
      reason: `at: needs an ISO time with Z or an offset (got "${raw}"); cron-add resolves a wall-clock time in the job zone`
    };
  }
  const atMs = Date.parse(raw);
  return Number.isFinite(atMs) ? { kind: "at", atMs } : { kind: "invalid", reason: `invalid at: time: ${raw}` };
}

function computeNextCronMatchMs(fields: INeonCronFields, afterMs: number): number | undefined {
  // First candidate = next minute boundary strictly after afterMs.
  let t = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const deadline = t + MAX_LOOKAHEAD_DAYS * DAY_MS;
  // Hard iteration guard (belt-and-suspenders against a logic bug).
  let guard = 0;
  const maxGuard = MAX_LOOKAHEAD_DAYS * 1440 + 1440;

  while (t <= deadline && guard < maxGuard) {
    guard += 1;
    const d = new Date(t);
    const month = d.getUTCMonth() + 1;

    if (!fields.month.has(month)) {
      t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(fields, d)) {
      t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
      continue;
    }
    if (!fields.hour.has(d.getUTCHours())) {
      t = Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth(),
        d.getUTCDate(),
        d.getUTCHours() + 1,
        0,
        0,
        0
      );
      continue;
    }
    if (!fields.minute.has(d.getUTCMinutes())) {
      t += MINUTE_MS;
      continue;
    }
    return t;
  }
  return undefined;
}

function dayMatches(fields: INeonCronFields, d: Date): boolean {
  const domOk = fields.dayOfMonth.has(d.getUTCDate());
  const dowOk = fields.dayOfWeek.has(d.getUTCDay());
  // Vixie semantics: when BOTH day-of-month and day-of-week are restricted,
  // a match on EITHER qualifies. When only one is restricted, it must match.
  if (fields.dayOfMonthRestricted && fields.dayOfWeekRestricted) {
    return domOk || dowOk;
  }
  if (fields.dayOfMonthRestricted) {
    return domOk;
  }
  if (fields.dayOfWeekRestricted) {
    return dowOk;
  }
  return true;
}

function parseDayOfWeekField(spec: string): ReadonlySet<number> | undefined {
  // Accept 0-7 (both 0 and 7 = Sunday), normalize 7 -> 0 to match getUTCDay().
  const raw = parseCronField(spec, 0, 7);
  if (!raw) {
    return undefined;
  }
  const normalized = new Set<number>();
  for (const value of raw) {
    normalized.add(value === 7 ? 0 : value);
  }
  return normalized;
}

function parseCronField(spec: string, min: number, max: number): ReadonlySet<number> | undefined {
  const values = new Set<number>();
  for (const rawPart of spec.split(",")) {
    const part = rawPart.trim();
    if (part.length === 0) {
      return undefined;
    }

    let rangePart = part;
    let step = 1;
    const slash = part.indexOf("/");
    if (slash >= 0) {
      const stepValue = Number(part.slice(slash + 1));
      if (!Number.isInteger(stepValue) || stepValue <= 0) {
        return undefined;
      }
      step = stepValue;
      rangePart = part.slice(0, slash);
    }

    let lo: number;
    let hi: number;
    if (rangePart === "*") {
      lo = min;
      hi = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2) {
        return undefined;
      }
      const a = Number(bounds[0]);
      const b = Number(bounds[1]);
      if (!Number.isInteger(a) || !Number.isInteger(b)) {
        return undefined;
      }
      lo = a;
      hi = b;
    } else {
      const single = Number(rangePart);
      if (!Number.isInteger(single)) {
        return undefined;
      }
      lo = single;
      // "N/step" (single value with a step) runs from N up to max, per cron.
      hi = slash >= 0 ? max : single;
    }

    if (lo < min || hi > max || lo > hi) {
      return undefined;
    }
    for (let value = lo; value <= hi; value += step) {
      values.add(value);
    }
  }
  return values.size > 0 ? values : undefined;
}

export interface INeonZonedWallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

/** One cron occurrence: the instant it fires and its wall-clock identity in the job's zone. */
export interface INeonZonedCronSlot {
  readonly atMs: number;
  /** Stable per wall-clock minute, e.g. `2027-03-29T07:30@Europe/Berlin`. */
  readonly windowKey: string;
}

const zonedFormatters = new Map<string, Intl.DateTimeFormat>();

export function isNeonValidTimeZone(timeZone: string): boolean {
  if (timeZone.trim().length === 0) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

export function resolveNeonZonedWallClock(ms: number, timeZone: string): INeonZonedWallClock {
  let formatter = zonedFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    });
    zonedFormatters.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(new Date(ms));
  const read = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value);
  return { year: read("year"), month: read("month"), day: read("day"), hour: read("hour"), minute: read("minute") };
}

export function formatNeonZonedWindowKey(wall: INeonZonedWallClock, timeZone: string): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)}T${pad(wall.hour)}:${pad(wall.minute)}@${timeZone}`;
}

/**
 * First instant at which `wall` is shown in `timeZone`. A wall time inside a
 * spring-forward gap does not exist and returns `undefined`; one inside the
 * autumn overlap exists twice and resolves to the earlier instant, so a job runs
 * once per wall-clock minute.
 */
export function resolveNeonZonedWallClockMs(wall: INeonZonedWallClock, timeZone: string): number | undefined {
  const naive = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  // Offsets a day either side cover both sides of any transition near `naive`.
  const candidates = new Set(
    [naive - DAY_MS, naive, naive + DAY_MS].map((probe) => naive - zonedOffsetMs(probe, timeZone))
  );
  let first: number | undefined;
  for (const candidate of candidates) {
    if (sameWallClock(resolveNeonZonedWallClock(candidate, timeZone), wall) &&
        (first === undefined || candidate < first)) {
      first = candidate;
    }
  }
  return first;
}

/**
 * Next cron occurrence strictly after `afterMs`, matched against the wall clock
 * of `timeZone`. A nonexistent wall time (spring forward) is skipped; a repeated
 * one (fall back) fires once, at its first occurrence. With `activeHours`, wall
 * times outside that window are not occurrences at all. `undefined` for non-cron
 * schedules, an unknown zone or no match within the look-ahead window.
 */
export function computeNeonNextZonedCronSlot(
  schedule: string,
  afterMs: number,
  timeZone: string,
  activeHours?: INeonHeartbeatActiveHours
): INeonZonedCronSlot | undefined {
  const parsed = parseNeonCronSchedule(schedule);
  if (parsed.kind !== "cron" || !isNeonValidTimeZone(timeZone)) {
    return undefined;
  }
  const { fields } = parsed;
  const hours = [...fields.hour].sort((left, right) => left - right);
  const minutes = [...fields.minute].sort((left, right) => left - right);
  const start = resolveNeonZonedWallClock(afterMs, timeZone);
  const firstDay = Date.UTC(start.year, start.month - 1, start.day);

  for (let offset = 0; offset <= MAX_LOOKAHEAD_DAYS; offset += 1) {
    const day = new Date(firstDay + offset * DAY_MS);
    if (!fields.month.has(day.getUTCMonth() + 1) || !dayMatches(fields, day)) {
      continue;
    }
    for (const hour of hours) {
      // Earlier wall hours of the first day cannot lie after `afterMs`. Zones
      // shift by at most a few hours, so the margin keeps the overlap correct.
      if (offset === 0 && hour < start.hour - 3) {
        continue;
      }
      for (const minute of minutes) {
        if (activeHours && !isNeonWallMinuteWithinActiveHours(activeHours, hour * 60 + minute)) {
          continue;
        }
        const wall = {
          year: day.getUTCFullYear(),
          month: day.getUTCMonth() + 1,
          day: day.getUTCDate(),
          hour,
          minute
        };
        const atMs = resolveNeonZonedWallClockMs(wall, timeZone);
        if (atMs !== undefined && atMs > afterMs) {
          return { atMs, windowKey: formatNeonZonedWindowKey(wall, timeZone) };
        }
      }
    }
  }
  return undefined;
}

function zonedOffsetMs(ms: number, timeZone: string): number {
  const wall = resolveNeonZonedWallClock(ms, timeZone);
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute) -
    Math.floor(ms / MINUTE_MS) * MINUTE_MS;
}

function sameWallClock(left: INeonZonedWallClock, right: INeonZonedWallClock): boolean {
  return left.year === right.year && left.month === right.month && left.day === right.day &&
    left.hour === right.hour && left.minute === right.minute;
}
