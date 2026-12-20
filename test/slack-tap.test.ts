// Adapted from NK Design's Neon runtime tests for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";

import {
  assertNeonSlackTapWorkspace,
  createNeonSessionActorQueue,
  createNeonSlackInboundReplayGuard,
  createNeonSlackReplyTransport,
  createNeonSlackTapEventHandler,
  fetchNeonSlackIdentity,
  openNeonSlackSocketUrl,
  readNeonGatewayRuns,
  resolveGatewayStatePaths,
  resolveNeonCutoverPromotionPath,
  resolveNeonSlackOutboundStage,
  resolveNeonSlackOutboundStageFromState,
  resolveNeonSlackTapConfig,
  runNeonSlackSocketMode,
  runNeonSlackTap,
  writeNeonCutoverPromotion,
  type ICodexHarness,
  type INeonSlackSocket,
  type TNeonSlackSocketStatus
} from "../src/index.js";

const tempRoots: string[] = [];

after(async () => {
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
});

async function createProjectRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

// Token-shaped fixtures are assembled at runtime so no literal sits in the tree.
const botToken = ["xoxb", "1234567890", "fixturebottoken"].join("-");
const appToken = ["xapp", "1", "A0FIXTURE", "fixtureapptoken"].join("-");

interface IFakeSocket extends INeonSlackSocket {
  readonly sent: string[];
  receive(message: unknown): void;
  readonly closed: boolean;
}

function createFakeSocket(): IFakeSocket {
  let messageListener: ((text: string) => void) | undefined;
  let closeListener: (() => void) | undefined;
  let closed = false;
  const sent: string[] = [];
  return {
    sent,
    get closed() {
      return closed;
    },
    onMessage: (listener) => {
      messageListener = listener;
    },
    onClose: (listener) => {
      closeListener = listener;
    },
    send: (text) => {
      sent.push(text);
    },
    close: () => {
      if (!closed) {
        closed = true;
        closeListener?.();
      }
    },
    receive: (message) => {
      messageListener?.(typeof message === "string" ? message : JSON.stringify(message));
    }
  };
}

async function nextTick(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, ...init });
}

const fixtureHarness: ICodexHarness = {
  id: "codex-app-server",
  run: async (input) => ({
    sessionKey: "fixture-session",
    memoryState: input.memory.state,
    events: [],
    finalText: "On it."
  })
};

