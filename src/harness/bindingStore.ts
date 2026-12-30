// Discord chat controls adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createNeonSessionActorQueue } from "../gateway/sessionActorQueue.js";
import { dirname } from "node:path";

import { resolveBindingPath } from "./statePaths.js";
import type { TMemoryAttachmentState } from "./types.js";

export interface ICodexThreadBinding {
  readonly schemaVersion: 1;
  readonly revision?: string;
  readonly sessionKey: string;
  readonly threadId: string;
  readonly cwd: string;
  readonly model?: string;
  readonly approvalPolicy: "never" | "on-request" | "on-failure" | "untrusted";
  readonly sandbox: "read-only" | "workspace-write" | "danger-full-access";
  readonly memoryState: TMemoryAttachmentState;
  readonly baseInstructionsHash?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Verified completion boundary for a caller-owned fork. Absent on legacy or failed turns. */
  readonly lastCompletedTurn?: { readonly id: string; readonly scope: string };
  readonly forkedFromId?: string;
}

export interface IWriteCodexThreadBindingInput {
  readonly sessionKey: string;
  readonly threadId: string;
  readonly cwd: string;
  readonly model?: string;
  readonly approvalPolicy: ICodexThreadBinding["approvalPolicy"];
  readonly sandbox: ICodexThreadBinding["sandbox"];
  readonly memoryState: TMemoryAttachmentState;
  readonly baseInstructionsHash?: string;
  readonly createdAt?: string;
  readonly lastCompletedTurn?: ICodexThreadBinding["lastCompletedTurn"];
  readonly forkedFromId?: string;
}

// Channel and slash turns can overlap in one gateway. Serialize the entire
// compare-and-write per binding, including writes that replace the thread.
const bindingWrites = createNeonSessionActorQueue({ maxIdleMs: 0 });

export async function writeCodexThreadBinding(
  projectRoot: string,
  input: IWriteCodexThreadBindingInput
): Promise<ICodexThreadBinding> {
  const path = resolveBindingPath(projectRoot, input.sessionKey);
  return bindingWrites.run(path, () => storeBinding(path, input)).finally(() => bindingWrites.cleanupIdle());
}

export async function checkpointCodexThreadBinding(
  projectRoot: string,
  expected: ICodexThreadBinding,
  turn: NonNullable<ICodexThreadBinding["lastCompletedTurn"]>
): Promise<void> {
  const path = resolveBindingPath(projectRoot, expected.sessionKey);
  await bindingWrites.run(path, async () => {
    const current = await readCodexThreadBinding(projectRoot, expected.sessionKey);
    if (!expected.revision || current?.revision !== expected.revision || current.threadId !== expected.threadId ||
        current.sessionKey !== expected.sessionKey || current.forkedFromId) return;
    await storeBinding(path, { ...current, lastCompletedTurn: turn });
  }).finally(() => bindingWrites.cleanupIdle());
}

