// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { boundRedactedSnapshotText, redactText } from "../harness/redaction.js";
import { redactNeonOperatorKeyValues } from "./operatorKeyValues.js";

// Home-directory paths anywhere, including inside stack frames such as
// `at fn (/Users/…/file.js:1:2)` or `file:///Users/…`, which the snapshot rule
// (whitespace or quote before the path) does not see.
const operatorHomePathPattern =
  /(^|[^A-Za-z0-9_.~/-]|file:\/\/)(?:\/Users\/|\/home\/|\/root\/|\/var\/folders\/|\/private\/var\/)[^\s"'`,;()[\]<>]+/gu;

// Leak-safe text for operator views (log lines, approval previews): ANSI escapes
// stripped, WhatsApp JIDs, e-mail addresses and home paths masked, the
// fail-closed credential key/value scan of the operator views, the shared
// secret-shape rules (redactText), and finally the snapshot path strip and a
// length bound. The scan runs first and sees the original separators
// (`:token => 'x'`), which redactText's KEY=VALUE rule would split; header
// values (`Authorization: …`, `Cookie: …`) it takes to the line end itself.
// redactText runs once, the snapshot tail only strips paths and bounds.
export function redactNeonOperatorText(raw: string, previewLimit: number): string {
  const masked = raw
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/gu, "")
    .replace(/\b\d{5,32}(?:[:.]\d{1,8})?@(?:s\.whatsapp\.net|g\.us|lid|c\.us|broadcast|newsletter)\b/gu, "[REDACTED_JID]")
    .replace(/\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}\b/gu, "[REDACTED_EMAIL]")
    .replace(operatorHomePathPattern, "$1[REDACTED_PATH]");

  return boundRedactedSnapshotText(redactText(redactNeonOperatorKeyValues(masked)), { previewLimit });
}

const operatorLabelLimit = 120;

/** Short store words, kinds, ids and names other processes wrote: the operator redaction with the label bound. */
export function redactNeonOperatorLabel(text: string): string {
  return redactNeonOperatorText(text, operatorLabelLimit);
}

/** A stored timestamp as ISO when it parses, otherwise as a redacted label: never the raw string. */
export function redactNeonOperatorTimestamp(text: string): string {
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : redactNeonOperatorLabel(text);
}