describe("Slack Socket Mode", () => {
  it("acknowledges an event before handing its payload on", async () => {
    const socket = createFakeSocket();
    const abort = new AbortController();
    const events: unknown[] = [];
    const statuses: TNeonSlackSocketStatus[] = [];

    const running = runNeonSlackSocketMode({
      openUrl: async () => "wss://fixture",
      createSocket: () => socket,
      onEvent: async (payload) => {
        events.push({ payload, ackedFirst: socket.sent.length === 1 });
      },
      onStatus: (status) => statuses.push(status),
      signal: abort.signal,
      sleep: async () => undefined
    });
    await nextTick();
    socket.receive({ type: "hello" });
    socket.receive({ type: "events_api", envelope_id: "env-1", payload: { team_id: "T1" } });
    await nextTick();
    abort.abort();
    await running;

    assert.deepEqual(socket.sent, [JSON.stringify({ envelope_id: "env-1" })]);
    assert.deepEqual(events, [{ payload: { team_id: "T1" }, ackedFirst: true }]);
    assert.deepEqual(statuses, ["connecting", "connected", "disconnected"]);
  });

  it("opens a fresh connection when Slack asks to disconnect", async () => {
    const sockets: IFakeSocket[] = [];
    const abort = new AbortController();
    let opened = 0;

    const running = runNeonSlackSocketMode({
      openUrl: async () => {
        opened += 1;
        return `wss://fixture-${opened}`;
      },
      createSocket: () => {
        const socket = createFakeSocket();
        sockets.push(socket);
        return socket;
      },
      onEvent: async () => undefined,
      signal: abort.signal,
      sleep: async () => undefined
    });
    await nextTick();
    sockets[0]?.receive({ type: "hello" });
    sockets[0]?.receive({ type: "disconnect", reason: "refresh_requested" });
    await nextTick();
    await nextTick();
    abort.abort();
    await running;

    assert.equal(sockets[0]?.closed, true);
    assert.equal(opened, 2);
  });

  it("backs off exponentially between failed connection attempts", async () => {
    const abort = new AbortController();
    const waits: number[] = [];
    let attempts = 0;

    await runNeonSlackSocketMode({
      openUrl: async () => {
        attempts += 1;
        if (attempts === 4) {
          abort.abort();
        }
        throw new Error("Slack apps.connections.open failed: HTTP 503");
      },
      onEvent: async () => undefined,
      signal: abort.signal,
      sleep: async (ms) => {
        waits.push(ms);
      }
    });

    assert.deepEqual(waits, [1_000, 2_000, 4_000]);
  });

  it("stops cleanly when aborted while the URL is still being fetched", async () => {
    const abort = new AbortController();
    let created = 0;

    await runNeonSlackSocketMode({
      openUrl: async () => {
        abort.abort();
        return "wss://fixture";
      },
      createSocket: () => {
        created += 1;
        return createFakeSocket();
      },
      onEvent: async () => undefined,
      signal: abort.signal,
      sleep: async () => undefined
    });

    assert.equal(created, 0);
  });

  it("survives garbage on the socket and a failing handler", async () => {
    const socket = createFakeSocket();
    const abort = new AbortController();
    const details: string[] = [];

    const running = runNeonSlackSocketMode({
      openUrl: async () => "wss://fixture",
      createSocket: () => socket,
      onEvent: async () => {
        throw new Error("boom");
      },
      onStatus: (_status, detail) => {
        if (detail) {
          details.push(detail);
        }
      },
      signal: abort.signal,
      sleep: async () => undefined
    });
    await nextTick();
    socket.receive("not json");
    socket.receive({ type: "events_api", envelope_id: "env-2", payload: {} });
    await nextTick();
    assert.equal(socket.closed, false);
    abort.abort();
    await running;

    assert.deepEqual(details, ["event handler failed: boom"]);
  });
});

describe("Slack Web API", () => {
  it("reads the bot identity and a socket URL", async () => {
    const calls: string[] = [];
    const fetchFixture: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      return url.endsWith("/auth.test")
        ? jsonResponse({ ok: true, team_id: "T1", user_id: "UBOT" })
        : jsonResponse({ ok: true, url: "wss://fixture/link" });
    };

    assert.deepEqual(await fetchNeonSlackIdentity(botToken, { fetch: fetchFixture }), {
      teamId: "T1",
      botUserId: "UBOT"
    });
    assert.equal(await openNeonSlackSocketUrl(appToken, { fetch: fetchFixture }), "wss://fixture/link");
    assert.deepEqual(calls, ["https://slack.com/api/auth.test", "https://slack.com/api/apps.connections.open"]);
  });

  it("reports Slack's error code without the token", async () => {
    const fetchFixture: typeof fetch = async () => jsonResponse({ ok: false, error: "not_in_channel" });

    await assert.rejects(
      createNeonSlackReplyTransport(botToken, { fetch: fetchFixture }).postMessage({
        channelId: "C1",
        text: "hello"
      }),
      (error: unknown) =>
        error instanceof Error &&
        error.message === "Slack chat.postMessage failed: not_in_channel" &&
        !error.message.includes(botToken)
    );
  });

  it("posts into the thread and retries once after a rate limit", async () => {
    const bodies: unknown[] = [];
    const authorizations: string[] = [];
    let attempt = 0;
    const fetchFixture: typeof fetch = async (_input, init) => {
      attempt += 1;
      bodies.push(JSON.parse(String(init?.body)));
      authorizations.push(new Headers(init?.headers).get("authorization") ?? "");
      return attempt === 1
        ? new Response("", { status: 429, headers: { "retry-after": "1" } })
        : jsonResponse({ ok: true, ts: "20.5" });
    };
    const waits: number[] = [];

    const sent = await createNeonSlackReplyTransport(botToken, {
      fetch: fetchFixture,
      sleep: async (ms) => {
        waits.push(ms);
      }
    }).postMessage({ channelId: "C1", text: "hello", threadTs: "10.1" });

    assert.deepEqual(sent, { messageId: "20.5" });
    assert.deepEqual(waits, [1_000]);
    assert.equal(bodies.length, 2);
    assert.deepEqual(authorizations, [`Bearer ${botToken}`, `Bearer ${botToken}`]);
    assert.deepEqual(bodies[1], {
      channel: "C1",
      text: "hello",
      mrkdwn: true,
      unfurl_links: false,
      unfurl_media: false,
      thread_ts: "10.1"
    });
  });
});

