// Adapted from NK Design's Neon runtime tests for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  chunkNeonSlackReply,
  createNeonSessionActorQueue,
  createNeonSlackGatewayMessage,
  dispatchNeonSlackMessage,
  formatNeonSlackMrkdwn,
  readNeonGatewayRuns,
  type ICodexHarness,
  type IMemoryAttachment,
  type INeonSlackDispatchDependencies,
  type INeonSlackDispatchInput,
  type INeonSlackReplyTransport
} from "../src/index.js";

const tempRoots: string[] = [];
const skippedMemory: IMemoryAttachment = { state: "skipped", hitCount: 0, note: "No fixture memory hits" };

after(async () => {
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
});

function createHarness(finalText: string): ICodexHarness {
  return {
    id: "codex-app-server",
    run: async (input) => ({
      sessionKey: "fixture-session",
      memoryState: input.memory.state,
      events: [],
      finalText
    })
  };
}

async function createDependencies(
  overrides: Partial<INeonSlackDispatchDependencies> = {}
): Promise<INeonSlackDispatchDependencies> {
  const projectRoot = await mkdtemp(join(tmpdir(), "neonika-slack-dispatch-"));
  tempRoots.push(projectRoot);
  return {
    projectRoot,
    accountId: "default",
    agentId: "neo",
    mode: "read-only",
    resolveOutboundStage: async () => "canary",
    replyPlacement: "thread",
    harness: createHarness("**Done.** Details at [the docs](https://example.com/docs)."),
    sessionQueue: createNeonSessionActorQueue(),
    resolveMemory: async () => skippedMemory,
    ...overrides
  };
}

interface IPostedMessage {
  readonly channelId: string;
  readonly text: string;
  readonly threadTs?: string;
}

function createTransport(): { readonly transport: INeonSlackReplyTransport; readonly posted: IPostedMessage[] } {
  const posted: IPostedMessage[] = [];
  return {
    posted,
    transport: {
      postMessage: async (message) => {
        posted.push(message);
        return { messageId: `reply-${posted.length}` };
      }
    }
  };
}

const input: INeonSlackDispatchInput = {
  teamId: "T1",
  channelId: "C1",
  messageTs: "1700000000.000100",
  userId: "UOWNER",
  userDisplayName: "Ada",
  content: "what is next?"
};

