// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// Display formatting helpers. Pure, no DOM, easy to unit test.

import type { Locale } from "../i18n/index.js";

export function fmtTokens(n: number): string {
  if (!Number.isFinite(n)) return "0";
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}K`;
  return String(Math.round(n));
}

export function fmtCost(n: number): string {
  if (!Number.isFinite(n)) return "$0.00";
  return `$${n.toFixed(2)}`;
}

export function fmtInt(n: number): string {
  if (!Number.isFinite(n)) return "0";
  return Math.round(n).toLocaleString("en-US");
}

// Compact relative time from an ISO timestamp ("now", "4m", "2h", "3d").
export function relativeTime(iso: string | undefined, nowMs: number = Date.parse(referenceNow())): string {
  if (!iso) return "—";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "—";
  const diff = Math.max(0, nowMs - then);
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return "now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.floor(hr / 24);
  return `${day}d`;
}

// Forward-looking counterpart to relativeTime: "in 4m", "in 2h", or "now"
// once the moment has arrived. For schedules (next run, next tick).
export function relativeUntil(iso: string | undefined, nowMs: number = Date.parse(referenceNow())): string {
  if (!iso) return "—";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "—";
  const diff = then - nowMs;
  if (diff < 45_000) return "now";
  // Round, don't floor: 50s away is "in 1m", never the nonsensical "in 0m".
  const min = Math.max(1, Math.round(diff / 60_000));
  if (min < 60) return `in ${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `in ${hr}h`;
  return `in ${Math.floor(hr / 24)}d`;
}

// Indirection so callers can stub "now" in tests without touching Date globals.
let nowProvider: () => string = () => new Date().toISOString();
export function setNowProvider(fn: () => string): void {
  nowProvider = fn;
}
export function referenceNow(): string {
  return nowProvider();
}

// Locale-aware formatting for operator views. Times are shown in the viewer's
// time zone, like every other timestamp in Mission Control.
const LOCALE_TAGS: Readonly<Record<Locale, string>> = { en: "en-GB", de: "de-DE", sl: "sl-SI" };

export function fmtNumber(n: number, locale: Locale): string {
  if (!Number.isFinite(n)) return "0";
  return Math.round(n).toLocaleString(LOCALE_TAGS[locale]);
}

// "Fr., 13.11., 18:48": weekday, date and minute.
export function fmtDateTime(iso: string | undefined, locale: Locale): string {
  const date = parseDate(iso);
  if (!date) return "—";
  return new Intl.DateTimeFormat(LOCALE_TAGS[locale], {
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

// "Mi., 03.06., 09:00 MESZ": the wall clock of a given IANA zone, for schedules
// that run in their own zone. "—" for a zone the browser does not know.
export function fmtZonedDateTime(iso: string | undefined, locale: Locale, timeZone: string): string {
  const date = parseDate(iso);
  if (!date) return "—";
  try {
    return new Intl.DateTimeFormat(LOCALE_TAGS[locale], {
      weekday: "short",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone,
      timeZoneName: "short",
    }).format(date);
  } catch {
    return "—";
  }
}

// "18:48:09", for log lines.
export function fmtClock(iso: string | undefined, locale: Locale): string {
  const date = parseDate(iso);
  if (!date) return "—";
  return new Intl.DateTimeFormat(LOCALE_TAGS[locale], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

// "vor 4 Min." / "in 2 Std.": past and future, in the viewer's language.
export function fmtRelative(iso: string | undefined, locale: Locale, nowMs: number = Date.parse(referenceNow())): string {
  const date = parseDate(iso);
  if (!date) return "—";
  const diffSec = Math.round((date.getTime() - nowMs) / 1000);
  const abs = Math.abs(diffSec);
  const format = new Intl.RelativeTimeFormat(LOCALE_TAGS[locale], { numeric: "auto", style: "short" });
  if (abs < 45) return format.format(0, "second");
  if (abs < 3600) return format.format(Math.round(diffSec / 60), "minute");
  if (abs < 86_400) return format.format(Math.round(diffSec / 3600), "hour");
  const days = diffSec / 86_400;
  if (Math.abs(days) < 30) return format.format(Math.round(days), "day");
  if (Math.abs(days) < 365) return format.format(Math.round(days / 30), "month");
  return format.format(Math.round(days / 365), "year");
}

function parseDate(iso: string | undefined): Date | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export function shortTime(iso: string | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString("en-US", { hour12: false });
}

export function titleCase(value: string): string {
  if (!value) return value;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

// Collapse consecutive identical items (by caller-defined key) into one entry
// with a repeat count — event floods ("Assistant stream" × 40) become a single
// line. Only adjacent runs collapse; order is preserved and the first item of
// each run (the newest, lists render newest-first) represents the group.
export interface ICollapsedRun<T> {
  readonly item: T;
  readonly count: number;
}
export function collapseConsecutive<T>(items: readonly T[], keyOf: (item: T) => string): readonly ICollapsedRun<T>[] {
  const groups: ICollapsedRun<T>[] = [];
  let currentKey: string | undefined;
  for (const item of items) {
    const key = keyOf(item);
    const last = groups[groups.length - 1];
    if (last !== undefined && key === currentKey) {
      groups[groups.length - 1] = { item: last.item, count: last.count + 1 };
    } else {
      groups.push({ item, count: 1 });
      currentKey = key;
    }
  }
  return groups;
}
