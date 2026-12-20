// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// Credential key/value scan for Mission Control operator views: log lines,
// approval previews and job prompts. These strings are only displayed, never
// passed on, so the scan errs on the side of hiding. It deliberately does not
// live in redactText, which also shapes Discord replies, memory writes and runs
// and must keep ordinary content intact.
//
// A key counts when one of its segments (split at `_`, `-` and camelCase) is a
// credential word, singular or plural: `refresh_token`, `x-api-key`,
// `clientSecret`, `DB_PASSWORD`, `sessionKey`, `Cookie`, `token_count`. Its
// value is redacted whatever it is: quoted or bare, number, flag or text.
// `.` never joins a key, so file names and stack frames (`tokenStore.ts:42`)
// are not keys.
//
// Separators are `:`, `=`, `=>` and `->`; a CLI flag (`--password x`) takes
// the next word.
//
// Value extent, fail-closed:
// - quoted: to the matching quote (escapes honored), else to the line end;
// - escaped inside a JSON string (`\"secret\"`): to the escaped closing quote;
// - a list (`["a", "b"]`): to its closing bracket or the line end;
// - header keys (`Cookie:`, `Authorization:`): to the line end, folded
//   continuation lines (starting with a blank) included;
// - bare after a quoted key (JSON, YAML): to the line end or `,` `}` `]`;
// - any other bare value: to the next whitespace.
//
// A value that is nothing but a marker from an earlier rule stays; one an
// earlier rule only partly redacted (`[REDACTED]"tail`) is redacted whole.
//
// Linear: the scan is anchored on the key word, and after each key it resumes
// behind the key or behind the value it measured, so no value is walked twice.

const keyWordPattern = /token|secret|passw(?:or)?d|credential|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie|session/giu;
const credentialWords: ReadonlySet<string> = new Set([
  "token",
  "secret",
  "password",
  "passwd",
  "credential",
  "authorization",
  "cookie",
  "session",
  "apikey"
]);
// `api_key`, `accessKey`, `private-key`.
const keyQualifiers: ReadonlySet<string> = new Set(["api", "access", "private"]);
const headerKeys: ReadonlySet<string> = new Set(["cookie", "set-cookie", "authorization", "proxy-authorization"]);
const redactionMarkerMaxLength = 40;

type TValueExtent = "plain" | "header" | "structured";

interface IScanStep {
  readonly range?: readonly [number, number];
  readonly resumeAt: number;
}

export function redactNeonOperatorKeyValues(value: string): string {
  const pattern = new RegExp(keyWordPattern.source, keyWordPattern.flags);
  const ranges: (readonly [number, number])[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(value)) !== null) {
    if (match.index < cursor) {
      continue;
    }
    const step = scanKeyValue(value, match.index, match.index + match[0].length, cursor);
    if (step.range) {
      ranges.push(step.range);
    }
    cursor = Math.max(step.resumeAt, match.index + match[0].length);
    pattern.lastIndex = Math.max(pattern.lastIndex, cursor);
  }

  if (ranges.length === 0) {
    return value;
  }

  let output = "";
  let last = 0;
  for (const [start, end] of ranges) {
    output += `${value.slice(last, start)}[REDACTED]`;
    last = end;
  }
  return output + value.slice(last);
}

