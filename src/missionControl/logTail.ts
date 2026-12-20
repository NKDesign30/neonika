// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";

import { readFileTailLines } from "../text/fileTail.js";
import {
  readNeonLogServiceStates,
  type INeonLogServiceStates,
  type TNeonLogServiceRole,
  type TNeonLogServiceState
} from "./logSourceServices.js";
import { redactNeonOperatorText } from "./operatorText.js";

// Read-only service log tail for Mission Control (GET /api/neon-logs).
//
// Only the sources in NEON_LOG_SOURCES are readable: the log files the
// supervised runtime (launchd StandardOutPath, systemd StandardOutput=append)
// and the node-runner LaunchAgent write under the config root. The request
// names a source id, never a path or a unit, and the response never carries a
// path, a service label or a host name. Every line passes the operator
// redaction (secret shapes, credential keys, home paths, JIDs, e-mail
// addresses) before it leaves the process.
//
// A source is live only when its service runs on this host (Doctor service
// audit) and it was written within the last 24 hours. A file left behind by an
// uninstalled service is offered as stale, with its age, never as live.

export const NEON_LOG_TAIL_DEFAULT_LINES = 200;
export const NEON_LOG_TAIL_MAX_LINES = 500;
export const NEON_LOG_STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const logTailMaxBytes = 1024 * 1024;
const logLineMaxChars = 2000;

export type TNeonLogStream = "stdout" | "stderr";
export type TNeonLogLevel = "error" | "warn";

interface INeonLogSourceDefinition {
  readonly label: string;
  readonly stream: TNeonLogStream;
  /** Config-root-relative log file. */
  readonly file: string;
  /** The supervised service that writes `file`. */
  readonly service: TNeonLogServiceRole;
}

export const NEON_LOG_SOURCES = {
  runtime: {
    label: "Runtime",
    stream: "stdout",
    file: "state/runtime-service/runtime.log",
    service: "runtime"
  },
  "runtime-stderr": {
    label: "Runtime",
    stream: "stderr",
    file: "state/runtime-service/runtime.error.log",
    service: "runtime"
  },
  "node-runner": {
    label: "Node Runner",
    stream: "stdout",
    file: "state/nodes/node-runner-service.log",
    service: "node-runner"
  },
  "node-runner-stderr": {
    label: "Node Runner",
    stream: "stderr",
    file: "state/nodes/node-runner-service.error.log",
    service: "node-runner"
  }
} as const satisfies Record<string, INeonLogSourceDefinition>;

export type TNeonLogServiceId = keyof typeof NEON_LOG_SOURCES;

const logServiceIds = Object.keys(NEON_LOG_SOURCES) as readonly TNeonLogServiceId[];

export interface INeonLogSourceSummary {
  readonly id: TNeonLogServiceId;
  readonly label: string;
  readonly stream: TNeonLogStream;
}

export interface INeonLogCatalogEntry extends INeonLogSourceSummary {
  /** The file exists and is a regular file. */
  readonly available: boolean;
  /** The writing service on this host, from the Doctor service audit. */
  readonly serviceState: TNeonLogServiceState;
  /** Last write (file mtime). */
  readonly lastWrittenAt?: string;
  /** Service runs here and the source was written within the last 24 hours. */
  readonly live: boolean;
}

export interface INeonLogCatalogSnapshot {
  readonly state: "ready";
  readonly generatedAt: string;
  readonly defaultLines: number;
  readonly maxLines: number;
  readonly staleAfterMs: number;
  readonly services: readonly INeonLogCatalogEntry[];
}

export type TNeonLogTailUnavailableReason = "source-missing" | "source-unreadable";

export interface INeonLogTailLine {
  readonly text: string;
  readonly at?: string;
  readonly level?: TNeonLogLevel;
}

export interface INeonLogTailSnapshot {
  readonly state: "ready" | "unavailable";
  readonly generatedAt: string;
  readonly service: INeonLogSourceSummary;
  readonly reason?: TNeonLogTailUnavailableReason;
  readonly requestedLines: number;
  /** True when older lines exist beyond the returned window. */
  readonly truncated: boolean;
  /** File mtime. */
  readonly lastWrittenAt?: string;
  /** Nothing written for 24 hours (or never): not a live tail. */
  readonly stale: boolean;
  readonly lines: readonly INeonLogTailLine[];
}

export interface INeonLogTailRuntime {
  readServiceStates(): Promise<INeonLogServiceStates>;
  now(): Date;
}

export function isNeonLogServiceId(value: string): value is TNeonLogServiceId {
  return (logServiceIds as readonly string[]).includes(value);
}

/**
 * `lines` query value: absent means the default, a positive integer is clamped
 * to the maximum, anything else is rejected (undefined).
 */
export function parseNeonLogTailLines(raw: string | null): number | undefined {
  if (raw === null) {
    return NEON_LOG_TAIL_DEFAULT_LINES;
  }

  const trimmed = raw.trim();
  if (!/^\d{1,9}$/u.test(trimmed)) {
    return undefined;
  }

  const parsed = Number(trimmed);
  return parsed >= 1 ? Math.min(parsed, NEON_LOG_TAIL_MAX_LINES) : undefined;
}