describe("Slack tap event handler", () => {
  const config = resolveNeonSlackTapConfig({
    NEON_SLACK_BOT_TOKEN: botToken,
    NEON_SLACK_APP_TOKEN: appToken,
    NEON_SLACK_AGENT_ID: "neo",
    NEON_SLACK_ALLOWED_TEAMS: "T1",
    NEON_SLACK_ALLOWED_CHANNELS: "C1",
    NEON_SLACK_ALLOWED_USERS: "UOWNER",
    NEON_SLACK_TAP_REPLY: "1"
  });

  async function createHandler(sharedRoot?: string): Promise<{
    readonly handle: ReturnType<typeof createNeonSlackTapEventHandler>;
    readonly posted: Array<{ readonly channelId: string; readonly text: string; readonly threadTs?: string }>;
    readonly lines: string[];
    readonly projectRoot: string;
  }> {
    const projectRoot = sharedRoot ?? (await createProjectRoot("neonika-slack-tap-"));
    const posted: Array<{ readonly channelId: string; readonly text: string; readonly threadTs?: string }> = [];
    const lines: string[] = [];
    return {
      posted,
      lines,
      projectRoot,
      handle: createNeonSlackTapEventHandler({
        config,
        identity: { teamId: "T1", botUserId: "UBOT" },
        resolveOutboundStage: async () => "canary",
        replayGuard: createNeonSlackInboundReplayGuard(projectRoot, config),
        transport: {
          postMessage: async (message) => {
            posted.push(message);
            return { messageId: "30.1" };
          }
        },
        dependencies: {
          projectRoot,
          harness: fixtureHarness,
          sessionQueue: createNeonSessionActorQueue(),
          resolveMemory: async () => ({ state: "skipped", hitCount: 0, note: "fixture" })
        },
        log: (line) => lines.push(line)
      })
    };
  }

  function mention(user: string, text = "<@UBOT> Status?"): unknown {
    return {
      team_id: "T1",
      event: { type: "app_mention", channel: "C1", user, text, ts: "1700000000.000100" }
    };
  }

  const sameMentionAsMessage = {
    team_id: "T1",
    event: { type: "message", channel: "C1", user: "UOWNER", text: "<@UBOT> Status?", ts: "1700000000.000100" }
  };

  it("answers a mention once when Slack delivers it as app_mention and as message at the same moment", async () => {
    const { handle, posted, projectRoot } = await createHandler();

    const outcomes = await Promise.all([handle(mention("UOWNER")), handle(sameMentionAsMessage)]);

    assert.deepEqual(outcomes.map((outcome) => outcome.state).sort(), ["dispatched", "dropped"]);
    assert.deepEqual(posted, [{ channelId: "C1", text: "On it.", threadTs: "1700000000.000100" }]);
    assert.equal((await readNeonGatewayRuns(projectRoot, { maxRuns: 10 })).length, 1);
  });

  it("turns a redelivered message away after a restart, before it reaches the run store", async () => {
    const first = await createHandler();
    await first.handle(mention("UOWNER"));
    const restarted = await createHandler(first.projectRoot);

    const outcome = await restarted.handle(sameMentionAsMessage);

    assert.deepEqual(outcome, { state: "dropped", reason: "duplicate-event" });
    assert.equal(restarted.posted.length, 0);
  });

  it("stays silent while outbound is not armed, even with the tap's reply switch on", async () => {
    const projectRoot = await createProjectRoot("neonika-slack-tap-");
    const posted: unknown[] = [];
    const handle = createNeonSlackTapEventHandler({
      config,
      identity: { teamId: "T1", botUserId: "UBOT" },
      resolveOutboundStage: async () => undefined,
      transport: {
        postMessage: async (message) => {
          posted.push(message);
          return { messageId: "30.1" };
        }
      },
      dependencies: {
        projectRoot,
        harness: fixtureHarness,
        sessionQueue: createNeonSessionActorQueue(),
        resolveMemory: async () => ({ state: "skipped", hitCount: 0, note: "fixture" })
      }
    });

    const outcome = await handle(mention("UOWNER"));

    assert.equal(outcome.state === "dispatched" && outcome.result.state, "suppressed");
    assert.equal(posted.length, 0);
  });

  it("stays silent with the tap's reply switch off, even when outbound is armed", async () => {
    const projectRoot = await createProjectRoot("neonika-slack-tap-");
    const posted: unknown[] = [];
    const handle = createNeonSlackTapEventHandler({
      config: { ...config, replyEnabled: false },
      identity: { teamId: "T1", botUserId: "UBOT" },
      resolveOutboundStage: async () => "canary",
      transport: {
        postMessage: async (message) => {
          posted.push(message);
          return { messageId: "30.1" };
        }
      },
      dependencies: {
        projectRoot,
        harness: fixtureHarness,
        sessionQueue: createNeonSessionActorQueue(),
        resolveMemory: async () => ({ state: "skipped", hitCount: 0, note: "fixture" })
      }
    });

    const outcome = await handle(mention("UOWNER"));

    assert.equal(outcome.state === "dispatched" && outcome.result.state, "suppressed");
    assert.equal(posted.length, 0);
  });

  it("starts no run for a sender who is not on the list and logs no message text", async () => {
    const { handle, posted, lines } = await createHandler();

    const outcome = await handle(mention("USTRANGER", "<@UBOT> private content"));

    assert.deepEqual(outcome, { state: "dropped", reason: "sender-not-allowed" });
    assert.equal(posted.length, 0);
    assert.equal(lines.length, 1);
    assert.ok(!lines[0]?.includes("private content"));
  });

  it("ignores events that are not messages", async () => {
    const { handle } = await createHandler();

    assert.deepEqual(await handle({ team_id: "T1", event: { type: "reaction_added" } }), { state: "ignored" });
  });

  it("refuses a bot token from a workspace that is not allowed", () => {
    assert.throws(() => assertNeonSlackTapWorkspace(config, { teamId: "T9" }), /not in NEON_SLACK_ALLOWED_TEAMS/);
    assert.doesNotThrow(() => assertNeonSlackTapWorkspace(config, { teamId: "T1" }));
  });
});