async function storeBinding(path: string, input: IWriteCodexThreadBindingInput): Promise<ICodexThreadBinding> {
  const revision = randomUUID();
  const now = new Date().toISOString();
  const binding: ICodexThreadBinding = {
    schemaVersion: 1,
    revision,
    sessionKey: input.sessionKey,
    threadId: input.threadId,
    cwd: input.cwd,
    approvalPolicy: input.approvalPolicy,
    sandbox: input.sandbox,
    memoryState: input.memoryState,
    createdAt: input.createdAt ?? now,
    updatedAt: now,
    ...(input.baseInstructionsHash ? { baseInstructionsHash: input.baseInstructionsHash } : {}),
    ...(input.lastCompletedTurn ? { lastCompletedTurn: input.lastCompletedTurn } : {}),
    ...(input.forkedFromId ? { forkedFromId: input.forkedFromId } : {}),
    ...(input.model ? { model: input.model } : {})
  };
  await mkdir(dirname(path), { recursive: true });
  const draft = path + "." + revision + ".tmp";
  try {
    await writeFile(draft, JSON.stringify(binding, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    // Atomically publish complete JSON. A named fork must never replace a winner.
    if (input.forkedFromId) await link(draft, path);
    else await rename(draft, path);
  } finally {
    await rm(draft, { force: true });
  }
  return binding;
}

export async function readCodexThreadBinding(
  projectRoot: string,
  sessionKey: string
): Promise<ICodexThreadBinding | undefined> {
  const path = resolveBindingPath(projectRoot, sessionKey);
  let raw: string;

  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isNodeErrorWithCode(error, "ENOENT")) {
      return undefined;
    }

    throw error;
  }

  try {
    return parseCodexThreadBinding(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export function parseCodexThreadBinding(value: unknown): ICodexThreadBinding | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;

  if (
    record["schemaVersion"] !== 1 ||
    typeof record["sessionKey"] !== "string" ||
    typeof record["threadId"] !== "string" ||
    typeof record["cwd"] !== "string" ||
    !isApprovalPolicy(record["approvalPolicy"]) ||
    !isSandbox(record["sandbox"]) ||
    !isMemoryState(record["memoryState"]) ||
    typeof record["createdAt"] !== "string" ||
    typeof record["updatedAt"] !== "string"
  ) {
    return undefined;
  }

  const turn = record["lastCompletedTurn"];
  const lastCompletedTurn = turn && typeof turn === "object" &&
    "id" in turn && typeof turn.id === "string" && turn.id.trim() &&
    "scope" in turn && typeof turn.scope === "string" && /^[a-f0-9]{64}$/u.test(turn.scope)
    ? { id: turn.id, scope: turn.scope } : undefined;
  return {
    schemaVersion: 1,
    ...(typeof record["revision"] === "string" ? { revision: record["revision"] } : {}),
    ...(lastCompletedTurn ? { lastCompletedTurn } : {}),
    ...(typeof record["forkedFromId"] === "string" ? { forkedFromId: record["forkedFromId"] } : {}),
    sessionKey: record["sessionKey"],
    threadId: record["threadId"],
    cwd: record["cwd"],
    approvalPolicy: record["approvalPolicy"],
    sandbox: record["sandbox"],
    memoryState: record["memoryState"],
    createdAt: record["createdAt"],
    updatedAt: record["updatedAt"],
    ...(typeof record["baseInstructionsHash"] === "string"
      ? { baseInstructionsHash: record["baseInstructionsHash"] }
      : {}),
    ...(typeof record["model"] === "string" ? { model: record["model"] } : {})
  };
}

/** Spec fields compared against a persisted binding before reusing its thread. */
export interface INeonBindingResumeSpec {
  readonly cwd: string;
  readonly approvalPolicy: ICodexThreadBinding["approvalPolicy"];
  readonly sandbox: ICodexThreadBinding["sandbox"];
  readonly model?: string | undefined;
  readonly baseInstructionsHash?: string | undefined;
}

export interface INeonBindingResumeDecision {
  readonly matches: boolean;
  readonly drift: readonly string[];
}

/**
 * Decide whether a persisted binding still matches the current turn spec, so the
 * harness can resume its thread instead of blindly reusing a stale thread under a
 * changed cwd / approval policy / sandbox. Mirrors upstream
 * `sessionMatchesConfiguredBinding` (persistent-bindings.lifecycle.ts): on drift
 * the caller starts a fresh thread rather than resuming the wrong one.
 *
 * `model` drift is reported but only disqualifies when BOTH sides name a model
 * and they differ — the harness falls back to the persisted model when no
 * explicit model is given, so an absent spec model is not a real mismatch.
 */
export function evaluateNeonBindingResume(
  persisted: ICodexThreadBinding,
  spec: INeonBindingResumeSpec
): INeonBindingResumeDecision {
  const drift: string[] = [];
  if (persisted.cwd !== spec.cwd) {
    drift.push("cwd");
  }
  if (persisted.approvalPolicy !== spec.approvalPolicy) {
    drift.push("approvalPolicy");
  }
  if (persisted.sandbox !== spec.sandbox) {
    drift.push("sandbox");
  }
  if (spec.model !== undefined && persisted.model !== undefined && persisted.model !== spec.model) {
    drift.push("model");
  }
  if (
    spec.baseInstructionsHash !== undefined &&
    persisted.baseInstructionsHash !== spec.baseInstructionsHash
  ) {
    drift.push("baseInstructions");
  }
  return { matches: drift.length === 0, drift };
}

function isApprovalPolicy(value: unknown): value is ICodexThreadBinding["approvalPolicy"] {
  return (
    value === "never" ||
    value === "on-request" ||
    value === "on-failure" ||
    value === "untrusted"
  );
}

function isSandbox(value: unknown): value is ICodexThreadBinding["sandbox"] {
  return value === "read-only" || value === "workspace-write" || value === "danger-full-access";
}

function isMemoryState(value: unknown): value is TMemoryAttachmentState {
  return value === "attached" || value === "skipped" || value === "failed";
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof (error as { readonly code?: unknown }).code === "string" &&
    (error as { readonly code: string }).code === code
  );
}
