// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import type { TCodexHarnessEvent } from "./types.js";
import { truncateUtf16Safe } from "../text/utf16Safe.js";

interface IRedactionRule {
  readonly pattern: RegExp;
  readonly replacement: string;
}

// A rule is a regex replacement or, where a regex cannot stay linear, a scan.
type TRedactionStep = IRedactionRule | ((value: string) => string);

// Vendor token shapes adapted from OpenClaw src/logging/redact-patterns.ts
// (VENDOR_TOKEN_REDACT_PATTERNS, MIT, see THIRD_PARTY_NOTICES.md), narrowed to
// the services around Neon. Broad bare prefixes such as `sk_` or `am_` are left
// out on purpose: they would eat ordinary identifiers like `skills_list`.
const vendorTokenRules: readonly IRedactionRule[] = [
  {
    pattern: /\b(?:glpat|gldt|glptt|glrt|glft|glsoat|glimt|glagent|glwt|glffct|gloas)-[A-Za-z0-9._=-]{20,}/g,
    replacement: "[REDACTED_SECRET]"
  },
  { pattern: /\bGR1348941[A-Za-z0-9_-]{20,}/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /(_gitlab_session=)[A-Za-z0-9%._-]{20,}/g, replacement: "$1[REDACTED]" },
  {
    pattern: /https:\/\/hooks\.slack\.com\/(?:services\/T[A-Z0-9]+\/B[A-Z0-9]+|workflows\/T[A-Z0-9]+\/A[A-Z0-9]+\/[0-9]{17,19})\/[A-Za-z0-9]{20,}/g,
    replacement: "[REDACTED_WEBHOOK]"
  },
  {
    pattern: /https:\/\/discord(?:app)?\.com\/api\/webhooks\/[0-9]{17,20}\/[A-Za-z0-9_-]{60,}/g,
    replacement: "[REDACTED_WEBHOOK]"
  },
  // Google OAuth access tokens, refresh tokens and client secrets (Gmail/Calendar workers).
  { pattern: /\bya29\.[0-9A-Za-z_\-./+=]{10,}/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /(^|[^A-Za-z0-9_/])1\/\/0[0-9A-Za-z_\-./+=]{10,}/g, replacement: "$1[REDACTED_SECRET]" },
  { pattern: /\bGOCSPX-[A-Za-z0-9_-]{20,}/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\b(?:sk_live|sk_test|rk_live|rk_test)_[A-Za-z0-9]{10,}/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\bSG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\bx(?:keysib|smtpsib)-[a-f0-9]{64}-[A-Za-z0-9]{16}\b/g, replacement: "[REDACTED_SECRET]" },
  // Bounded and `=`-free body: an unbounded class that also contains the
  // terminator backtracks polynomially on long token-like runs.
  { pattern: /\bATATT[A-Za-z0-9+/_-]{20,300}=[A-Za-z0-9]{8}\b/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\bATCTT3xFfG[A-Za-z0-9+/_-]{20,300}=[A-Za-z0-9]{8}\b/g, replacement: "[REDACTED_SECRET]" },
  // ElevenLabs: `sk_` plus a long hex payload; the hex constraint keeps `sk_` identifiers readable.
  { pattern: /\bsk_[a-f0-9]{40,}\b/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\bnpm_[A-Za-z0-9]{30,}\b/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\bpypi-[A-Za-z0-9_-]{30,}/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\bdckr_(?:pat|oat)_[A-Za-z0-9_-]{27,32}\b/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\bsbp_[a-f0-9]{40}\b/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\bhf_[A-Za-z0-9]{30,}\b/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\btvly-[A-Za-z0-9_-]{10,}/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\bpplx-[A-Za-z0-9_-]{10,}/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\bgsk_[A-Za-z0-9_-]{10,}/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\bxai-[A-Za-z0-9]{30,}\b/g, replacement: "[REDACTED_SECRET]" },
  { pattern: /\br8_[A-Za-z0-9]{30,}\b/g, replacement: "[REDACTED_SECRET]" },
  // Telegram bot tokens: numeric bot id, colon, `AA` secret. The `AA` anchor keeps
  // Discord snowflakes followed by `:<session part>` out of reach. In a Bot API
  // URL (`/bot<id>:AA…`) there is no word boundary before the id.
  { pattern: /(?:\b|(?<=bot))\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/g, replacement: "[REDACTED_SECRET]" }
];