describe("Slack outbound gate", () => {
  const armed = {
    NEON_CUTOVER_STAGE: "canary",
    NEON_CUTOVER_CANARY_APPROVED: "ready",
    NEON_CUTOVER_OUTBOUND_ENABLED: "ready",
    NEON_CUTOVER_CANARY_CHANNELS: "C1"
  };

  it("opens only with stage, approval, enabled flag and the channel on the canary list", () => {
    assert.equal(resolveNeonSlackOutboundStage(armed, "C1"), "canary");
    assert.equal(resolveNeonSlackOutboundStage({ ...armed, NEON_CUTOVER_STAGE: "primary" }, "C1"), "primary");
    assert.equal(resolveNeonSlackOutboundStage(armed, "C2"), undefined);
    assert.equal(resolveNeonSlackOutboundStage({ ...armed, NEON_CUTOVER_OUTBOUND_ENABLED: "" }, "C1"), undefined);
    assert.equal(resolveNeonSlackOutboundStage({ ...armed, NEON_CUTOVER_CANARY_APPROVED: "" }, "C1"), undefined);
    assert.equal(resolveNeonSlackOutboundStage({ ...armed, NEON_CUTOVER_STAGE: "shadow" }, "C1"), undefined);
    assert.equal(resolveNeonSlackOutboundStage({}, "C1"), undefined);
  });

  it("follows the persisted arming, so a disarm beats a flag the process started with", async () => {
    const projectRoot = await createProjectRoot("neonika-slack-gate-");
    const startedWith = { ...armed };

    assert.equal(await resolveNeonSlackOutboundStageFromState(projectRoot, startedWith, "C1"), undefined);

    await writeNeonCutoverPromotion(projectRoot, { NEON_CUTOVER_OUTBOUND_ENABLED: "ready" });
    assert.equal(await resolveNeonSlackOutboundStageFromState(projectRoot, startedWith, "C1"), "canary");

    await writeNeonCutoverPromotion(projectRoot, { NEON_CUTOVER_STAGE: "canary" });
    assert.equal(await resolveNeonSlackOutboundStageFromState(projectRoot, startedWith, "C1"), undefined);
  });

  it("stays silent when the arming file is unreadable", async () => {
    const projectRoot = await createProjectRoot("neonika-slack-gate-");
    const path = resolveNeonCutoverPromotionPath(projectRoot);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "{ not json", "utf8");

    assert.equal(await resolveNeonSlackOutboundStageFromState(projectRoot, armed, "C1"), undefined);
  });
});

