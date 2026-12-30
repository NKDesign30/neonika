// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { isNeonChatMessageVisibleAsContext } from "../automation/scheduledAgentExecution.js";
import { readNeonCodexUsageLimitFailure } from "../harness/codexRateLimits.js";
import { redactSnapshotText } from "../harness/redaction.js";
import type { TNeonChannel } from "../harness/types.js";
import { readNeonTasks } from "../tasks/taskStore.js";
import { createNeonChatConversationId } from "./chatTranscript.js";
import { discordQuotaSourceRunId } from "./discordRecoveryFlow.js";
import type { INeonGatewayShadowRun, TNeonGatewayRunStatus } from "./types.js";

export interface INeonActivityRecap {
  readonly conversationId: string;
  readonly runId: string;
  readonly runCount: number;
  readonly channel: TNeonChannel;
  readonly channelId: string;
  readonly threadId?: string;
  readonly agentId: string;
  readonly updatedAt: string;
  readonly status: TNeonGatewayRunStatus;
  readonly topic: string;
  readonly result?: string;
  readonly failure?: string;
  readonly openTasks: readonly string[];
  /** Null if the task journal was unreadable or incomplete. */
  readonly openTaskCount: number | null;
}

function excerpt(value: string, previewLimit: number): string {
  return redactSnapshotText(value, { previewLimit }).replace(/\s+/gu, " ");
}

// Group before the event window is applied. One verbose tool call must not
// push every other conversation out of the operator's catch-up view.
export async function createActivityRecaps(
  projectRoot: string,
  runs: readonly INeonGatewayShadowRun[]
): Promise<readonly INeonActivityRecap[]> {
  const groups = new Map<string, INeonGatewayShadowRun[]>();
  const byRunId = new Map<string, string>();
  for (const run of [...runs].reverse().sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))) {
    if (!isNeonChatMessageVisibleAsContext({
      runId: run.runId, direction: "inbound", deliveryState: run.delivery.state
    })) continue;
    const id = createNeonChatConversationId(run.request);
    const group = groups.get(id) ?? [];
    group.push(run);
    groups.set(id, group);
    byRunId.set(run.runId, id);
  }
  if (!groups.size) return [];

  let invalid = false;
  const records = await readNeonTasks(projectRoot, { onInvalidRecord: () => { invalid = true; } }).catch(() => null);
  const tasks = invalid ? null : records;
  const pending = new Map<string, string[]>();
  for (const task of tasks ?? []) {
    if (task.status === "done" || task.status === "cancelled") continue;
    // A channel can contain many threads. Only an unambiguous linked run
    // identifies the chat. Never guess based on a channel name or text.
    const ids = new Set(task.runIds.map((runId) => byRunId.get(runId)));
    if (ids.size !== 1 || ids.has(undefined)) continue;
    const [id] = ids;
    if (!id) continue;
    const belongsToChat = groups.get(id)?.some(({ runId, request }) =>
      task.runIds.includes(runId) && task.ownerAgentId === request.agentId &&
      task.channel === request.channel && (!task.channelId || task.channelId === request.channelId)
    );
    if (!belongsToChat) continue;
    const titles = pending.get(id) ?? [];
    titles.push(excerpt(task.title, 120));
    pending.set(id, titles);
  }

  const recaps: INeonActivityRecap[] = [];
  for (const [conversationId, group] of groups) {
    const latest = group[0];
    if (!latest) continue;
    const { request } = latest;
    const sourceId = discordQuotaSourceRunId(latest);
    const topic = sourceId
      ? group.find((run) => run.runId === sourceId && run.request.userId === request.userId)?.request
      : request;
    const completed = group.find((run) => run.status === "completed" && run.finalText.trim());
    let failure: string | undefined;
    if (latest.status === "failed") {
      failure = readNeonCodexUsageLimitFailure(latest.events)
        ? latest.finalText
        : latest.events.find((event) => event.kind === "failed")?.message || latest.finalText;
    }
    const titles = pending.get(conversationId) ?? [];
    recaps.push({
      conversationId, runId: latest.runId, runCount: group.length,
      channel: request.channel, channelId: request.channelId, agentId: request.agentId,
      ...(request.threadId ? { threadId: request.threadId } : {}),
      updatedAt: latest.completedAt, status: latest.status,
      topic: excerpt(topic?.goal?.trim() || topic?.contentPreview || request.agentId, 140),
      ...(completed ? { result: excerpt(completed.finalText, 320) } : {}),
      ...(failure ? { failure: excerpt(failure, 180) } : {}),
      openTaskCount: tasks ? titles.length : null,
      openTasks: titles.slice(0, 2)
    });
  }
  return recaps;
}
