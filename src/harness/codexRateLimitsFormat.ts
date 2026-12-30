// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

export const NEON_CODEX_USAGE_LIMIT_TIME_ZONE = "Europe/Berlin";

/** The user-facing notice for an exhausted Codex plan, in German, Europe/Berlin time. */
export function formatNeonCodexUsageLimitNotice(retryAt: Date | undefined): string {
  const head = "Das Codex-Kontingent ist gerade aufgebraucht.";

  if (!retryAt || !Number.isFinite(retryAt.getTime())) {
    return head;
  }

  const stamp = formatBerlinStamp(retryAt);
  return `${head} Wieder verfügbar ab ${stamp.time}, ${stamp.date} (${NEON_CODEX_USAGE_LIMIT_TIME_ZONE}).`;
}

const berlinStampFormat = new Intl.DateTimeFormat("de-DE", {
  timeZone: NEON_CODEX_USAGE_LIMIT_TIME_ZONE,
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
});

export function formatBerlinStamp(date: Date): { readonly time: string; readonly date: string } {
  const parts = new Map(berlinStampFormat.formatToParts(date).map((part) => [part.type, part.value]));
  return {
    time: `${parts.get("hour") ?? "00"}:${parts.get("minute") ?? "00"}`,
    date: `${parts.get("day") ?? "00"}.${parts.get("month") ?? "00"}.`
  };
}