const redactionRules: readonly TRedactionStep[] = [
  // PEM and PGP private keys, also cut off before their END line: see
  // redactPrivateKeyBlocks. First, so no later rule echoes a fragment.
  redactPrivateKeyBlocks,
  // Digest, AWS4-HMAC-SHA256 and OAuth parameter lists: see
  // redactAuthorizationParameterLists. Before KEY=VALUE, which would take
  // `Credential=…,` with its comma and end the list early.
  redactAuthorizationParameterLists,
  {
    // KEY=VALUE / KEY: VALUE for token/secret/key/password-shaped keys. The `:`
    // alternation also catches `password: hunter2` and `API_KEY: foo`. The
    // key is the whole identifier run at a word start that contains a key word,
    // as before. The key word is found by a lazy lookahead and the run is then
    // consumed once, instead of `[A-Z0-9_]*KEYWORD[A-Z0-9_]*`, which backtracks
    // quadratically on long key-word runs. Keys of any length still match.
    // Before the vendor rules: a key name that itself looks like a vendor token
    // would otherwise be masked first and hide its value from this rule.
    pattern: /\b(?=[A-Z0-9_]*?(?:TOKEN|SECRET|API_KEY|APIKEY|PASSWORD|PASSWD|CREDENTIAL))([A-Z0-9_]+\s*[:=]\s*)[^\s"'`]+/gi,
    replacement: "$1[REDACTED]"
  },
  ...vendorTokenRules,
  {
    // URL-embedded credentials: proto://user:pass@host (postgres/https/redis/...).
    // Keeps the scheme + host, drops the userinfo. Runs before bare-token rules so
    // the password segment is gone before any sub-pattern can echo it. The
    // scheme is checked by a lookbehind from `://`, so only the run before each
    // `://` is read, once; a forward scheme run would be rescanned from every
    // word start inside `a+a+a+…`. The user may be empty (`redis://:pw@host`)
    // and the userinfo ends at the last `@` before the path, so an `@` inside
    // the password is covered. `?` and `#` stay allowed in the password:
    // connection strings carry them unencoded, and failing closed beats a
    // readable query.
    pattern: /(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]*:[^\s/]+@/gi,
    replacement: "[REDACTED]@"
  },
  {
    // GitHub personal access tokens: classic ghp_/gho_/ghu_/ghs_/ghr_ + fine-grained github_pat_.
    pattern: /\b(?:gh[oprsu]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: "[REDACTED_SECRET]"
  },
  {
    // Slack tokens: xoxb-/xoxa-/xoxe-/xoxp-/xoxr-/xoxs-... and app-level xapp- (Socket Mode).
    pattern: /\b(?:xox[abeprs]|xapp)-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED_SECRET]"
  },
  {
    // Google API keys: AIza + url-safe payload. Lengths vary across Google key families.
    pattern: /\bAIza[0-9A-Za-z_-]{30,50}\b/g,
    replacement: "[REDACTED_SECRET]"
  },
  // Bare base64url JWTs and JWEs of any length: see redactDottedTokens.
  (value) => redactDottedTokens(value, jwtShape),
  {
    pattern: /\b(sk-[A-Za-z0-9_-]{16,})\b/g,
    replacement: "[REDACTED_SECRET]"
  },
  // Discord bot tokens (id, timestamp, HMAC) of any length: see redactDottedTokens.
  (value) => redactDottedTokens(value, discordBotTokenShape),
  {
    // Bearer tokens, also on a folded header line (`Authorization: Bearer\n  …`).
    // Runs before the Authorization rule, which would otherwise redact the bare
    // scheme word at the line end and leave the folded token behind.
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{18,}(?=$|[\s"'`,;])/gi,
    replacement: "Bearer [REDACTED]"
  },
  {
    // Authorization headers of any credential length. Only a registered scheme
    // word (Basic, Bearer, Digest, ...) followed by blanks on the same line stays
    // readable; its credential goes to the next delimiter. Anything else after
    // the separator, an unknown first word included, goes to the next delimiter
    // or the line end, so a credential is never mistaken for a scheme. A
    // backslash ends the value, so an escaped quote in a JSON string is never
    // split. Quoted keys and values (`"Authorization": "Basic …"`, Python and JS
    // dicts, escaped JSON) keep their quotes; a quoted key needs a quoted value,
    // so JSON numbers, null, lists and objects stay untouched. A credential on
    // a folded continuation line (newline, then indentation) still belongs to
    // the scheme. Fixed anchor, literal schemes, disjoint classes: linear.
    pattern:
      /\b((?:Proxy-)?Authorization(?:\\?["']\s*[:=]\s*\\?["']|\s*[:=]\s*(?:\\?["'])?))(?:((?:Basic|Bearer|Digest|Token|Negotiate|NTLM|HOBA|Mutual|AWS4-HMAC-SHA256|ApiKey|DPoP|OAuth)(?:[ \t]+|[ \t]*\r?\n[ \t]+))(?=[^\s"'`,;\\])[^\s"'`,;\\]+|[^\s"'`,;\\][^\r\n"'`,;\\]*)/gi,
    replacement: "$1$2[REDACTED]"
  },
  {
    pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    replacement: "[REDACTED_AWS_ACCESS_KEY_ID]"
  },
  {
    pattern: /\bop:\/\/[^\s"'`]+/gi,
    replacement: "[REDACTED_SECRET_REF]"
  },
  {
    pattern: /\b(Item\s+`)[A-Za-z0-9_-]{16,}(`)/gi,
    replacement: "$1[REDACTED_SECRET_REF]$2"
  },
  {
    pattern: /\b(Vault\s+`)[^`]+(`)/gi,
    replacement: "$1[REDACTED_SECRET_REF]$2"
  }
];

export function redactText(value: string): string {
  return redactionRules.reduce(
    (currentValue, step) => (typeof step === "function" ? step(currentValue) : currentValue.replace(step.pattern, step.replacement)),
    value
  );
}

// Dot-separated base64url tokens of any length: JWTs and JWEs (header starts
// with eyJ = base64 of `{"`) and Discord bot tokens (id, timestamp, HMAC). From
// each prefix at a word start the token is the run of [A-Za-z0-9_.-]; it is
// redacted whole when its first three segments reach their minimum lengths
// (the first counted after the prefix). Trailing dots stay, they end a
// sentence or a path.
//
// A scan instead of a regex: unbounded segments in a regex rescan a run like
// `eyJ-eyJ-…` from every prefix in it, which is quadratic, and bounded ones let
// longer tokens through. Here a match resumes behind its run, and a miss
// resumes behind the prefix's first segment: every prefix inside that segment
// shares the same following segments with a shorter first one and would miss
// too. Each segment is read by at most three prefixes.
interface IDottedTokenShape {
  /** The token prefix at a word start. */
  readonly prefix: RegExp;
  readonly prefixLength: number;
  readonly minSegmentLengths: readonly [number, number, number];
  /** JWE with `alg: dir`: an empty second segment, then iv and ciphertext. */
  readonly allowsEmptySecondSegment?: boolean;
}

const jwtShape: IDottedTokenShape = {
  prefix: /\beyJ/g,
  prefixLength: 3,
  minSegmentLengths: [10, 10, 10],
  allowsEmptySecondSegment: true
};
const discordBotTokenShape: IDottedTokenShape = { prefix: /\bM[TA]/g, prefixLength: 2, minSegmentLengths: [20, 6, 20] };

function redactDottedTokens(value: string, shape: IDottedTokenShape): string {
  const prefix = new RegExp(shape.prefix.source, "g");
  const [firstMin, secondMin, thirdMin] = shape.minSegmentLengths;
  let output = "";
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = prefix.exec(value)) !== null) {
    const start = match.index;
    const firstEnd = base64UrlRunEnd(value, start + shape.prefixLength);
    const secondEnd = value[firstEnd] === "." ? base64UrlRunEnd(value, firstEnd + 1) : -1;
    const thirdEnd = secondEnd !== -1 && value[secondEnd] === "." ? base64UrlRunEnd(value, secondEnd + 1) : -1;
    const firstFits = firstEnd - (start + shape.prefixLength) >= firstMin;
    const emptySecond = shape.allowsEmptySecondSegment === true && secondEnd === firstEnd + 1;
    // `header..iv.ciphertext.tag`: two segments of at least the third minimum
    // follow the empty one.
    const fourthEnd = emptySecond && value[thirdEnd] === "." ? base64UrlRunEnd(value, thirdEnd + 1) : -1;
    const isToken = emptySecond
      ? firstFits && thirdEnd - (secondEnd + 1) >= thirdMin && fourthEnd - (thirdEnd + 1) >= thirdMin
      : firstFits && secondEnd - (firstEnd + 1) >= secondMin && thirdEnd - (secondEnd + 1) >= thirdMin;

    if (!isToken) {
      prefix.lastIndex = Math.max(firstEnd, start + 1);
      continue;
    }

    let end = thirdEnd;
    while (end < value.length && (value[end] === "." || isBase64UrlChar(value.charCodeAt(end)))) {
      end += 1;
    }
    while (value[end - 1] === ".") {
      end -= 1;
    }
    output += `${value.slice(last, start)}[REDACTED_SECRET]`;
    last = end;
    prefix.lastIndex = end;
  }

  return last === 0 ? value : output + value.slice(last);
}

// Private key blocks: `-----BEGIN … PRIVATE KEY-----` (PEM) and `-----BEGIN PGP
// PRIVATE KEY BLOCK-----`. A block ends at the first END line behind it if that
// line closes a private key within 16 KiB. Otherwise the key was cut off (tool
// output is truncated before it is redacted): the rest of the header line goes,
// then every following armour line (blank, `Name: value` header, base64 of at
// least 16 characters, PGP checksum, and a shorter base64 line right behind a
// base64 line), and of a last line that starts with 16 base64 characters and
// then breaks off, the word it breaks off in. The minimum keeps a one-word line
// of prose behind the key readable. Lines may carry the decoration tool output
// adds: indentation, a line number, quote, comment or list marks in front, and
// quotes or commas behind (`cat -n`, YAML, Markdown quotes, JSON arrays). The next END line is searched once and reused by every header before
// it, so a run of headers without END stays linear.
const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/y;
const PRIVATE_KEY_MAX_BODY = 16_384;
// Decoration in front: marks, then an optional line number with its separator,
// then marks again. Digits only count with a separator behind them, so they
// never compete with the base64 run for the same characters.
const LINE_DECORATION = String.raw`[ \t>#*/|"']*(?:\d+[ \t:|\u2192]+)?[ \t>#*/|"']*`;
const LINE_TRAIL = String.raw`[ \t",;\\]*$`;
const ARMOUR_HEADER_LINE = new RegExp(`^${LINE_DECORATION}[A-Za-z][A-Za-z0-9-]*: `);
const BASE64_LINE = new RegExp(`^${LINE_DECORATION}(?:[A-Za-z0-9+/=]{16,}|=[A-Za-z0-9+/]{4})${LINE_TRAIL}`);
const BASE64_TAIL_LINE = new RegExp(`^${LINE_DECORATION}[A-Za-z0-9+/=]{1,15}${LINE_TRAIL}`);
const BASE64_PREFIX = new RegExp(`^${LINE_DECORATION}[A-Za-z0-9+/=]{16,}`);

// Keep original line offsets for explicitly selected source excerpts. If a
// different redaction rule collapses lines, never return a mislabeled window.
export function redactSourceText(value: string): string | undefined {
  const masked = redactText(redactPrivateKeyBlocks(value, true));
  return lineBreaks(masked) === lineBreaks(value) ? masked : undefined;
}

function lineBreaks(value: string): number {
  return value.match(/\n/g)?.length ?? 0;
}

function redactPrivateKeyBlocks(value: string, keepLines = false): string {
  const begin = new RegExp(PRIVATE_KEY_BEGIN.source, "g");
  let output = "";
  let last = 0;
  let nextEnd = -2;
  let match: RegExpExecArray | null;

  while ((match = begin.exec(value)) !== null) {
    const bodyStart = match.index + match[0].length;
    if (nextEnd !== -1 && nextEnd < bodyStart) {
      nextEnd = value.indexOf("-----END ", bodyStart);
    }
    let end = -1;
    if (nextEnd !== -1 && nextEnd - bodyStart <= PRIVATE_KEY_MAX_BODY) {
      PRIVATE_KEY_END.lastIndex = nextEnd;
      const endLine = PRIVATE_KEY_END.exec(value);
      end = endLine === null ? -1 : nextEnd + endLine[0].length;
    }
    if (end !== -1) {
      // A word glued to the END line goes along, like one glued before BEGIN.
      while (end < value.length && !isBlankOrLineBreak(value.charCodeAt(end))) {
        end += 1;
      }
    }
    if (end === -1) {
      end = cutOffKeyEnd(value, bodyStart);
    }
    // A header glued to the word before it takes that word along: a token cut
    // in half loses the prefix the later rules anchor on.
    let start = match.index;
    while (start > last && !isBlankOrLineBreak(value.charCodeAt(start - 1))) {
      start -= 1;
    }
    output += value.slice(last, start) + "[REDACTED_PRIVATE_KEY]";
    if (keepLines) output += value.slice(start, end).replace(/[^\r\n]+/gu, "");
    last = end;
    begin.lastIndex = end;
  }

  return last === 0 ? value : output + value.slice(last);
}

function cutOffKeyEnd(value: string, bodyStart: number): number {
  let index = lineEnd(value, bodyStart);
  let afterBase64 = false;
  while (index < value.length) {
    const next = value.startsWith("\r\n", index) ? index + 2 : index + 1;
    const end = lineEnd(value, next);
    const line = value.slice(next, end);
    const base64: boolean = BASE64_LINE.test(line) || (afterBase64 && BASE64_TAIL_LINE.test(line));
    if (base64 || line.trim() === "" || ARMOUR_HEADER_LINE.test(line)) {
      afterBase64 = base64;
      index = end;
      continue;
    }
    const prefix = BASE64_PREFIX.exec(line);
    if (prefix === null) {
      return index;
    }
    let stop = next + prefix[0].length;
    while (stop < end && !isBlankOrLineBreak(value.charCodeAt(stop))) {
      stop += 1;
    }
    return stop;
  }
  return index;
}

function lineEnd(value: string, from: number): number {
  let index = from;
  while (index < value.length && value[index] !== "\n" && value[index] !== "\r") {
    index += 1;
  }
  return index;
}

function isBlankOrLineBreak(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

// Authorization schemes whose credential is a parameter list: Digest
// (`username="…", response="…"`), AWS4-HMAC-SHA256 (`Credential=…, Signature=…`)
// and OAuth 1.0 (`oauth_token="…", oauth_signature="…"`). The whole list goes,
// and quotes around it stay, so a header inside a JSON string keeps it
// parseable. Each parameter value is quoted (`"…"`, or `\"…\"` inside an
// escaped string) or a bare run; a quote left open runs to the line end. The
// scan resumes behind the list: linear.
const AUTHORIZATION_PARAMETER_LIST =
  /\b(?:Proxy-)?Authorization(?:\\?["']\s*[:=]\s*\\?["']|\s*[:=]\s*(?:\\?["'])?)(?:Digest|AWS4-HMAC-SHA256|OAuth)[ \t]+/gi;

function redactAuthorizationParameterLists(value: string): string {
  const header = new RegExp(AUTHORIZATION_PARAMETER_LIST.source, "gi");
  let output = "";
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = header.exec(value)) !== null) {
    const listStart = match.index + match[0].length;
    const listEnd = parameterListEnd(value, listStart);
    if (listEnd === -1) {
      continue;
    }
    output += `${value.slice(last, listStart)}[REDACTED]`;
    last = listEnd;
    header.lastIndex = listEnd;
  }

  return last === 0 ? value : output + value.slice(last);
}

// End of `name=value(, name=value)*` from `from`, or -1 when no parameter starts there.
function parameterListEnd(value: string, from: number): number {
  let index = from;
  let end = -1;

  for (;;) {
    const nameStart = index;
    while (index < value.length && isBase64UrlChar(value.charCodeAt(index))) {
      index += 1;
    }
    if (index === nameStart) {
      return end;
    }
    index = skipBlanks(value, index);
    if (value[index] !== "=") {
      return end;
    }
    const valueEnd = parameterValueEnd(value, skipBlanks(value, index + 1));
    if (valueEnd === -1) {
      return end;
    }
    end = valueEnd;
    index = skipBlanks(value, valueEnd);
    if (value[index] !== ",") {
      return end;
    }
    index = skipBlanks(value, index + 1);
  }
}

function parameterValueEnd(value: string, from: number): number {
  const escapedQuote = value.startsWith('\\"', from);
  if (escapedQuote || value[from] === '"') {
    let index = from + (escapedQuote ? 2 : 1);
    while (index < value.length && value[index] !== "\n" && value[index] !== "\r") {
      if (escapedQuote ? value.startsWith('\\"', index) : value[index] === '"') {
        return index + (escapedQuote ? 2 : 1);
      }
      index += 1;
    }
    return index;
  }

  let index = from;
  while (index < value.length && !PARAMETER_VALUE_STOPS.has(value[index] ?? "")) {
    index += 1;
  }
  return index === from ? -1 : index;
}

const PARAMETER_VALUE_STOPS = new Set([",", '"', "'", "\\", " ", "\t", "\n", "\r"]);

function skipBlanks(value: string, from: number): number {
  let index = from;
  while (value[index] === " " || value[index] === "\t") {
    index += 1;
  }
  return index;
}

function base64UrlRunEnd(value: string, from: number): number {
  let index = from;
  while (index < value.length && isBase64UrlChar(value.charCodeAt(index))) {
    index += 1;
  }
  return index;
}

function isBase64UrlChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45;
}

// Filesystem roots / path-shaped strings are NOT caught by redactText (they are
// not secret-shaped), but they leak machine layout and usernames, so snapshot
// previews strip them too. Shared by every snapshot projector (activity, indexer,
// transcript) so the path-strip rule lives in exactly one place.
const SNAPSHOT_PATH_PATTERN =
  /(^|[\s"'`=])(?:\/Users\/|\/home\/|\/tmp\/|\/private\/tmp\/|\/var\/folders\/|[A-Za-z]:\\)[^\s"'`,;]+/g;

export interface IRedactSnapshotTextOptions {
  /** Max length of the returned preview; longer values are truncated with a trailing "...". */
  readonly previewLimit: number;
}

// Leak-safe preview builder for snapshot projections: redactText (secret shapes)
// -> strip filesystem paths -> trim -> truncate to previewLimit. The single source
// of truth for the previously-duplicated redactIndexerText/redactActivityText
// helpers; each call site passes its own previewLimit to keep byte-identical output.
export function redactSnapshotText(value: string, options: IRedactSnapshotTextOptions): string {
  return boundRedactedSnapshotText(redactText(value), options);
}

/**
 * The path strip, trim and length bound of redactSnapshotText for text that
 * already went through redactText, so a caller with its own pass in between
 * (the Mission Control operator views) does not run every rule twice.
 */
export function boundRedactedSnapshotText(alreadyRedacted: string, options: IRedactSnapshotTextOptions): string {
  const redacted = alreadyRedacted.replace(SNAPSHOT_PATH_PATTERN, "$1[REDACTED_PATH]").trim();

  if (redacted.length <= options.previewLimit) {
    return redacted;
  }

  return `${truncateUtf16Safe(redacted, options.previewLimit - 3)}...`;
}

export function redactHarnessEvent(event: TCodexHarnessEvent): TCodexHarnessEvent {
  switch (event.kind) {
    case "assistant-delta":
      return { ...event, text: redactText(event.text) };
    case "tool-start":
      return {
        ...event,
        ...(event.toolCallId ? { toolCallId: redactText(event.toolCallId) } : {}),
        ...(event.detail ? { detail: redactText(event.detail) } : {})
      };
    case "tool-output":
      return {
        ...event,
        ...(event.toolCallId ? { toolCallId: redactText(event.toolCallId) } : {}),
        ...(event.detail ? { detail: redactText(event.detail) } : {}),
        output: redactText(event.output)
      };
    case "file-write":
      return event;
    case "command-exit":
      return { ...event, command: redactText(event.command) };
    case "token-usage":
      return event;
    case "final":
      return { ...event, text: redactText(event.text) };
    case "failed":
      return { ...event, message: redactText(event.message) };
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}
