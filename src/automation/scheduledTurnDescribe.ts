// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { parseNeonCronSchedule, type INeonCronFields } from "./cronSchedule.js";

// How a scheduled turn reads for its owner: „Jeden Montag–Freitag um 07:30
// (Europe/Berlin)“. Owner-facing text only; the stored cron-store schedule
// stays the truth. Shapes the sentence cannot say plainly fall back to the
// expression itself instead of a vague paraphrase.

export type TNeonScheduledTurnDescribeStyle = "long" | "short";

const weekdayOrder = [1, 2, 3, 4, 5, 6, 0] as const;
const weekdayNames: Readonly<Record<number, { readonly long: string; readonly short: string }>> = {
  0: { long: "Sonntag", short: "So" },
  1: { long: "Montag", short: "Mo" },
  2: { long: "Dienstag", short: "Di" },
  3: { long: "Mittwoch", short: "Mi" },
  4: { long: "Donnerstag", short: "Do" },
  5: { long: "Freitag", short: "Fr" },
  6: { long: "Samstag", short: "Sa" }
};
const monthNames = [
  "Januar", "Februar", "März", "April", "Mai", "Juni",
  "Juli", "August", "September", "Oktober", "November", "Dezember"
] as const;
const maxListedTimes = 4;
const maxListedDays = 5;
const maxListedMonths = 4;
const minutesPerDay = 24 * 60;

/**
 * A cron-store schedule (`30 7 * * 1-5` or `at:<ISO instant>`) as a German
 * phrase in `timeZone`; the long form names the zone.
 */
export function describeNeonScheduledTurnSchedule(
  schedule: string,
  timeZone: string,
  style: TNeonScheduledTurnDescribeStyle = "long"
): string {
  const parsed = parseNeonCronSchedule(schedule);
  if (parsed.kind === "at") {
    return describeOneShot(parsed.atMs, timeZone, style);
  }
  const phrase = parsed.kind === "cron" ? describeCronFields(parsed.fields, style) : undefined;
  if (!phrase) {
    return style === "long" ? `Nach Zeitplan „${schedule}“ (${timeZone})` : `„${schedule}“`;
  }
  return style === "long" ? `${phrase} (${timeZone})` : phrase;
}

/**
 * Smallest wall-clock gap between two runs of a 5-field cron, in minutes. The
 * gap across midnight is counted as if both days fire, which errs towards the
 * stricter answer.
 */
export function resolveNeonCronMinimumGapMinutes(fields: INeonCronFields): number {
  const times = listTimesOfDay(fields);
  const first = times[0];
  const last = times[times.length - 1];
  if (first === undefined || last === undefined || times.length === 1) {
    return minutesPerDay;
  }
  let gap = minutesPerDay - last + first;
  for (let index = 1; index < times.length; index += 1) {
    gap = Math.min(gap, (times[index] ?? 0) - (times[index - 1] ?? 0));
  }
  return gap;
}

/** Local date and time of one instant, e.g. „Mo., 29.03., 07:30“. */
export function formatNeonScheduledTurnWhen(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("de-DE", {
    timeZone,
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(ms));
}

function describeOneShot(ms: number, timeZone: string, style: TNeonScheduledTurnDescribeStyle): string {
  if (style === "short") {
    return `einmalig ${formatNeonScheduledTurnWhen(ms, timeZone)}`;
  }
  const date = new Intl.DateTimeFormat("de-DE", {
    timeZone,
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    year: "numeric"
  }).format(new Date(ms));
  const time = new Intl.DateTimeFormat("de-DE", { timeZone, hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
  return `Einmalig am ${date} um ${time} (${timeZone})`;
}

function describeCronFields(fields: INeonCronFields, style: TNeonScheduledTurnDescribeStyle): string | undefined {
  const times = listTimesOfDay(fields);
  if (times.length === 0 || times.length > maxListedTimes) {
    return undefined;
  }
  const days = describeDays(fields, style);
  const months = describeMonths(fields);
  if (days === undefined || months === undefined) {
    return undefined;
  }
  const clock = joinGerman(times.map(formatClock));
  return [days, months, style === "long" ? `um ${clock}` : clock].filter((part) => part.length > 0).join(" ");
}

function describeDays(fields: INeonCronFields, style: TNeonScheduledTurnDescribeStyle): string | undefined {
  if (fields.dayOfMonthRestricted && fields.dayOfWeekRestricted) {
    return undefined;
  }
  if (fields.dayOfMonthRestricted) {
    const days = [...fields.dayOfMonth].sort((left, right) => left - right);
    if (days.length > maxListedDays) {
      return undefined;
    }
    const list = joinGerman(days.map((day) => `${day}.`));
    return style === "long" ? `Am ${list} jedes Monats` : `am ${list}`;
  }
  const weekdays = weekdayOrder.filter((day) => !fields.dayOfWeekRestricted || fields.dayOfWeek.has(day));
  if (weekdays.length === weekdayOrder.length) {
    return style === "long" ? "Jeden Tag" : "täglich";
  }
  const label = joinGerman(compressWeekdays(weekdays, style));
  return style === "long" ? `Jeden ${label}` : label;
}

function describeMonths(fields: INeonCronFields): string | undefined {
  if (fields.month.size === 12) {
    return "";
  }
  const months = [...fields.month].sort((left, right) => left - right);
  if (months.length > maxListedMonths) {
    return undefined;
  }
  return `im ${joinGerman(months.map((month) => monthNames[month - 1] ?? String(month)))}`;
}

/** Monday-first runs of three or more days become „Montag–Freitag“. */
function compressWeekdays(days: readonly number[], style: TNeonScheduledTurnDescribeStyle): readonly string[] {
  const name = (day: number): string => weekdayNames[day]?.[style] ?? String(day);
  const positions = days.map((day) => weekdayOrder.indexOf(day as (typeof weekdayOrder)[number]));
  const parts: string[] = [];
  let start = 0;
  for (let index = 1; index <= positions.length; index += 1) {
    if (index < positions.length && positions[index] === (positions[index - 1] ?? -2) + 1) {
      continue;
    }
    const run = days.slice(start, index);
    const first = run[0];
    const last = run[run.length - 1];
    if (first !== undefined && last !== undefined && run.length >= 3) {
      parts.push(`${name(first)}–${name(last)}`);
    } else {
      parts.push(...run.map(name));
    }
    start = index;
  }
  return parts;
}

function listTimesOfDay(fields: INeonCronFields): readonly number[] {
  const times: number[] = [];
  for (const hour of fields.hour) {
    for (const minute of fields.minute) {
      times.push(hour * 60 + minute);
    }
  }
  return times.sort((left, right) => left - right);
}

function formatClock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

function joinGerman(parts: readonly string[]): string {
  if (parts.length <= 1) {
    return parts[0] ?? "";
  }
  return `${parts.slice(0, -1).join(", ")} und ${parts[parts.length - 1] ?? ""}`;
}
