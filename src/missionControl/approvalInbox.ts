// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

import { readNeonDeliveryApprovalRecords, readNeonDeliveryQueueCandidates } from "../gateway/deliveryQueue.js";
import {
  readNeonDiscordPlanApprovalSession,
  resolveNeonDiscordPlanApprovalSessionPath,
  type INeonDiscordPlanApprovalSession
} from "../gateway/discordPlanApproval.js";
import { readNeonNodeActionApprovalRecords, readNeonNodeActionRequestRecords } from "../nodes/neonNodeActionRequests.js";
import {
  readNeonNodeRunnerServiceActionApprovals,
  readNeonNodeRunnerServiceActionRequests
} from "../nodes/neonNodeRunnerService.js";
import { redactNeonOperatorLabel, redactNeonOperatorText, redactNeonOperatorTimestamp } from "./operatorText.js";

// Read-only approval inbox for Mission Control (GET /api/neon-approvals). One
// normalized list over every store that holds an operator decision: Discord
// delivery candidates, node runner-service actions, node action requests and
// Discord plan approvals.
//
// The inbox never decides anything. The only existing decision endpoints
// authorize by loopback or a shared token, not by owner identity, so the
// dashboard shows state and leaves decisions to the owner-checked channels
// (Discord buttons, CLI). Items carry ids, kinds, states and short redacted
// previews; targets, addresses, paths and fingerprints stay out. Every text
// field, ids included, passes the operator redaction before it leaves the
// process; timestamps leave as ISO strings or, when they do not parse, redacted.

export type TNeonApprovalSource = "delivery" | "runner-service" | "node-action" | "plan";
export type TNeonApprovalItemState = "open" | "expired" | "done";
export type TNeonApprovalSourceState = "ready" | "unreadable";

export interface INeonApprovalInboxItem {
  readonly id: string;
  readonly source: TNeonApprovalSource;
  readonly state: TNeonApprovalItemState;
  /** The store's own status or decision word (pending, approve, reject, sent, ...). */
  readonly status: string;
  /** Short machine label: delivery channel, action kind, ... */
  readonly subject: string;
  readonly preview?: string;
  readonly agentId?: string;
  readonly deviceId?: string;
  readonly createdAt: string;
  readonly decidedAt?: string;
  readonly expiresAt?: string;
}

export interface INeonApprovalInboxSourceStatus {
  readonly source: TNeonApprovalSource;
  readonly state: TNeonApprovalSourceState;
  readonly items: number;
}

export interface INeonApprovalInboxSnapshot {
  readonly state: "ready" | "empty";
  readonly generatedAt: string;
  readonly totals: {
    readonly items: number;
    readonly open: number;
    readonly expired: number;
    readonly done: number;
  };
  readonly sources: readonly INeonApprovalInboxSourceStatus[];
  readonly items: readonly INeonApprovalInboxItem[];
}

export interface ICreateNeonApprovalInboxOptions {
  readonly now?: () => Date;
  /** Newest items kept per source. */
  readonly maxItemsPerSource?: number;
  /** Session files read from the plan store, newest write first. */
  readonly maxSessionFiles?: number;
}

const defaultMaxItemsPerSource = 200;
const defaultMaxSessionFiles = 1000;
const previewLimit = 160;
const sourceOrder: readonly TNeonApprovalSource[] = ["delivery", "runner-service", "node-action", "plan"];