describe("Slack dispatch", () => {
  it("answers once, as mrkdwn, in the thread of the triggering message", async () => {
    const dependencies = await createDependencies();
    const { transport, posted } = createTransport();

    const result = await dispatchNeonSlackMessage(input, transport, dependencies);

    assert.equal(result.state, "sent");
    assert.deepEqual(posted, [
      {
        channelId: "C1",
        text: "*Done.* Details at <https://example.com/docs|the docs>.",
        threadTs: "1700000000.000100"
      }
    ]);
    const runs = await readNeonGatewayRuns(dependencies.projectRoot, { maxRuns: 10 });
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.request.channel, "slack");
    assert.equal(runs[0]?.status, "completed");
    assert.equal(runs[0]?.delivery.state, "delivered");
    assert.equal(runs[0]?.delivery.messageId, "reply-1");
    assert.equal(runs[0]?.delivery.cutoverStage, "canary");
  });

  it("does not run or answer the same Slack message twice", async () => {
    const dependencies = await createDependencies();
    const { transport, posted } = createTransport();

    await dispatchNeonSlackMessage(input, transport, dependencies);
    const second = await dispatchNeonSlackMessage(input, transport, dependencies);

    assert.equal(second.state, "duplicate");
    assert.equal(posted.length, 1);
    assert.equal((await readNeonGatewayRuns(dependencies.projectRoot, { maxRuns: 10 })).length, 1);
  });

  it("records a terminal run but posts nothing while replies are not armed", async () => {
    const dependencies = await createDependencies({ resolveOutboundStage: async () => undefined });
    const { transport, posted } = createTransport();

    const result = await dispatchNeonSlackMessage(input, transport, dependencies);

    assert.equal(result.state, "suppressed");
    assert.equal(posted.length, 0);
    const runs = await readNeonGatewayRuns(dependencies.projectRoot, { maxRuns: 10 });
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.status, "completed");
    assert.equal(runs[0]?.mode, "shadow");
    assert.equal(runs[0]?.delivery.state, "suppressed");
  });

  it("answers a suppressed run once replies are armed, without running it again", async () => {
    let armed = false;
    let harnessRuns = 0;
    const dependencies = await createDependencies({
      resolveOutboundStage: async () => (armed ? "canary" : undefined),
      harness: {
        id: "codex-app-server",
        run: async (harnessInput) => {
          harnessRuns += 1;
          return { sessionKey: "fixture-session", memoryState: harnessInput.memory.state, events: [], finalText: "Ok." };
        }
      }
    });
    const { transport, posted } = createTransport();

    await dispatchNeonSlackMessage(input, transport, dependencies);
    armed = true;
    const redelivered = await dispatchNeonSlackMessage(input, transport, dependencies);

    assert.equal(redelivered.state, "sent");
    assert.equal(harnessRuns, 1);
    assert.equal(posted.length, 1);
  });

  it("never stores a running run: the store only ever holds terminal runs", async () => {
    let projectRoot = "";
    let seenWhileRunning: number | undefined;
    const dependencies = await createDependencies({
      harness: {
        id: "codex-app-server",
        run: async (harnessInput) => {
          seenWhileRunning = (await readNeonGatewayRuns(projectRoot)).length;
          return { sessionKey: "fixture-session", memoryState: harnessInput.memory.state, events: [], finalText: "Ok." };
        }
      }
    });
    projectRoot = dependencies.projectRoot;
    const { transport } = createTransport();

    await dispatchNeonSlackMessage(input, transport, dependencies);

    assert.equal(seenWhileRunning, 0);
  });

  it("records a failed run when the harness throws and tells the sender", async () => {
    const dependencies = await createDependencies({
      harness: {
        id: "codex-app-server",
        run: async () => {
          throw new Error("app-server went away");
        }
      }
    });
    const { transport, posted } = createTransport();

    const result = await dispatchNeonSlackMessage(input, transport, dependencies);

    assert.equal(result.state, "sent");
    const runs = await readNeonGatewayRuns(dependencies.projectRoot, { maxRuns: 10 });
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.status, "failed");
    assert.equal(posted.length, 1);
    assert.match(posted[0]?.text ?? "", /could not finish/);
  });

  it("tells the sender when a run produced no answer", async () => {
    const dependencies = await createDependencies({ harness: createHarness("   ") });
    const { transport, posted } = createTransport();

    await dispatchNeonSlackMessage(input, transport, dependencies);

    assert.equal(posted.length, 1);
    assert.match(posted[0]?.text ?? "", /could not finish/);
  });

  it("keeps a thread reply in its thread and shares that thread's session", async () => {
    const dependencies = await createDependencies();
    const { transport, posted } = createTransport();
    const reply: INeonSlackDispatchInput = { ...input, messageTs: "1700000050.000200", threadTs: input.messageTs };

    await dispatchNeonSlackMessage(reply, transport, dependencies);

    assert.equal(posted[0]?.threadTs, input.messageTs);
    assert.equal(
      createNeonSlackGatewayMessage(reply, dependencies).threadId,
      createNeonSlackGatewayMessage(input, dependencies).threadId
    );
  });

  it("lets a second agent on the same account answer the same message itself", async () => {
    const first = await createDependencies();
    const second: INeonSlackDispatchDependencies = {
      ...first,
      agentId: "chaty",
      harness: createHarness("Second agent here")
    };
    const { transport, posted } = createTransport();

    await dispatchNeonSlackMessage(input, transport, first);
    const result = await dispatchNeonSlackMessage(input, transport, second);

    assert.equal(result.state, "sent");
    assert.equal(posted[1]?.text, "Second agent here");
    assert.equal((await readNeonGatewayRuns(first.projectRoot, { maxRuns: 10 })).length, 2);
  });

  it("answers in the channel when placement is channel, like Discord", async () => {
    const dependencies = await createDependencies({ replyPlacement: "channel" });
    const { transport, posted } = createTransport();

    await dispatchNeonSlackMessage(input, transport, dependencies);

    assert.equal(posted[0]?.threadTs, undefined);
    assert.equal(createNeonSlackGatewayMessage(input, dependencies).threadId, undefined);
  });

  it("redacts a token the agent echoed before it reaches Slack or the run store", async () => {
    const leaked = ["xoxb", "1234567890", "abcdefghij"].join("-");
    const dependencies = await createDependencies({ harness: createHarness(`token is ${leaked}`) });
    const { transport, posted } = createTransport();

    await dispatchNeonSlackMessage(input, transport, dependencies);

    assert.ok(!posted[0]?.text.includes(leaked));
    const runs = await readNeonGatewayRuns(dependencies.projectRoot, { maxRuns: 10 });
    assert.ok(!JSON.stringify(runs).includes(leaked));
  });
});

describe("Slack reply format", () => {
  it("converts the Markdown agents write into mrkdwn", () => {
    const mrkdwn = formatNeonSlackMrkdwn(
      ["## Status", "- **Build** is *green*", "- ~~old~~ new", "Price < 5 & > 3"].join("\n")
    );

    assert.equal(mrkdwn, ["*Status*", "• *Build* is _green_", "• ~old~ new", "Price &lt; 5 &amp; &gt; 3"].join("\n"));
  });

  it("leaves code alone apart from entities and the fence language", () => {
    const mrkdwn = formatNeonSlackMrkdwn("Use `a < b`:\n```ts\nconst x = **y** && z;\n```");

    assert.equal(mrkdwn, "Use `a &lt; b`:\n```\nconst x = **y** &amp;&amp; z;\n```");
  });

  it("keeps names with underscores, bold italics and links with parentheses intact", () => {
    assert.equal(formatNeonSlackMrkdwn("File __init__.py and a__b__c"), "File __init__.py and a__b__c");
    assert.equal(formatNeonSlackMrkdwn("***important***"), "*_important_*");
    assert.equal(
      formatNeonSlackMrkdwn("[Wiki](https://en.wikipedia.org/wiki/Foo_(Bar))"),
      "<https://en.wikipedia.org/wiki/Foo_(Bar)|Wiki>"
    );
    assert.equal(formatNeonSlackMrkdwn("```c#\nvar x = 1;\n```"), "```\nvar x = 1;\n```");
  });

  it("splits a long reply into several messages", () => {
    const chunks = chunkNeonSlackReply(Array.from({ length: 200 }, (_, index) => `Line ${index} ${"x".repeat(40)}`).join("\n"));

    assert.ok(chunks.length > 1);
    assert.ok(chunks.every((chunk) => chunk.length <= 3_500));
  });
});