describe("Slack tap over Socket Mode and the Web API", () => {
  interface ITapRun {
    readonly projectRoot: string;
    readonly lines: string[];
    readonly posts: unknown[];
  }

  async function runTapOnce(options: {
    readonly arm: boolean;
    readonly replySwitch: boolean;
  }): Promise<ITapRun> {
    const projectRoot = await createProjectRoot("neonika-slack-e2e-");
    if (options.arm) {
      await writeNeonCutoverPromotion(projectRoot, {
        NEON_CUTOVER_STAGE: "canary",
        NEON_CUTOVER_CANARY_APPROVED: "ready",
        NEON_CUTOVER_OUTBOUND_ENABLED: "ready",
        NEON_CUTOVER_CANARY_CHANNELS: "C1"
      });
    }
    const env = {
      NEON_SLACK_BOT_TOKEN: botToken,
      NEON_SLACK_APP_TOKEN: appToken,
      NEON_SLACK_ALLOWED_TEAMS: "T1",
      NEON_SLACK_ALLOWED_CHANNELS: "C1",
      NEON_SLACK_ALLOWED_USERS: "UOWNER",
      ...(options.replySwitch ? { NEON_SLACK_TAP_REPLY: "1" } : {})
    };
    const posts: unknown[] = [];
    const fetchFixture: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/auth.test")) {
        return jsonResponse({ ok: true, team_id: "T1", user_id: "UBOT" });
      }
      if (url.endsWith("/apps.connections.open")) {
        return jsonResponse({ ok: true, url: "wss://fixture/socket" });
      }
      posts.push(JSON.parse(String(init?.body)));
      return jsonResponse({ ok: true, ts: `40.${posts.length}` });
    };
    const lines: string[] = [];
    const abort = new AbortController();
    const sockets: IFakeSocket[] = [];

    const running = runNeonSlackTap({
      config: resolveNeonSlackTapConfig(env),
      projectRoot,
      env,
      harness: fixtureHarness,
      resolveMemory: async () => ({ state: "skipped", hitCount: 0, note: "fixture" }),
      webApi: { fetch: fetchFixture },
      createSocket: () => {
        const socket = createFakeSocket();
        sockets.push(socket);
        return socket;
      },
      signal: abort.signal,
      log: (line) => lines.push(line)
    });
    await waitFor(() => sockets.length === 1, "the socket");
    const socket = sockets[0];
    assert.ok(socket);
    socket.receive({ type: "hello" });
    const text = "<@UBOT> what is next?";
    socket.receive({
      type: "events_api",
      envelope_id: "env-mention",
      payload: { team_id: "T1", event: { type: "app_mention", channel: "C1", user: "UOWNER", text, ts: "1700000000.000100" } }
    });
    socket.receive({
      type: "events_api",
      envelope_id: "env-message",
      payload: { team_id: "T1", event: { type: "message", channel: "C1", user: "UOWNER", text, ts: "1700000000.000100" } }
    });
    await waitFor(() => lines.some((line) => line.startsWith("slack-inbound dispatched")), "the dispatch");
    await waitFor(() => lines.some((line) => line.includes("reason=duplicate-event")), "the duplicate");
    abort.abort();
    await running;

    assert.deepEqual(socket.sent, [
      JSON.stringify({ envelope_id: "env-mention" }),
      JSON.stringify({ envelope_id: "env-message" })
    ]);
    return { projectRoot, lines, posts };
  }

  it("records a terminal run and posts nothing while outbound is suppressed", async () => {
    const tap = await runTapOnce({ arm: false, replySwitch: true });

    const runs = await readNeonGatewayRuns(tap.projectRoot);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.request.channel, "slack");
    assert.equal(runs[0]?.status, "completed");
    assert.equal(runs[0]?.delivery.state, "suppressed");
    assert.deepEqual(tap.posts, []);
    assert.ok(tap.lines.some((line) => line.includes("state=suppressed")));
  });

  it("gives the owner exactly one reply per completed run once the canary is armed", async () => {
    const tap = await runTapOnce({ arm: true, replySwitch: true });

    const runs = await readNeonGatewayRuns(tap.projectRoot);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.delivery.state, "delivered");
    assert.equal(runs[0]?.delivery.messageId, "40.1");
    assert.deepEqual(tap.posts, [
      {
        channel: "C1",
        text: "On it.",
        mrkdwn: true,
        unfurl_links: false,
        unfurl_media: false,
        thread_ts: "1700000000.000100"
      }
    ]);
  });

  it("keeps both tokens out of the log lines and the gateway state", async () => {
    const tap = await runTapOnce({ arm: true, replySwitch: true });
    const runsFile = await readFile(resolveGatewayStatePaths(tap.projectRoot).runsPath, "utf8");

    for (const token of [botToken, appToken]) {
      assert.ok(!tap.lines.join("\n").includes(token));
      assert.ok(!runsFile.includes(token));
    }
    assert.match(tap.lines[0] ?? "", /^slack-tap agent=chaty account=default team=T1 harness=dry mode=read-only reply=on/);
  });

  it("refuses to connect when the bot token belongs to another workspace", async () => {
    const projectRoot = await createProjectRoot("neonika-slack-e2e-");
    const env = {
      NEON_SLACK_BOT_TOKEN: botToken,
      NEON_SLACK_APP_TOKEN: appToken,
      NEON_SLACK_ALLOWED_TEAMS: "T1",
      NEON_SLACK_ALLOWED_CHANNELS: "C1",
      NEON_SLACK_ALLOWED_USERS: "UOWNER"
    };
    let socketOpened = false;

    await assert.rejects(
      runNeonSlackTap({
        config: resolveNeonSlackTapConfig(env),
        projectRoot,
        env,
        harness: fixtureHarness,
        resolveMemory: async () => ({ state: "skipped", hitCount: 0, note: "fixture" }),
        webApi: {
          fetch: async (input) => {
            if (String(input).endsWith("/apps.connections.open")) {
              socketOpened = true;
            }
            return jsonResponse({ ok: true, team_id: "T9", user_id: "UBOT" });
          }
        },
        signal: new AbortController().signal,
        log: () => undefined
      }),
      /not in NEON_SLACK_ALLOWED_TEAMS/
    );
    assert.equal(socketOpened, false);
  });
});