export async function createNeonApprovalInboxSnapshot(
  projectRoot: string,
  options: ICreateNeonApprovalInboxOptions = {}
): Promise<INeonApprovalInboxSnapshot> {
  const now = (options.now ?? (() => new Date()))();
  const maxItems = options.maxItemsPerSource ?? defaultMaxItemsPerSource;
  const maxFiles = options.maxSessionFiles ?? defaultMaxSessionFiles;
  const readers: Record<TNeonApprovalSource, () => Promise<readonly INeonApprovalInboxItem[]>> = {
    delivery: () => readDeliveryItems(projectRoot, maxItems),
    "runner-service": () => readRunnerServiceItems(projectRoot),
    "node-action": () => readNodeActionItems(projectRoot),
    plan: () => readPlanItems(projectRoot, now, maxFiles)
  };

  const results = await Promise.all(
    sourceOrder.map(async (source) => {
      try {
        return { source, state: "ready" as const, items: newestFirst(await readers[source]()).slice(0, maxItems) };
      } catch {
        // A store this process may not read must not hide the others.
        return { source, state: "unreadable" as const, items: [] };
      }
    })
  );

  const items = newestFirst(results.flatMap((result) => result.items));

  return {
    state: items.length > 0 ? "ready" : "empty",
    generatedAt: now.toISOString(),
    totals: {
      items: items.length,
      open: items.filter((item) => item.state === "open").length,
      expired: items.filter((item) => item.state === "expired").length,
      done: items.filter((item) => item.state === "done").length
    },
    sources: results.map((result) => ({ source: result.source, state: result.state, items: result.items.length })),
    items
  };
}

async function readDeliveryItems(projectRoot: string, maxItems: number): Promise<readonly INeonApprovalInboxItem[]> {
  const [candidates, approvals] = await Promise.all([
    readNeonDeliveryQueueCandidates(projectRoot, { maxCandidates: maxItems }),
    readNeonDeliveryApprovalRecords(projectRoot)
  ]);
  const decisionByCandidate = latestBy(approvals, (approval) => approval.candidateId);

  // Only queued dry-runs are decidable; blocked candidates never reach a decision.
  return candidates
    .filter((candidate) => candidate.state === "queued-dry-run")
    .map((candidate): INeonApprovalInboxItem => {
      const decision = decisionByCandidate.get(candidate.id);
      const preview = optionalPreview(candidate.finalTextPreview);
      return {
        id: `delivery:${operatorLabel(candidate.id)}`,
        source: "delivery",
        state: decision ? "done" : "open",
        status: decision?.decision ?? "pending",
        subject: operatorLabel(candidate.target.channel),
        agentId: operatorLabel(candidate.agentId),
        createdAt: redactNeonOperatorTimestamp(candidate.createdAt),
        ...(preview ? { preview } : {}),
        ...(decision ? { decidedAt: redactNeonOperatorTimestamp(decision.createdAt) } : {})
      };
    });
}

async function readRunnerServiceItems(projectRoot: string): Promise<readonly INeonApprovalInboxItem[]> {
  const [requests, approvals] = await Promise.all([
    readNeonNodeRunnerServiceActionRequests(projectRoot),
    readNeonNodeRunnerServiceActionApprovals(projectRoot)
  ]);
  const decisionByRequest = latestBy(approvals, (approval) => approval.actionRequestId);

  return requests
    .filter((request) => request.state === "approval-required")
    .map((request): INeonApprovalInboxItem => {
      const decision = decisionByRequest.get(request.actionRequestId);
      const preview = request.reason ? optionalPreview(request.reason) : undefined;
      return {
        id: `runner-service:${operatorLabel(request.actionRequestId)}`,
        source: "runner-service",
        state: decision ? "done" : "open",
        status: decision?.decision ?? "pending",
        subject: operatorLabel(request.action),
        createdAt: redactNeonOperatorTimestamp(request.requestedAt),
        ...(preview ? { preview } : {}),
        ...(decision ? { decidedAt: redactNeonOperatorTimestamp(decision.createdAt) } : {})
      };
    });
}

async function readNodeActionItems(projectRoot: string): Promise<readonly INeonApprovalInboxItem[]> {
  const [requests, approvals] = await Promise.all([
    readNeonNodeActionRequestRecords(projectRoot),
    readNeonNodeActionApprovalRecords(projectRoot)
  ]);
  const decisionByRequest = latestBy(approvals, (approval) => approval.requestId);

  // The target (calendar account, file path, URL) stays out; kind + device say enough.
  return requests
    .filter((request) => request.state === "approval-required")
    .map((request): INeonApprovalInboxItem => {
      const decision = decisionByRequest.get(request.requestId);
      return {
        id: `node-action:${operatorLabel(request.requestId)}`,
        source: "node-action",
        state: decision ? "done" : "open",
        status: decision?.decision ?? "pending",
        subject: operatorLabel(request.kind),
        deviceId: operatorLabel(request.deviceId),
        createdAt: redactNeonOperatorTimestamp(request.requestedAt),
        ...(decision ? { decidedAt: redactNeonOperatorTimestamp(decision.createdAt) } : {})
      };
    });
}

