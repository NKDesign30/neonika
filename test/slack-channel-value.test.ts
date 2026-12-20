import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";

import {
  createDryRunHarness,
  createNeonSessionActorQueue,
  dispatchNeonSlackMessage,
  fetchNeonMissionControlGatewaySnapshot,
  isNeonTaskChannel,
  listenNeonGatewayHttpServer,
  readNeonGatewayStatus
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];

after(async () => {
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
});

/** A real Slack run, produced by the dispatch path with the dry harness and replies unarmed. */
async function createProjectWithSlackRun(): Promise<string> {
  const projectRoot = await mkdtemp(join(tmpdir(), "neonika-slack-channel-"));
  tempRoots.push(projectRoot);
  await dispatchNeonSlackMessage(
    { teamId: "T1", channelId: "C1", messageTs: "1700000000.000100", userId: "UOWNER", content: "status?" },
    { postMessage: async () => ({ messageId: "unused" }) },
    {
      projectRoot,
      accountId: "default",
      agentId: "chaty",
      mode: "read-only",
      resolveOutboundStage: async () => undefined,
      replyPlacement: "thread",
      harness: createDryRunHarness(),
      sessionQueue: createNeonSessionActorQueue(),
      resolveMemory: async () => ({ state: "skipped", hitCount: 0, note: "fixture" })
    }
  );
  return projectRoot;
}

describe("Slack as a channel value", () => {
  it("survives the run store and the gateway status", async () => {
    const projectRoot = await createProjectWithSlackRun();

    const status = await readNeonGatewayStatus(projectRoot);

    assert.equal(status.latestRun?.channel, "slack");
  });

  it("is listed by the Mission Control gateway snapshot served over HTTP", async () => {
    const projectRoot = await createProjectWithSlackRun();
    const handle = await listenNeonGatewayHttpServer({ projectRoot }, { host: "127.0.0.1", port: 0 });

    try {
      const snapshot = await fetchNeonMissionControlGatewaySnapshot(handle.url);

      assert.deepEqual(
        snapshot.recentRuns.map((run) => run.channel),
        ["slack"]
      );
      assert.equal(snapshot.latestRun?.channel, "slack");
    } finally {
      await handle.close();
    }
  });

  it("is accepted as a task channel and as a context-pack channel over HTTP and the CLI", async () => {
    const projectRoot = await createProjectWithSlackRun();
    const handle = await listenNeonGatewayHttpServer({ projectRoot }, { host: "127.0.0.1", port: 0 });

    try {
      const response = await fetch(`${handle.url}/api/neon-context/pack?agentId=chaty&channel=slack`);
      assert.equal(response.status, 200);
    } finally {
      await handle.close();
    }

    const { stdout } = await execFileAsync(
      process.execPath,
      [join(process.cwd(), "dist", "src", "cli.js"), "context-pack", "chaty", "slack"],
      { cwd: projectRoot, env: { HOME: process.env["HOME"] ?? "", PATH: process.env["PATH"] ?? "", NODE_ENV: "test" } }
    );

    assert.equal(isNeonTaskChannel("slack"), true);
    assert.match(stdout, /Agent: chaty .* channel: slack/);
  });
});