export function createDefaultNeonLogTailRuntime(configRoot: string): INeonLogTailRuntime {
  return {
    readServiceStates: () => readNeonLogServiceStates(configRoot),
    now: () => new Date()
  };
}

export async function createNeonLogCatalogSnapshot(
  configRoot: string,
  runtime: INeonLogTailRuntime = createDefaultNeonLogTailRuntime(configRoot)
): Promise<INeonLogCatalogSnapshot> {
  const now = runtime.now();
  const states = await runtime.readServiceStates();
  const services = await Promise.all(
    logServiceIds.map(async (id): Promise<INeonLogCatalogEntry> => {
      const definition: INeonLogSourceDefinition = NEON_LOG_SOURCES[id];
      const serviceState = states.stateOf(definition.service);
      const lastWrittenAt = await readModifiedAt(configRoot, definition.file);
      const runsHere = serviceState === "running" || serviceState === "idle" || serviceState === "unknown";

      return {
        ...summarizeSource(id),
        available: lastWrittenAt !== undefined,
        serviceState,
        live: lastWrittenAt !== undefined && runsHere && !isStale(lastWrittenAt, now),
        ...(lastWrittenAt ? { lastWrittenAt } : {})
      };
    })
  );

  return {
    state: "ready",
    generatedAt: now.toISOString(),
    defaultLines: NEON_LOG_TAIL_DEFAULT_LINES,
    maxLines: NEON_LOG_TAIL_MAX_LINES,
    staleAfterMs: NEON_LOG_STALE_AFTER_MS,
    services
  };
}

export async function readNeonLogTail(
  configRoot: string,
  request: { readonly service: TNeonLogServiceId; readonly lines: number },
  runtime: INeonLogTailRuntime = createDefaultNeonLogTailRuntime(configRoot)
): Promise<INeonLogTailSnapshot> {
  const now = runtime.now();
  const requestedLines = Math.min(Math.max(1, Math.floor(request.lines)), NEON_LOG_TAIL_MAX_LINES);
  const base = { generatedAt: now.toISOString(), service: summarizeSource(request.service), requestedLines };
  const definition: INeonLogSourceDefinition = NEON_LOG_SOURCES[request.service];

  const tail = await readFileTailLines(join(configRoot, definition.file), {
    maxLines: requestedLines,
    maxBytes: logTailMaxBytes
  });
  if (tail.state !== "read") {
    return {
      ...base,
      state: "unavailable",
      reason: tail.state === "missing" ? "source-missing" : "source-unreadable",
      truncated: false,
      stale: true,
      lines: []
    };
  }

  const sanitize = createLogLineSanitizer(configRoot);
  return {
    ...base,
    state: "ready",
    truncated: tail.truncated,
    lastWrittenAt: tail.modifiedAt,
    stale: isStale(tail.modifiedAt, now),
    lines: tail.lines.filter((line) => line.trim().length > 0).map((line) => projectFileLine(line, sanitize))
  };
}

function isStale(lastWrittenAt: string | undefined, now: Date): boolean {
  const written = lastWrittenAt ? Date.parse(lastWrittenAt) : Number.NaN;
  return !Number.isFinite(written) || now.getTime() - written > NEON_LOG_STALE_AFTER_MS;
}

// Stack frames name files under the config root. The root becomes `<project>`
// so frames stay useful without showing the install layout; everything else
// goes through the operator redaction.
function createLogLineSanitizer(configRoot: string): (raw: string) => string {
  const root = resolve(configRoot);
  const replaceRoot = root.length > 1 ? (raw: string): string => raw.split(root).join("<project>") : (raw: string): string => raw;
  return (raw) => redactNeonOperatorText(replaceRoot(raw), logLineMaxChars);
}

function summarizeSource(id: TNeonLogServiceId): INeonLogSourceSummary {
  const definition: INeonLogSourceDefinition = NEON_LOG_SOURCES[id];
  return { id, label: definition.label, stream: definition.stream };
}

async function readModifiedAt(configRoot: string, file: string): Promise<string | undefined> {
  try {
    // lstat: a symlink in place of a log file is not offered, as in the tail read.
    const stats = await lstat(join(configRoot, file));
    return stats.isFile() ? stats.mtime.toISOString() : undefined;
  } catch {
    // Missing or unreadable: the source is simply not offered.
    return undefined;
  }
}

function projectFileLine(raw: string, sanitize: (raw: string) => string): INeonLogTailLine {
  const stamp = /^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\]?\s+/u.exec(raw);
  const at = stamp?.[1] ? toIsoTimestamp(stamp[1]) : undefined;
  const text = sanitize(at && stamp ? raw.slice(stamp[0].length) : raw);
  const level = classifyFileLineLevel(text);

  return {
    text,
    ...(at ? { at } : {}),
    ...(level ? { level } : {})
  };
}

// The runtime logs carry no structured severity. Only unmistakable words mark
// a level; everything else stays unlabelled instead of claiming "info".
function classifyFileLineLevel(text: string): TNeonLogLevel | undefined {
  if (/\b(?:error|failed|fatal|exception|uncaught|ERR_[A-Z_]+)\b/iu.test(text)) {
    return "error";
  }

  return /\bwarn(?:ing)?\b/iu.test(text) ? "warn" : undefined;
}

function toIsoTimestamp(value: string): string | undefined {
  const parsed = Date.parse(value.replace(" ", "T"));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}