async function readPlanItems(projectRoot: string, now: Date, maxFiles: number): Promise<readonly INeonApprovalInboxItem[]> {
  const directory = dirname(resolveNeonDiscordPlanApprovalSessionPath(projectRoot, "probe-approval-id"));
  const sessions = await readSessionDirectory(directory, maxFiles, (id) => readNeonDiscordPlanApprovalSession(projectRoot, id));

  return sessions.map((session): INeonApprovalInboxItem => projectPlanSession(session, now));
}

function projectPlanSession(session: INeonDiscordPlanApprovalSession, now: Date): INeonApprovalInboxItem {
  const pending = session.status === "pending";
  const preview = optionalPreview(session.planText);
  return {
    id: `plan:${operatorLabel(session.approvalId)}`,
    source: "plan",
    state: pending ? (isExpired(session.expiresAt, now) ? "expired" : "open") : "done",
    status: session.status,
    subject: operatorLabel(session.target.channel),
    createdAt: redactNeonOperatorTimestamp(session.createdAt),
    expiresAt: redactNeonOperatorTimestamp(session.expiresAt),
    ...(preview ? { preview } : {}),
    ...(pending ? {} : { decidedAt: redactNeonOperatorTimestamp(session.updatedAt) })
  };
}

async function readSessionDirectory<T>(
  directory: string,
  maxFiles: number,
  read: (id: string) => Promise<T | undefined>
): Promise<readonly T[]> {
  let names: readonly string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }

  // Newest first before the cap: readdir order is arbitrary, and cutting it
  // first could drop the sessions that are still open.
  const files = await Promise.all(
    names
      .filter((name) => extname(name) === ".json")
      .map(async (name) => {
        try {
          const stats = await lstat(join(directory, name));
          return stats.isFile() ? { name, modifiedMs: stats.mtimeMs } : undefined;
        } catch {
          // Removed between readdir and lstat: nothing to show.
          return undefined;
        }
      })
  );
  const ids = files
    .filter((file): file is { readonly name: string; readonly modifiedMs: number } => file !== undefined)
    .sort((a, b) => b.modifiedMs - a.modifiedMs || a.name.localeCompare(b.name))
    .slice(0, maxFiles)
    .map((file) => basename(file.name, ".json"));
  const sessions: T[] = [];
  for (const id of ids) {
    try {
      const session = await read(id);
      if (session !== undefined) {
        sessions.push(session);
      }
    } catch {
      // Foreign or malformed file names fail the owner's id check; skip them.
    }
  }

  return sessions;
}

function latestBy<T extends { readonly createdAt: string }>(
  records: readonly T[],
  keyOf: (record: T) => string
): ReadonlyMap<string, T> {
  const latest = new Map<string, T>();
  for (const record of records) {
    const key = keyOf(record);
    const existing = latest.get(key);
    if (!existing || existing.createdAt <= record.createdAt) {
      latest.set(key, record);
    }
  }
  return latest;
}

function newestFirst(items: readonly INeonApprovalInboxItem[]): INeonApprovalInboxItem[] {
  return [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}

function isExpired(expiresAt: string, now: Date): boolean {
  const expires = Date.parse(expiresAt);
  return Number.isFinite(expires) && expires <= now.getTime();
}

// Store words, kinds, agent and device ids: short, but written by other
// processes, so they pass the same redaction as previews.
const operatorLabel = redactNeonOperatorLabel;

function optionalPreview(text: string): string | undefined {
  const preview = redactNeonOperatorText(text.replace(/\s+/gu, " "), previewLimit);
  return preview.length > 0 ? preview : undefined;
}
