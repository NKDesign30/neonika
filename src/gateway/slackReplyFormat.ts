// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// Agent Markdown to Slack mrkdwn.
//
// Agents answer in CommonMark. Slack's `text` field speaks mrkdwn: single
// asterisks for bold, `<url|label>` links, no headings, and `&`, `<`, `>` must
// arrive as entities everywhere, code included.

import { chunkDiscordText } from "./discordChunk.js";

/** Slack accepts far more, but long single messages get truncated in clients. */
const slackReplyMaxChars = 3_500;
/** The chunker's line cap exists for Discord's collapsed tall messages; Slack has none. */
const slackReplyMaxLines = 1_000;

const codeSegmentPattern = /(```[\s\S]*?```|`[^`\n]+`)/g;
const boldOpen = "\u0001";
const boldClose = "\u0002";

export function formatNeonSlackMrkdwn(markdown: string): string {
  return markdown
    .split(codeSegmentPattern)
    .map((segment, index) => (index % 2 === 1 ? formatCodeSegment(segment) : formatProseSegment(segment)))
    .join("");
}

/** Split a formatted reply into messages Slack shows in full, keeping code fences balanced. */
export function chunkNeonSlackReply(text: string): readonly string[] {
  return chunkDiscordText(text, { maxChars: slackReplyMaxChars, maxLines: slackReplyMaxLines });
}

function formatCodeSegment(segment: string): string {
  // Slack prints a fence's language tag as the first line of the block.
  return escapeSlackEntities(segment.replace(/^```[^\n`]*\n/, "```\n"));
}

function formatProseSegment(segment: string): string {
  return escapeSlackEntities(segment)
    .replace(/!?\[([^\]\n]+)\]\((https?:(?:[^()\s]|\([^()\s]*\))+)\)/g, "<$2|$1>")
    .replace(/^(\s*)[-*]\s+/gm, "$1• ")
    .replace(/\*\*\*([^\n*]+?)\*\*\*/g, `${boldOpen}_$1_${boldClose}`)
    .replace(/\*\*([^\n]+?)\*\*/g, `${boldOpen}$1${boldClose}`)
    // `__bold__` stays as written: in agent prose double underscores are names
    // (`__init__.py`) far more often than emphasis.
    .replace(/(?<![*\w])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![*\w])/g, "_$1_")
    .replace(/~~([^\n]+?)~~/g, "~$1~")
    .replace(/^#{1,6}\s+(.+?)\s*#*$/gm, (_match, title: string) => {
      return `${boldOpen}${title.replaceAll(boldOpen, "").replaceAll(boldClose, "")}${boldClose}`;
    })
    .replaceAll(boldOpen, "*")
    .replaceAll(boldClose, "*");
}

function escapeSlackEntities(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
