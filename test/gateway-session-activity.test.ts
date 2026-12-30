// Adapted in part from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  createNeonActivitySnapshot,
  createNeonSessionsSnapshot,
  renderNeonActivityReport,
  renderNeonSessionsReport,
  writeNeonGatewayRun,
  writeNeonTask,
  resolveNeonTaskStatePaths,
  type INeonGatewayShadowRun
} from "../src/index.js";

const redactionFixture = ["OPENAI_API_KEY", "sk-test-secret" + "0".repeat(12)].join("=");

describe("Neonika Sessions and Activity snapshots", () => {
  it("groups Gateway runs into durable Neon session rows", async () => {
    const projectRoot = await createTempProjectRoot();

    try {
      await writeNeonGatewayRun(projectRoot, createSessionRun(projectRoot, "run-1", "completed"));
      await writeNeonGatewayRun(projectRoot, createSessionRun(projectRoot, "run-2", "failed"));

      const snapshot = await createNeonSessionsSnapshot(projectRoot, {
        now: () => new Date("2026-05-31T22:00:00.000Z")
      });

      assert.equal(snapshot.state, "ready");
      assert.equal(snapshot.totals.sessions, 1);
      assert.equal(snapshot.totals.runs, 2);
      assert.equal(snapshot.totals.failedRuns, 1);
      assert.equal(snapshot.totals.runningRuns, 0);
      assert.deepEqual(snapshot.totals.tokenTotals, {
        inputTokens: 16,
        outputTokens: 6,
        totalTokens: 22
      });
      assert.equal(snapshot.sessions[0]?.key, "session-key-1");
      assert.equal(snapshot.sessions[0]?.runCount, 2);
      assert.equal(snapshot.sessions[0]?.messageCount, 4);
      assert.equal(snapshot.sessions[0]?.sessionStatus, "failed");
      assert.equal(snapshot.sessions[0]?.runningRuns, 0);
      assert.deepEqual(snapshot.sessions[0]?.tokenTotals, {
        inputTokens: 16,
        outputTokens: 6,
        totalTokens: 22
      });
      assert.equal(snapshot.sessions[0]?.goal, "Ship Neonika Discord parity");
      const transcript = snapshot.sessions[0]?.transcript;
      assert.ok(transcript);
      assert.equal(transcript.conversationId.startsWith("chat-"), true);
      assert.equal(
        transcript.chatPath,
        `/mission-control/chat?replayConversationId=${transcript.conversationId}&replayChannelId=900000000000000005`
      );
      assert.equal(transcript.replayPath, "/mission-control/activity?sessionKey=session-key-1");
      assert.equal(
        transcript.apiPath,
        `/api/neon-replay?sessionKey=session-key-1&conversationId=${transcript.conversationId}&channelId=900000000000000005`
      );
      assert.equal(snapshot.sessions[0]?.latestRunId, "run-2");
      assert.equal(snapshot.sessions[0]?.workspaceName.startsWith("/"), false);
      const report = renderNeonSessionsReport(snapshot);
      assert.match(report, /Neonika Sessions: ready/);
      assert.match(report, /status: failed \(latest=failed\)/);
      assert.match(report, /tokens: 22 \(16 in \/ 6 out\)/);
      assert.match(report, /goal: Ship Neonika Discord parity/);
      assert.match(report, /transcript: \/mission-control\/activity\?sessionKey=session-key-1/);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("keeps the original topic and the confirmed quota notice across a continuation", async () => {
    const projectRoot = await createTempProjectRoot();
    try {
      const failed = createSessionRun(projectRoot, "quota-source", "failed");
      const notice = "Wieder verfügbar ab 12:55.";
      await writeNeonGatewayRun(projectRoot, {
        ...failed, finalText: notice,
        events: [
          { kind: "failed", message: "Upgrade now" },
          { kind: "failed", code: "usage-limit-exceeded", message: notice }
        ]
      });
      const paused = await createNeonActivitySnapshot(projectRoot);
      assert.equal(paused.recaps[0]?.failure, notice);
      const resumed = createSessionRun(projectRoot, "resumed", "completed");
      await writeNeonGatewayRun(projectRoot, {
        ...resumed, startedAt: "2026-05-31T21:03:00.000Z", completedAt: "2026-05-31T21:04:00.000Z",
        request: { ...resumed.request, goal: "Internal recovery instructions", messageId: "recovery-quota:quota-source" }
      });
      const after = await createNeonActivitySnapshot(projectRoot);
      assert.equal(after.recaps[0]?.runId, resumed.runId);
      assert.equal(after.recaps[0]?.topic, failed.request.goal);
      assert.equal(after.recaps[0]?.failure, undefined);
      assert.equal(after.recaps[0]?.result, resumed.finalText);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("recaps each real chat outside the event limit with its last result and open linked work", async () => {
    const projectRoot = await createTempProjectRoot();
    try {
      const first = createSessionRun(projectRoot, "recap-1", "completed");
      const failed = createSessionRun(projectRoot, "recap-2", "failed");
      await writeNeonGatewayRun(projectRoot, failed);
      await writeNeonGatewayRun(projectRoot, { ...first, finalText: "Build passed. " + redactionFixture });
      await writeNeonGatewayRun(projectRoot, {
        ...first, runId: "other-chat", request: { ...first.request, threadId: "other" }, finalText: "Different answer"
      });
      await writeNeonGatewayRun(projectRoot, createSessionRun(projectRoot, "cron-synthetic", "completed"));
      const task = {
        taskId: "pending", title: "Verify /Users/operator/secret/report", source: "run", status: "blocked",
        channel: first.request.channel, channelId: first.request.channelId, ownerAgentId: first.request.agentId,
        priority: "normal", labels: [], links: [], runIds: [first.runId, failed.runId],
        createdAt: first.startedAt, updatedAt: first.completedAt
      } as const;
      await writeNeonTask(projectRoot, task);
      await writeNeonTask(projectRoot, { ...task, taskId: "closed", title: "No longer open" });
      await writeNeonTask(projectRoot, { ...task, taskId: "closed", status: "done", updatedAt: failed.completedAt });
      await writeNeonTask(projectRoot, { ...task, taskId: "mismatch", channelId: "elsewhere" });
      await writeNeonTask(projectRoot, { ...task, taskId: "ambiguous", runIds: [first.runId, "other-chat"] });

      const snapshot = await createNeonActivitySnapshot(projectRoot, { maxEntries: 1 });
      assert.equal(snapshot.entries.length, 1);
      assert.equal(snapshot.recaps.length, 2);
      const [current, other] = snapshot.recaps;
      assert.ok(current && other);
      assert.equal(current.runId, failed.runId);
      assert.equal(current.runCount, 2);
      assert.equal(current.status, "failed");
      assert.equal(current.topic, failed.request.goal);
      assert.equal(current.failure, "Command failed");
      assert.match(current.result ?? "", /Build passed/);
      assert.equal(current.openTaskCount, 1);
      assert.deepEqual(current.openTasks, ["Verify [REDACTED_PATH]"]);
      assert.equal(other.result, "Different answer");
      assert.equal(other.openTaskCount, 0);
      assert.notEqual(current.conversationId, other.conversationId);
      assert.doesNotMatch(JSON.stringify(snapshot.recaps), /sk-test-secret|No longer open|secret\/report|synthetic/);
      assert.match(renderNeonActivityReport(snapshot), /Build passed/);

      // Only other-chat and a synthetic run are in the smaller window. The
      // missing link to recap-1 must not make "ambiguous" look thread-local.
      const small = await createNeonActivitySnapshot(projectRoot, { maxRuns: 2 });
      assert.equal(small.recaps[0]?.runId, "other-chat");
      assert.equal(small.recaps[0]?.openTaskCount, 0);
      await appendFile(resolveNeonTaskStatePaths(projectRoot).tasksPath, "broken-record\n");
      const uncertain = await createNeonActivitySnapshot(projectRoot);
      assert.equal(uncertain.recaps[0]?.openTaskCount, null);
      assert.deepEqual(uncertain.recaps[0]?.openTasks, []);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("keeps running and cancelled work separate from completed results", async () => {
    const projectRoot = await createTempProjectRoot();
    try {
      for (const status of ["running", "cancelled"] as const) {
        const run = createSessionRun(projectRoot, "recap-" + status, status);
        await writeNeonGatewayRun(projectRoot, {
          ...run, request: { ...run.request, accountId: status, goal: "A".repeat(900) }
        });
      }
      const { recaps } = await createNeonActivitySnapshot(projectRoot);
      assert.deepEqual(recaps.map((item) => item.status).sort(), ["cancelled", "running"]);
      for (const recap of recaps) {
        assert.ok(recap.topic.length < 200);
        assert.equal(recap.result, undefined);
        assert.equal(recap.failure, undefined);
      }
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("projects Gateway run events into redacted activity entries", async () => {
    const projectRoot = await createTempProjectRoot();

    try {
      await writeNeonGatewayRun(projectRoot, createSessionRun(projectRoot, "run-activity", "failed"));

      const snapshot = await createNeonActivitySnapshot(projectRoot, {
        now: () => new Date("2026-05-31T22:00:00.000Z")
      });
      const serialized = JSON.stringify(snapshot);

      assert.equal(snapshot.state, "ready");
      assert.equal(snapshot.totals.runs, 1);
      assert.ok(snapshot.totals.entries >= 7);
      assert.ok(snapshot.totals.errors >= 2);
      assert.ok(snapshot.entries.some((entry) => entry.kind === "delivery"));
      assert.ok(snapshot.entries.some((entry) => entry.kind === "command" && entry.status === "error"));
      assert.ok(snapshot.entries.some((entry) => entry.kind === "usage" && entry.summary.includes("8 token")));
      assert.doesNotMatch(serialized, /\/Users\/operator\/secret/);
      assert.doesNotMatch(serialized, /sk-test-secret/);
      assert.match(serialized, /\[REDACTED_PATH\]/);
      assert.match(serialized, /\[REDACTED\]/);
      assert.match(renderNeonActivityReport(snapshot), /Neonika Activity: ready/);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("hides internal channel progress tool events from activity entries", async () => {
    const projectRoot = await createTempProjectRoot();
    const baseRun = createSessionRun(projectRoot, "run-hidden-progress", "completed");
    const run: INeonGatewayShadowRun = {
      ...baseRun,
      events: [
        {
          kind: "tool-output",
          toolName: "codex-app-server",
          output: "turn.completed turn-1 status=completed",
          hideFromChannelProgress: true
        },
        {
          kind: "tool-output",
          toolName: "shell",
          output: "visible"
        },
        {
          kind: "final",
          text: "Done"
        }
      ]
    };

    try {
      await writeNeonGatewayRun(projectRoot, run);

      const snapshot = await createNeonActivitySnapshot(projectRoot);
      const serialized = JSON.stringify(snapshot);

      assert.doesNotMatch(serialized, /turn\.completed/u);
      assert.ok(snapshot.entries.some((entry) => entry.summary === "shell returned output."));
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("treats a persisted running Gateway run as an active session and activity row", async () => {
    const projectRoot = await createTempProjectRoot();

    try {
      await writeNeonGatewayRun(projectRoot, createSessionRun(projectRoot, "run-running", "running"));

      const sessions = await createNeonSessionsSnapshot(projectRoot, {
        now: () => new Date("2026-05-31T22:00:00.000Z")
      });
      const activity = await createNeonActivitySnapshot(projectRoot, {
        now: () => new Date("2026-05-31T22:00:00.000Z")
      });
      const runEntry = activity.entries.find(
        (entry) => entry.id === "run-running:002:run"
      );

      assert.equal(sessions.totals.runningRuns, 1);
      assert.equal(sessions.sessions[0]?.sessionStatus, "running");
      assert.equal(sessions.sessions[0]?.latestRunStatus, "running");
      assert.equal(runEntry?.status, "running");
      assert.match(renderNeonSessionsReport(sessions), /status: running \(latest=running\)/);
      assert.match(renderNeonActivityReport(activity), /codex-app-server running/);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("merges tool activity by toolCallId without leaking tool output secrets", async () => {
    const projectRoot = await createTempProjectRoot();

    try {
      await writeNeonGatewayRun(projectRoot, createToolCallRun(projectRoot));

      const snapshot = await createNeonActivitySnapshot(projectRoot, {
        now: () => new Date("2026-05-31T22:00:00.000Z")
      });
      const serialized = JSON.stringify(snapshot);
      const shellEntry = snapshot.entries.find((entry) => entry.id === "run-tool-call:tool:call-shell-1");

      assert.ok(shellEntry);
      assert.equal(shellEntry.toolCallId, "call-shell-1");
      assert.equal(shellEntry.kind, "tool");
      assert.equal(shellEntry.status, "done");
      assert.equal(shellEntry.title, "Tool shell");
      assert.equal(shellEntry.summary, "shell returned output.");
      assert.equal(snapshot.entries.filter((entry) => entry.title === "Tool shell").length, 1);
      assert.doesNotMatch(serialized, /sk-test-secret/);
      assert.match(serialized, /\[REDACTED\]/);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("marks a tool-call with a dangling tool-start (no output) as running", async () => {
    const projectRoot = await createTempProjectRoot();

    try {
      await writeNeonGatewayRun(projectRoot, createToolCallRun(projectRoot));

      const snapshot = await createNeonActivitySnapshot(projectRoot, {
        now: () => new Date("2026-05-31T22:00:00.000Z")
      });
      const browserEntry = snapshot.entries.find(
        (entry) => entry.id === "run-tool-call:tool:call-browser-1"
      );
      const shellEntry = snapshot.entries.find(
        (entry) => entry.id === "run-tool-call:tool:call-shell-1"
      );

      assert.equal(browserEntry?.status, "running");
      assert.equal(shellEntry?.status, "done");
      assert.ok(snapshot.totals.running >= 1);
      assert.match(renderNeonActivityReport(snapshot), /status: running/);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });

  it("returns empty snapshots when no Gateway runs exist", async () => {
    const projectRoot = await createTempProjectRoot();

    try {
      const sessions = await createNeonSessionsSnapshot(projectRoot);
      const activity = await createNeonActivitySnapshot(projectRoot);

      assert.equal(sessions.state, "empty");
      assert.equal(sessions.sessions.length, 0);
      assert.equal(activity.state, "empty");
      assert.equal(activity.entries.length, 0);
    } finally {
      await rm(projectRoot, { force: true, recursive: true });
    }
  });
});

function createSessionRun(
  projectRoot: string,
  runId: string,
  status: INeonGatewayShadowRun["status"]
): INeonGatewayShadowRun {
  const failed = status === "failed";

  return {
    runId,
    mode: "shadow",
    status,
    request: {
      channel: "discord",
      accountId: "default",
      guildId: "900000000000000001",
      channelId: "900000000000000005",
      threadId: "thread-1",
      messageId: `${runId}-message`,
      userId: "operator",
      userDisplayName: "Operator",
      agentId: "chaty",
      workspaceRoot: projectRoot,
      mode: "read-only",
      goal: "Ship Neonika Discord parity",
      contentPreview: "Session and activity smoke",
      receivedAt: failed ? "2026-05-31T21:02:00.000Z" : "2026-05-31T21:00:00.000Z"
    },
    harnessId: "codex-app-server",
    harnessSessionKey: "session-key-1",
    memoryState: failed ? "failed" : "attached",
    events: [
      {
        kind: "tool-start",
        toolName: "shell"
      },
      {
        kind: "tool-output",
        toolName: "shell",
        output: "OPENAI_API_KEY=sk-test-secret-1234567890"
      },
      {
        kind: "file-write",
        path: "/Users/operator/secret/project/output.txt"
      },
      {
        kind: "command-exit",
        command: "npm test",
        exitCode: failed ? 1 : 0
      },
      {
        kind: "token-usage",
        inputTokens: failed ? 6 : 10,
        outputTokens: failed ? 2 : 4,
        totalTokens: failed ? 8 : 14
      },
      failed
        ? {
            kind: "failed",
            message: "Command failed"
          }
        : {
            kind: "final",
            text: "Done"
          }
    ],
    finalText: failed ? "Command failed" : "Done",
    delivery: {
      state: "suppressed",
      targetChannel: "discord",
      targetChannelId: "900000000000000005",
      reason: "shadow-mode",
      finalText: failed ? "Command failed" : "Done"
    },
    startedAt: failed ? "2026-05-31T21:02:00.000Z" : "2026-05-31T21:00:00.000Z",
    completedAt: failed ? "2026-05-31T21:02:02.000Z" : "2026-05-31T21:00:01.000Z"
  };
}

function createToolCallRun(projectRoot: string): INeonGatewayShadowRun {
  return {
    ...createSessionRun(projectRoot, "run-tool-call", "completed"),
    events: [
      {
        kind: "tool-start",
        toolName: "shell",
        toolCallId: "call-shell-1"
      },
      {
        kind: "tool-output",
        toolName: "shell",
        toolCallId: "call-shell-1",
        output: "OPENAI_API_KEY=sk-test-secret-1234567890"
      },
      {
        kind: "tool-start",
        toolName: "browser",
        toolCallId: "call-browser-1"
      },
      {
        kind: "final",
        text: "Done"
      }
    ]
  };
}

async function createTempProjectRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "neonika-session-activity-"));
}