function scanKeyValue(value: string, wordStart: number, wordEnd: number, floor: number): IScanStep {
  let keyStart = wordStart;
  while (keyStart > floor && isKeyChar(value[keyStart - 1])) {
    keyStart -= 1;
  }
  let keyEnd = wordEnd;
  while (keyEnd < value.length && isKeyChar(value[keyEnd])) {
    keyEnd += 1;
  }
  // `token->x`: the arrow's dash is not part of the key.
  if (value[keyEnd - 1] === "-" && value[keyEnd] === ">" && keyEnd - 1 >= wordEnd) {
    keyEnd -= 1;
  }

  const key = value.slice(keyStart, keyEnd);
  if (!namesCredential(splitKeySegments(key))) {
    return { resumeAt: keyEnd };
  }

  // `"apiKey":`, `"auth.token":` and escaped `\"password\":` are quoted keys; a
  // quote before a key that is not closed right after it belongs to a string
  // the key sits in.
  const opening = openingQuoteBefore(value, keyStart, floor);
  const closeLength =
    opening === undefined ? 0 : value[keyEnd] === opening ? 1 : value[keyEnd] === "\\" && value[keyEnd + 1] === opening ? 2 : 0;
  const quotedKey = closeLength > 0;
  const separatorAt = skipSpaces(value, keyEnd + closeLength);
  const separatorLength = measureSeparator(value, separatorAt);
  let start: number;
  if (separatorLength > 0) {
    start = skipSpaces(value, separatorAt + separatorLength);
  } else if (value[keyStart] === "-" && separatorAt > keyEnd && value[separatorAt] !== undefined && value[separatorAt] !== "-") {
    // CLI flag with its value after a blank: `--password x`.
    start = separatorAt;
  } else {
    return { resumeAt: keyEnd };
  }

  const quote = value[start];
  if (quote === "\\" && (value[start + 1] === "\"" || value[start + 1] === "'")) {
    // Escaped string inside a JSON string: `\"secret\"`.
    const end = findEscapedClosingQuote(value, start + 2, value[start + 1] ?? "\"");
    const resumeAt = end < value.length ? end + 2 : end;
    return end > start + 2 && !isOnlyMarker(value.slice(start + 2, end)) ? { range: [start + 2, end], resumeAt } : { resumeAt };
  }
  if (quote === "\"" || quote === "'" || quote === "`") {
    const end = findClosingQuote(value, start + 1, quote);
    const resumeAt = end < value.length ? end + 1 : end;
    return end > start + 1 && !isOnlyMarker(value.slice(start + 1, end)) ? { range: [start + 1, end], resumeAt } : { resumeAt };
  }
  // A list under a credential key goes whole, to its closing bracket. A
  // redaction marker is no list.
  if (quote === "[" && !value.startsWith("[REDACTED", start)) {
    const end = findListEnd(value, start + 1);
    const resumeAt = end < value.length ? end + 1 : end;
    return end > start + 1 ? { range: [start + 1, end], resumeAt } : { resumeAt };
  }
  // `"credentials": {"password": …}`: structure, scanned key by key.
  if (quotedKey && quote === "{") {
    return { resumeAt: start };
  }

  const extent: TValueExtent =
    !quotedKey && value[separatorAt] === ":" && headerKeys.has(key.toLowerCase()) ? "header" : quotedKey ? "structured" : "plain";
  const firstEnd = findBareValueEnd(value, start, extent);
  // `token: Bearer abc`: a bare auth scheme word is not the secret, the word
  // after it on the same line is, so the plain extent takes both.
  const afterScheme = extent === "plain" && authSchemeWords.has(value.slice(start, firstEnd).toLowerCase())
    ? skipSpaces(value, firstEnd)
    : firstEnd;
  const scanEnd = afterScheme > firstEnd && value[afterScheme] !== undefined && value[afterScheme] !== "\n" &&
    value[afterScheme] !== "\r"
    ? findBareValueEnd(value, afterScheme, extent)
    : firstEnd;
  let end = scanEnd;
  while (end > start && (value[end - 1] ?? "").trim() === "") {
    end -= 1;
  }
  // A value an earlier rule only partly redacted (`pa[REDACTED]"tail`) goes
  // whole; one that is nothing but a marker stays as it is.
  return end > start && !isOnlyMarker(value.slice(start, end))
    ? { range: [start, end], resumeAt: scanEnd }
    : { resumeAt: Math.max(keyEnd, scanEnd) };
}

