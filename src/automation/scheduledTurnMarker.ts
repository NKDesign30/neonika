// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// The grammar the agent writes, next to the parser that reads it: instruction
// and parser are one contract, and the round-trip test feeds the instruction's
// example back through the parser. This module imports nothing so both the
// harness and the reply loop can use it without an import cycle.

/** Appended to a reply whose schedule marker produced no card. */
export const neonScheduledTurnMissingProposalNote = "-# Kein Vorschlag gefunden.";

export const NEON_SCHEDULED_TURN_MARKER_INSTRUCTION =
  "When the requester asks for a reminder or a recurring check, run from the Neonika project root " +
  '`node dist/src/cli.js cron-propose --cron "<minute hour day month weekday>" --text "<short name>" --prompt "<instruction for the scheduled turn>"` ' +
  "(one-shot: --at YYYY-MM-DDTHH:MM; the operator's default time zone unless --tz <IANA zone>; optional --active-hours HH:MM-HH:MM and --quiet). " +
  "Runs must be at least 30 minutes apart; the command takes no owner or channel and nothing runs yet. " +
  "After `cron-propose` printed a proposal id, end your final answer with exactly one line " +
  '<NEON_SCHEDULE_PROPOSAL id="sp0123456789" /> using that id; Neonika shows the owner a card with Aktivieren and Verwerfen, ' +
  "and nothing runs before the owner clicks Aktivieren. Use at most one such marker per answer " +
  "and never call a scheduled turn active before the owner clicked Aktivieren.";

export interface INeonScheduledTurnMarker {
  readonly proposalId: string;
}

export interface INeonScheduledTurnMarkerParseResult {
  /** Reply text with every schedule marker removed. */
  readonly text: string;
  /** The first well-formed proposal marker, if one exists. */
  readonly marker?: INeonScheduledTurnMarker;
  readonly markerCount: number;
}

/** The line the agent ends its answer with once `cron-propose` printed an id. */
export function formatNeonScheduledTurnProposalMarker(proposalId: string): string {
  return `<NEON_SCHEDULE_PROPOSAL id="${proposalId}" />`;
}

// Lenient on the shapes a model writes by accident: upper or lower case,
// spaces inside the brackets, a missing slash, single quotes and HTML-escaped
// brackets or quotes. The id itself stays strict.
const markerOpen = String.raw`(?:<|&lt;)\s*`;
const markerClose = String.raw`\s*\/?\s*(?:>|&gt;)`;
const markerQuote = String.raw`(?:"|'|&quot;|&#0?34;|&#0?39;|&apos;)`;
const markerPattern = new RegExp(
  `${markerOpen}NEON_SCHEDULE_PROPOSAL\\s+id\\s*=\\s*${markerQuote}(sp[0-9a-f]{10})${markerQuote}${markerClose}`,
  "giu"
);
// Everything else that starts like a schedule marker, closed or not, up to the
// end of its line: it never reaches Discord as raw syntax.
const looseMarkerPattern = /(?:<|&lt;)\s*\/?\s*NEON_SCHEDULE[\w-]*[^\n<>]*?(?:>|&gt;|$)/gimu;

export function parseNeonScheduledTurnMarker(text: string): INeonScheduledTurnMarkerParseResult {
  let marker: INeonScheduledTurnMarker | undefined;
  let markerCount = 0;
  const cleaned = text
    .replace(markerPattern, (_match, proposalId: string) => {
      markerCount += 1;
      marker ??= { proposalId: proposalId.toLowerCase() };
      return "";
    })
    .replace(looseMarkerPattern, () => {
      markerCount += 1;
      return "";
    });
  return {
    text: cleaned.replace(/\n{3,}/gu, "\n\n").trim(),
    ...(marker ? { marker } : {}),
    markerCount
  };
}