describe("slack-tap command", () => {
  async function runSlackTapCommand(env: Readonly<Record<string, string>>): Promise<{
    readonly code: number | undefined;
    readonly stdout: string;
    readonly stderr: string;
  }> {
    const projectRoot = await createProjectRoot("neonika-slack-cli-");
    try {
      const { stdout, stderr } = await promisify(execFile)(
        process.execPath,
        [join(process.cwd(), "dist", "src", "cli.js"), "slack-tap"],
        {
          cwd: projectRoot,
          // A fresh HOME and config root: no operator setup or .env can leak in.
          env: { HOME: projectRoot, NEONIKA_CONFIG_ROOT: join(projectRoot, "config"), PATH: process.env["PATH"] ?? "", ...env },
          timeout: 20_000
        }
      );
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failure = error as { readonly code?: number; readonly stdout?: string; readonly stderr?: string };
      return { code: failure.code, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
    }
  }

  it("fails before any network call when the tokens are missing", async () => {
    const result = await runSlackTapCommand({});

    assert.equal(result.code, 1);
    assert.match(result.stderr, /Missing required env: NEON_SLACK_BOT_TOKEN/);
  });

  it("names the missing allowlist without echoing the tokens it was given", async () => {
    const result = await runSlackTapCommand({ NEON_SLACK_BOT_TOKEN: botToken, NEON_SLACK_APP_TOKEN: appToken });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /Missing required env entries: NEON_SLACK_ALLOWED_TEAMS/);
    for (const token of [botToken, appToken]) {
      assert.ok(!result.stderr.includes(token));
      assert.ok(!result.stdout.includes(token));
    }
  });
});