// `:`, `=`, `=>` and `->`; 0 when none starts here.
function measureSeparator(value: string, at: number): number {
  const char = value[at];
  if ((char === "=" || char === "-") && value[at + 1] === ">") {
    return 2;
  }
  return char === ":" || char === "=" ? 1 : 0;
}

// Closing `\"` of an escaped string, or the line end.
function findEscapedClosingQuote(value: string, start: number, quote: string): number {
  for (let index = start; index < value.length; index += 1) {
    const char = value[index];
    if (char === "\n" || char === "\r") {
      return index;
    }
    if (char === "\\" && value[index + 1] === quote) {
      return index;
    }
  }
  return value.length;
}

// Matching `]` of a list, skipping quoted strings and their escapes, so a `]`
// inside `"a]b"` does not end it early; the line end bounds it either way.
function findListEnd(value: string, start: number): number {
  let depth = 1;
  let quote: string | undefined;
  for (let index = start; index < value.length; index += 1) {
    const char = value[index];
    if (char === "\n" || char === "\r") {
      return index;
    }
    if (quote !== undefined) {
      if (char === "\\") {
        index += 1;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === "\"" || char === "'") {
      quote = char;
    } else if (char === "[") {
      depth += 1;
    } else if (char === "]") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return value.length;
}

const authSchemeWords = new Set([
  "basic", "bearer", "digest", "token", "negotiate", "ntlm", "hoba", "mutual", "aws4-hmac-sha256", "apikey", "dpop", "oauth"
]);


function isOnlyMarker(text: string): boolean {
  return text.length <= redactionMarkerMaxLength && /^\[REDACTED[A-Z_]*\]$/u.test(text);
}

// `refresh_token` -> refresh, token; `xApiKey` -> x, api, key; `APIKey` -> api, key.
function splitKeySegments(key: string): readonly string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/gu, "$1 $2")
    .split(/[\s_-]+/u)
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.toLowerCase());
}

function namesCredential(segments: readonly string[]): boolean {
  return segments.some((segment, index) => {
    const singular = segment.endsWith("s") ? segment.slice(0, -1) : segment;
    if (credentialWords.has(segment) || credentialWords.has(singular)) {
      return true;
    }
    const next = segments[index + 1];
    return keyQualifiers.has(segment) && (next === "key" || next === "keys");
  });
}

// Walks back over a dotted path to a quote, never past the scan floor.
function openingQuoteBefore(value: string, keyStart: number, floor: number): string | undefined {
  let index = keyStart;
  while (index > floor && (isKeyChar(value[index - 1]) || value[index - 1] === ".")) {
    index -= 1;
  }
  const char = index > 0 ? value[index - 1] : undefined;
  return char === "\"" || char === "'" ? char : undefined;
}

function findClosingQuote(value: string, start: number, quote: string): number {
  for (let index = start; index < value.length; index += 1) {
    const char = value[index];
    if (char === "\\") {
      index += 1;
    } else if (char === quote || char === "\n" || char === "\r") {
      return index;
    }
  }
  return value.length;
}

function findBareValueEnd(value: string, start: number, extent: TValueExtent): number {
  for (let index = start; index < value.length; index += 1) {
    const char = value[index] ?? "";
    if (char === "\n" || char === "\r") {
      // A folded header continues on a line that starts with a blank.
      const next = char === "\r" && value[index + 1] === "\n" ? index + 2 : index + 1;
      if (extent === "header" && (value[next] === " " || value[next] === "\t")) {
        index = next;
        continue;
      }
      return index;
    }
    if (extent === "plain" && char.trim() === "") {
      return index;
    }
    if (extent === "structured" && (char === "," || char === "}" || char === "]")) {
      return index;
    }
  }
  return value.length;
}

function skipSpaces(value: string, start: number): number {
  let position = start;
  while (position < value.length && (value[position] === " " || value[position] === "\t")) {
    position += 1;
  }
  return position;
}

function isKeyChar(char: string | undefined): boolean {
  if (char === undefined) {
    return false;
  }
  const code = char.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || char === "_" || char === "-";
}
