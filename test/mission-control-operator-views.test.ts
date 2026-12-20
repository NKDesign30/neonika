// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { IncomingMessage, ServerResponse, request as httpRequest, type Server } from "node:http";
import { Socket } from "node:net";
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import {
  createNeonApprovalInboxSnapshot,
  createNeonDoctorSnapshot,
  describeNeonGatewayAllowedHostProblem,
  createNeonLogCatalogSnapshot,
  createNeonNodeDeviceOverviewSnapshot,
  enqueueNeonDeliveryDryRunCandidate,
  isNeonLogServiceId,
  listenNeonGatewayHttpServer,
  NEON_GATEWAY_WS_PATH,
  NEON_LOG_TAIL_MAX_LINES,
  parseNeonLogTailLines,
  projectNeonLogServiceStates,
  readFileTailLines,
  readNeonLogTail,
  renderNeonNodeRunnerServicePlist,
  resolveNeonLogLocations,
  resolveNeonNodeRunnerServicePaths,
  recordNeonDeliveryApproval,
  resolveNeonDiscordPlanApprovalSessionPath,
  resolveNeonGatewayHostPolicy,
  resolveNeonMissionControlViewFromPathname,
  resolveNeonDeliveryQueuePaths,
  resolveNeonNodeDeviceSessionPaths,
  resolveNeonNodeTransportPaths,
  type INeonDiscordPlanApprovalSession,
  type INeonApprovalInboxSnapshot,
  type INeonGatewayShadowRun,
  type INeonLogCatalogSnapshot,
  type INeonLogTailSnapshot,
  type INeonNodeDeviceOverviewSnapshot,
  type INeonNodeDeviceSessionRecord,
  type INeonLogTailRuntime,
  type TNeonLogServiceRole,
  type TNeonLogServiceState
} from "../src/index.js";
import { createNeonUsageSnapshot } from "../src/gateway/usageSnapshot.js";

// Secret-shaped fixtures are assembled at runtime, never stored as literals.
const fakeSecret = ["sk", "live", "abcdefghijklmnop1234"].join("_");
const fakeJid = ["1555", "1234567", "@s.whatsapp.net"].join("");
const fakeMail = "owner@example.org";
const fakeChannelId = "900000000000000001";
const fakeOwnerId = "900000000000000002";

describe("bounded file tail", () => {
  it("refuses a symlink or a FIFO in place of the file without blocking", async () => {
    const root = await createTempRoot();
    try {
      const target = join(root, "target.log");
      await writeFile(target, "secret line\n", "utf8");
      await symlink(target, join(root, "link.log"));
      assert.deepEqual(await readFileTailLines(join(root, "link.log"), { maxLines: 10, maxBytes: 1024 }), {
        state: "unreadable",
        code: "ENOTFILE"
      });

      if (process.platform !== "win32") {
        execFileSync("mkfifo", [join(root, "pipe.log")]);
        assert.deepEqual(await readFileTailLines(join(root, "pipe.log"), { maxLines: 10, maxBytes: 1024 }), {
          state: "unreadable",
          code: "ENOTFILE"
        });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns the newest lines and drops the fragment a mid-file window starts in", async () => {
    const root = await createTempRoot();
    try {
      const path = join(root, "app.log");
      await writeFile(path, ["first-line-long-enough", "second", "third", "fourth", ""].join("\n"), "utf8");

      const whole = await readFileTailLines(path, { maxLines: 2, maxBytes: 1024 });
      assert.equal(whole.state, "read");
      assert.deepEqual(whole.state === "read" ? [whole.lines, whole.truncated] : [], [["third", "fourth"], true]);
      assert.ok(whole.state === "read" && Number.isFinite(Date.parse(whole.modifiedAt)));

      // 20 bytes from the end start inside "second": that fragment is dropped.
      const windowed = await readFileTailLines(path, { maxLines: 10, maxBytes: 20 });
      assert.equal(windowed.state, "read");
      assert.deepEqual(windowed.state === "read" ? windowed.lines : [], ["third", "fourth"]);
      assert.equal(windowed.state === "read" && windowed.truncated, true);

      assert.deepEqual(await readFileTailLines(join(root, "missing.log"), { maxLines: 5, maxBytes: 10 }), {
        state: "missing"
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("log tail", () => {
  it("parses the lines parameter strictly and clamps it to the maximum", () => {
    assert.equal(parseNeonLogTailLines(null), 200);
    assert.equal(parseNeonLogTailLines("50"), 50);
    assert.equal(parseNeonLogTailLines("100000"), NEON_LOG_TAIL_MAX_LINES);
    for (const invalid of ["0", "-5", "abc", "1e3", "", "12.5"]) {
      assert.equal(parseNeonLogTailLines(invalid), undefined, invalid);
    }
  });

  it("only knows the runtime and node-runner sources, never paths or unit names", () => {
    for (const id of ["runtime", "runtime-stderr", "node-runner", "node-runner-stderr"]) {
      assert.equal(isNeonLogServiceId(id), true, id);
    }
    for (const value of ["whatsapp-shadow", "../../etc/passwd", "neonika.service", "state/runtime-service/runtime.log", ""]) {
      assert.equal(isNeonLogServiceId(value), false, value);
    }
  });

  it("redacts secrets, JIDs, e-mail addresses and paths in file lines and bounds the count", async () => {
    const root = await createTempRoot();
    try {
      await writeLog(
        root,
        "state/runtime-service/runtime.log",
        [
          "boot ok",
          `2026-11-08T12:00:00.000Z \u001b[31mdiscord-shadow-tap error\u001b[0m token ${fakeSecret}`,
          `chat ${fakeJid} from ${fakeMail} at /Users/ada-lovelace/private/file.txt`,
          "warning: slow tick",
          ""
        ].join("\n")
      );

      const tail = await readNeonLogTail(root, { service: "runtime", lines: 3 }, fakeRuntime());
      const serialized = JSON.stringify(tail);

      assert.equal(tail.state, "ready");
      assert.equal(tail.lines.length, 3);
      assert.deepEqual(tail.lines[0], {
        text: "discord-shadow-tap error token [REDACTED_SECRET]",
        at: "2026-11-08T12:00:00.000Z",
        level: "error"
      });
      assert.equal(tail.lines[2]?.level, "warn");
      assert.doesNotMatch(serialized, /sk_live|15551234567|owner@example|\/Users\/ada-lovelace|\u001b/u);
      assert.match(serialized, /\[REDACTED_JID\]/u);
      assert.match(serialized, /\[REDACTED_EMAIL\]/u);
      assert.doesNotMatch(serialized, new RegExp(escapeRegExp(root), "u"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps stack frames readable without home paths or the config root", async () => {
    const root = await createTempRoot();
    try {
      await writeLog(
        root,
        "state/runtime-service/runtime.error.log",
        [
          "    at emitErrorAndClose (/Users/ada-lovelace/neonika/node_modules/ws/lib/websocket.js:1060:13)",
          "    at readToken (file:///Users/ada-lovelace/neonika/dist/src/cli.js:4287:15)",
          "file:///home/operator/neonika/dist/src/cli.js:4287",
          `    at main (${join(root, "dist", "src", "cli.js")}:12:3)`,
          ""
        ].join("\n")
      );

      const tail = await readNeonLogTail(root, { service: "runtime-stderr", lines: 10 }, fakeRuntime());

      assert.deepEqual(
        tail.lines.map((line) => line.text),
        [
          "at emitErrorAndClose ([REDACTED_PATH])",
          "at readToken (file://[REDACTED_PATH])",
          "file://[REDACTED_PATH]",
          "at main (<project>/dist/src/cli.js:12:3)"
        ]
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("offers only sources whose file exists, without paths or labels", async () => {
    const root = await createTempRoot();
    try {
      await writeLog(root, "state/runtime-service/runtime.log", "ready\n");

      const catalog = await createNeonLogCatalogSnapshot(root, fakeRuntime());
      const available = catalog.services.filter((service) => service.available).map((service) => service.id);

      assert.deepEqual(available, ["runtime"]);
      assert.equal(catalog.services.find((service) => service.id === "node-runner")?.available, false);
      assert.doesNotMatch(JSON.stringify(catalog), /\.log|state\/|\.service|com\.neon/u);

      const missing = await readNeonLogTail(root, { service: "node-runner-stderr", lines: 10 }, fakeRuntime());
      assert.deepEqual({ state: missing.state, reason: missing.reason, lines: missing.lines }, { state: "unavailable", reason: "source-missing", lines: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("calls a source live only when its service runs here and it was written within 24 hours", async () => {
    const root = await createTempRoot();
    try {
      const now = new Date();
      const days = (count: number): Date => new Date(now.getTime() - count * 86_400_000);
      const files: readonly (readonly [string, Date])[] = [
        ["state/runtime-service/runtime.log", now],
        ["state/runtime-service/runtime.error.log", days(95)],
        ["state/nodes/node-runner-service.log", days(0.5)],
        ["state/nodes/node-runner-service.error.log", days(3)]
      ];
      for (const [file, mtime] of files) {
        await writeLog(root, file, "line\n");
        await utimes(join(root, file), mtime, mtime);
      }
      const runtime = { ...fakeRuntime({ runtime: "running", "node-runner": "idle" }), now: () => now };

      const catalog = await createNeonLogCatalogSnapshot(root, runtime);
      assert.deepEqual(
        catalog.services.filter((service) => service.live).map((service) => service.id),
        ["runtime", "node-runner"]
      );
      assert.equal(catalog.services.find((service) => service.id === "runtime-stderr")?.lastWrittenAt, days(95).toISOString());

      const stopped = await createNeonLogCatalogSnapshot(root, { ...fakeRuntime({ runtime: "not-loaded" }), now: () => now });
      assert.deepEqual(stopped.services.filter((service) => service.live).map((service) => service.id), []);

      const tail = await readNeonLogTail(root, { service: "runtime-stderr", lines: 10 }, runtime);
      assert.deepEqual({ stale: tail.stale, lastWrittenAt: tail.lastWrittenAt }, { stale: true, lastWrittenAt: days(95).toISOString() });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("finds runtime logs under the config root and node runner logs where this install's LaunchAgent writes them", async () => {
    const base = await createTempRoot();
    try {
      const configRoot = join(base, "config");
      const checkout = join(base, "checkout");
      const runnerRoot = join(base, "runner");
      const homeDir = join(base, "home");
      await writeLog(configRoot, "state/runtime-service/runtime.log", "runtime ready\n");
      await writeLog(runnerRoot, "state/nodes/node-runner-service.log", "runner ready\n");
      await writeLog(checkout, "state/nodes/node-runner-service.log", "stale copy\n");
      const runnerPaths = resolveNeonNodeRunnerServicePaths(runnerRoot, { homeDir });
      await mkdir(dirname(runnerPaths.launchAgentPath), { recursive: true });
      await writeFile(runnerPaths.launchAgentPath, renderNeonNodeRunnerServicePlist({ projectRoot: runnerRoot, paths: runnerPaths }), "utf8");

      // mission-control-serve from a checkout and runtime-service-run (cwd = config root) read the same files.
      for (const projectRoot of [checkout, configRoot]) {
        const locations = await resolveNeonLogLocations(projectRoot, {
          env: { NEONIKA_CONFIG_ROOT: configRoot },
          homeDir,
          cliPath: runnerPaths.cliPath
        });
        const catalog = await createNeonLogCatalogSnapshot(locations, fakeRuntime());
        assert.deepEqual(
          catalog.services.filter((service) => service.available).map((service) => service.id),
          ["runtime", "node-runner"],
          projectRoot
        );
        const runner = await readNeonLogTail(locations, { service: "node-runner", lines: 5 }, fakeRuntime());
        assert.deepEqual(runner.lines.map((line) => line.text), ["runner ready"], projectRoot);
        const runtimeTail = await readNeonLogTail(locations, { service: "runtime", lines: 5 }, fakeRuntime());
        assert.deepEqual(runtimeTail.lines.map((line) => line.text), ["runtime ready"], projectRoot);
      }

      // Another install's runner under the same label is not this one's.
      const foreign = await resolveNeonLogLocations(checkout, {
        env: { NEONIKA_CONFIG_ROOT: configRoot },
        homeDir,
        cliPath: join(base, "other", "dist", "src", "cli.js")
      });
      const foreignTail = await readNeonLogTail(foreign, { service: "node-runner", lines: 5 }, fakeRuntime());
      assert.deepEqual(foreignTail.lines.map((line) => line.text), ["stale copy"]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("reads service states from the audit and says unknown where the audit cannot tell", () => {
    const labels = { runtime: "com.neonika.runtime", "node-runner": "com.neonika.fixture-runner" } as const;
    const audit = {
      manager: "launchd",
      services: [{ name: "com.neonika.runtime", running: true, loaded: true }],
      notInstalled: ["com.neonika.fixture-runner"],
      errors: [],
      partial: false
    } as const;

    const states = projectNeonLogServiceStates(audit, labels);
    assert.deepEqual([states.manager, states.stateOf("runtime"), states.stateOf("node-runner")], ["launchd", "running", "not-loaded"]);

    const idle = projectNeonLogServiceStates({ ...audit, services: [{ name: "com.neonika.runtime", running: false, loaded: true }] }, labels);
    assert.equal(idle.stateOf("runtime"), "idle");

    const partial = projectNeonLogServiceStates({ ...audit, services: [], notInstalled: [], partial: true }, labels);
    assert.equal(partial.stateOf("runtime"), "unknown");

    const notAudited = projectNeonLogServiceStates(audit, { runtime: "com.neonika.runtime" });
    assert.equal(notAudited.stateOf("node-runner"), "unknown");
  });
});

describe("approval inbox", () => {
  it("normalizes delivery and plan decisions into open, expired and done items", async () => {
    const root = await createTempRoot();
    try {
      const openCandidate = await enqueueNeonDeliveryDryRunCandidate(root, createRun("run-open", "completed", `Antwort ${fakeSecret}`), {
        now: () => new Date("2026-11-08T10:00:00.000Z")
      });
      const decided = await enqueueNeonDeliveryDryRunCandidate(root, createRun("run-decided", "completed", "Erledigt"), {
        now: () => new Date("2026-11-08T09:00:00.000Z")
      });
      await enqueueNeonDeliveryDryRunCandidate(root, createRun("run-failed", "failed", "kaputt"), {
        now: () => new Date("2026-11-08T08:00:00.000Z")
      });
      await recordNeonDeliveryApproval(root, { candidateId: decided.id, decision: "reject", operatorId: "operator" }, {
        now: () => new Date("2026-11-08T09:05:00.000Z")
      });

      await writeJson(
        resolveNeonDiscordPlanApprovalSessionPath(root, "planOpenAAAAAAAAAAAA"),
        planSession("planOpenAAAAAAAAAAAA", "pending", "2026-11-08T11:00:00.000Z", "2026-11-08T11:30:00.000Z")
      );
      await writeJson(
        resolveNeonDiscordPlanApprovalSessionPath(root, "planExpiredBBBBBBBBB"),
        planSession("planExpiredBBBBBBBBB", "pending", "2026-11-07T11:00:00.000Z", "2026-11-07T11:30:00.000Z")
      );
      await writeJson(
        resolveNeonDiscordPlanApprovalSessionPath(root, "planApprovedCCCCCCCC"),
        planSession("planApprovedCCCCCCCC", "approved", "2026-11-06T11:00:00.000Z", "2026-11-06T11:30:00.000Z")
      );
      await writeFile(join(dirname(resolveNeonDiscordPlanApprovalSessionPath(root, "planOpenAAAAAAAAAAAA")), "bad.json"), "{", "utf8");

      const inbox = await createNeonApprovalInboxSnapshot(root, { now: () => new Date("2026-11-08T11:10:00.000Z") });
      const byId = new Map(inbox.items.map((item) => [item.id, item]));
      const serialized = JSON.stringify(inbox);

      assert.deepEqual(inbox.totals, { items: 5, open: 2, expired: 1, done: 2 });
      assert.equal(byId.get(`delivery:${openCandidate.id}`)?.state, "open");
      assert.deepEqual(
        { state: byId.get(`delivery:${decided.id}`)?.state, status: byId.get(`delivery:${decided.id}`)?.status },
        { state: "done", status: "reject" }
      );
      assert.equal(byId.get("plan:planOpenAAAAAAAAAAAA")?.state, "open");
      assert.equal(byId.get("plan:planExpiredBBBBBBBBB")?.state, "expired");
      assert.equal(byId.get("plan:planApprovedCCCCCCCC")?.state, "done");
      assert.equal(byId.get("plan:planOpenAAAAAAAAAAAA")?.preview, "Plan: erst lesen, dann bauen [REDACTED_SECRET] an [REDACTED_EMAIL]");
      assert.equal(inbox.items[0]?.id, "plan:planOpenAAAAAAAAAAAA");
      assert.deepEqual(
        inbox.sources.map((source) => [source.source, source.state]),
        [
          ["delivery", "ready"],
          ["runner-service", "ready"],
          ["node-action", "ready"],
          ["plan", "ready"]
        ]
      );
      assert.doesNotMatch(serialized, new RegExp(`sk_live|owner@example|${fakeChannelId}|${fakeOwnerId}`, "u"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("redacts ids and unparseable timestamps that other processes wrote into a store", async () => {
    const root = await createTempRoot();
    try {
      await enqueueNeonDeliveryDryRunCandidate(root, createRun("run-forged", "completed", "ok"), {
        now: () => new Date("2026-11-08T10:00:00.000Z")
      });
      const queuePath = resolveNeonDeliveryQueuePaths(root).queuePath;
      const forged = (await readFile(queuePath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.stringify({ ...JSON.parse(line), id: `candidate ${fakeMail}`, createdAt: `soon ${fakeSecret}` }))
        .join("\n");
      await writeFile(queuePath, `${forged}\n`, "utf8");

      const inbox = await createNeonApprovalInboxSnapshot(root);
      const serialized = JSON.stringify(inbox);

      assert.equal(inbox.items.length, 1);
      assert.equal(inbox.items[0]?.id, "delivery:candidate [REDACTED_EMAIL]");
      assert.doesNotMatch(serialized, new RegExp(`sk_live|owner@example`, "u"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads the newest session files first when the cap cuts", async () => {
    const root = await createTempRoot();
    try {
      const sessions = [
        ["planAOldAAAAAAAAAAAA", "2026-11-01T10:00:00.000Z"],
        ["planBOldBBBBBBBBBBBB", "2026-11-02T10:00:00.000Z"],
        ["planZNewZZZZZZZZZZZZ", "2026-11-08T11:00:00.000Z"]
      ] as const;
      for (const [id, createdAt] of sessions) {
        const path = resolveNeonDiscordPlanApprovalSessionPath(root, id);
        await writeJson(path, planSession(id, "pending", createdAt, "2026-11-09T11:30:00.000Z"));
        await utimes(path, new Date(createdAt), new Date(createdAt));
      }

      const inbox = await createNeonApprovalInboxSnapshot(root, {
        now: () => new Date("2026-11-08T11:10:00.000Z"),
        maxSessionFiles: 1
      });

      assert.deepEqual(inbox.items.map((item) => item.id), ["plan:planZNewZZZZZZZZZZZZ"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("device overview", () => {
  it("groups sessions per device and reads last contact from a bounded poll tail", async () => {
    const root = await createTempRoot();
    try {
      const base = Date.now();
      const iso = (offsetMs: number): string => new Date(base + offsetMs).toISOString();
      const sessionPath = resolveNeonNodeDeviceSessionPaths(root).sessionPath;
      await mkdir(dirname(sessionPath), { recursive: true });
      await writeFile(
        sessionPath,
        [
          deviceSession("device-session-old", "studio-mac", "Studio Mac", iso(-40 * 86_400_000), iso(-10 * 86_400_000)),
          deviceSession("device-session-new", "studio-mac", `Studio Mac of ${fakeMail}`, iso(-86_400_000), iso(20 * 86_400_000)),
          deviceSession("device-session-box", "build-box", "Build Box", iso(-2 * 86_400_000), iso(-3_600_000))
        ]
          .map((record) => JSON.stringify(record))
          .join("\n") + "\n",
        "utf8"
      );
      const pollPath = resolveNeonNodeTransportPaths(root).pollPath;
      // Old padding the window must not need: only the newest bytes are read.
      await writeFile(pollPath, `${"x".repeat(8_000)}\n`, "utf8");
      await appendFile(
        pollPath,
        [
          { sessionId: "device-session-new", deviceId: "studio-mac", heartbeatAt: iso(-120_000) },
          { sessionId: "device-session-new", deviceId: "studio-mac", heartbeatAt: iso(-60_000) },
          { sessionId: "device-session-box", deviceId: "build-box", heartbeatAt: iso(-7_200_000) }
        ]
          .map((poll) => JSON.stringify(poll))
          .join("\n") + "\n",
        "utf8"
      );

      const overview = await createNeonNodeDeviceOverviewSnapshot(root, { contactWindowBytes: 1024 });
      const serialized = JSON.stringify(overview);

      assert.equal(overview.state, "active");
      assert.deepEqual(overview.totals, { devices: 2, activeDevices: 1, sessions: 3, activeSessions: 1, expiredSessions: 2 });
      assert.equal(overview.devices[0]?.deviceId, "studio-mac");
      assert.equal(overview.devices[0]?.displayName, "Studio Mac of [REDACTED_EMAIL]");
      assert.deepEqual(
        overview.devices[0]?.sessions.map((session) => [session.sessionId, session.state]),
        [
          ["device-session-new", "active"],
          ["device-session-old", "expired"]
        ]
      );
      assert.deepEqual(overview.devices[0]?.sessions[0]?.blockedScopes, [{ scope: "browser.control", reason: "approval-required" }]);
      assert.equal(overview.devices[0]?.lastContactAt, iso(-60_000));
      assert.equal(overview.devices[1]?.state, "expired");
      assert.deepEqual(
        { state: overview.contactWindow.state, polls: overview.contactWindow.polls, truncated: overview.contactWindow.truncated },
        { state: "read", polls: 3, truncated: true }
      );
      assert.doesNotMatch(serialized, new RegExp(`Fingerprint|tokenIssueId|acceptedBy|fingerprint-|${fakeOwnerId}`, "u"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("device overview redaction", () => {
  it("redacts session ids and timestamps that a device session record carries as free text", async () => {
    const root = await createTempRoot();
    try {
      const now = Date.now();
      const sessionPath = resolveNeonNodeDeviceSessionPaths(root).sessionPath;
      await mkdir(dirname(sessionPath), { recursive: true });
      const record = deviceSession(`session ${fakeMail}`, "studio-mac", "Studio Mac", new Date(now - 60_000).toISOString(), `later ${fakeSecret}`);
      await writeFile(sessionPath, `${JSON.stringify(record)}\n`, "utf8");

      const overview = await createNeonNodeDeviceOverviewSnapshot(root);
      const serialized = JSON.stringify(overview);

      assert.equal(overview.devices[0]?.sessions[0]?.sessionId, "session [REDACTED_EMAIL]");
      assert.doesNotMatch(serialized, new RegExp(`sk_live|owner@example`, "u"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("usage labels", () => {
  it("passes agent labels through the operator redaction", () => {
    const run = createRun("run-usage", "completed", "ok");
    const usage = createNeonUsageSnapshot([{ ...run, request: { ...run.request, agentId: `helper ${fakeMail}` } }]);
    assert.deepEqual(usage.byAgent.map((row) => row.agentId), ["helper [REDACTED_EMAIL]"]);
  });
});

describe("gateway host allowlist", () => {
  it("lets loopback names through on any port and one configured host", () => {
    const loopbackOnly = resolveNeonGatewayHostPolicy({});
    for (const host of ["127.0.0.1", "127.0.0.1:8788", "localhost:8797", "LOCALHOST", "[::1]:8788"]) {
      assert.equal(loopbackOnly.allows(host), true, host);
    }
    for (const host of [
      undefined,
      "",
      "evil.example",
      "evil.example:8788",
      "127.0.0.1.evil.example",
      "localhost.evil.example",
      "a@127.0.0.1",
      "127.0.0.1:port",
      "[::1"
    ]) {
      assert.equal(loopbackOnly.allows(host), false, String(host));
    }

    const withHost = resolveNeonGatewayHostPolicy({ NEON_GATEWAY_ALLOWED_HOST: "mc.example.org" });
    assert.equal(withHost.allows("MC.example.org:8443"), true);
    assert.equal(withHost.allows("other.example.org"), false);

    const withPort = resolveNeonGatewayHostPolicy({ NEON_GATEWAY_ALLOWED_HOST: "mc.example.org:8443" });
    assert.equal(withPort.allows("mc.example.org:8443"), true);
    assert.equal(withPort.allows("mc.example.org"), false);
  });

  it("names a set NEON_GATEWAY_ALLOWED_HOST that is no host, in the description and in Doctor", async () => {
    for (const value of ["https://mc.example.org", "fe80::1", "a.example.org,b.example.org", "mc.example.org/path"]) {
      assert.match(describeNeonGatewayAllowedHostProblem({ NEON_GATEWAY_ALLOWED_HOST: value }) ?? "", /NEON_GATEWAY_ALLOWED_HOST/u, value);
      assert.doesNotMatch(describeNeonGatewayAllowedHostProblem({ NEON_GATEWAY_ALLOWED_HOST: value }) ?? "", /example|fe80/u, value);
    }
    for (const env of [{}, { NEON_GATEWAY_ALLOWED_HOST: "" }, { NEON_GATEWAY_ALLOWED_HOST: "mc.example.org:8443" }, { NEON_GATEWAY_ALLOWED_HOST: "[fe80::1]" }]) {
      assert.equal(describeNeonGatewayAllowedHostProblem(env), undefined, JSON.stringify(env));
    }

    const root = await createTempRoot();
    try {
      const gateway = (env: Readonly<Record<string, string>>) =>
        createNeonDoctorSnapshot(root, { env }).then((snapshot) => snapshot.checks.find((check) => check.id === "gateway"));
      const malformed = await gateway({ NEON_GATEWAY_ALLOWED_HOST: "https://mc.example.org" });
      assert.equal(malformed?.state, "warn");
      assert.ok(malformed?.details.some((line) => line.includes("NEON_GATEWAY_ALLOWED_HOST")));
      assert.equal((await gateway({ NEON_GATEWAY_ALLOWED_HOST: "mc.example.org" }))?.state, "pass");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("answers 421 to a foreign Host on HTTP and drops the WebSocket upgrade", async () => {
    const root = await createTempRoot();
    try {
      const handle = await listenNeonGatewayHttpServer({ projectRoot: root }, { host: "127.0.0.1", port: 0 });
      const port = Number(new URL(handle.url).port);
      try {
        const rebound = await rawRequest(port, "/api/neon-gateway/status", { host: "evil.example" });
        assert.deepEqual(rebound, { status: 421, body: "{\"error\":\"host-not-allowed\"}\n" });
        const tunnel = await rawRequest(port, "/api/neon-gateway/status", { host: "127.0.0.1:8797" });
        assert.equal(tunnel.status, 200);

        const upgradeHeaders = {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": Buffer.alloc(16, 7).toString("base64")
        };
        assert.equal(await rawUpgrade(port, { ...upgradeHeaders, host: "evil.example" }), "dropped");
        assert.equal(await rawUpgrade(port, { ...upgradeHeaders, host: `127.0.0.1:${port}` }), "upgraded");
      } finally {
        await handle.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("operator endpoints over HTTP", () => {
  it("serves the three read-only endpoints and rejects unknown log sources, lines and writes", async () => {
    const root = await createTempRoot();
    const previousConfigRoot = process.env["NEONIKA_CONFIG_ROOT"];
    // The runtime log lives under the config root, not under the gateway's project root.
    const configRoot = join(root, "config");
    process.env["NEONIKA_CONFIG_ROOT"] = configRoot;
    try {
      await writeLog(configRoot, "state/runtime-service/runtime.log", `ready ${fakeSecret}\n`);
      const handle = await listenNeonGatewayHttpServer({ projectRoot: root }, { host: "127.0.0.1", port: 0 });

      try {
        const catalogResponse = await fetch(`${handle.url}/api/neon-logs`);
        const catalog = (await catalogResponse.json()) as INeonLogCatalogSnapshot;
        assert.equal(catalogResponse.status, 200);
        assert.deepEqual(catalog.services.map((service) => [service.id, service.available]), [
          ["runtime", true],
          ["runtime-stderr", false],
          ["node-runner", false],
          ["node-runner-stderr", false]
        ]);

        const unknown = await fetch(`${handle.url}/api/neon-logs?service=${encodeURIComponent("../../etc/passwd")}`);
        assert.equal(unknown.status, 400);
        assert.deepEqual(await unknown.json(), { error: "unknown-log-service" });

        const badLines = await fetch(`${handle.url}/api/neon-logs?service=runtime&lines=abc`);
        assert.equal(badLines.status, 400);
        assert.deepEqual(await badLines.json(), { error: "invalid-log-lines" });

        const missing = (await (await fetch(`${handle.url}/api/neon-logs?service=runtime-stderr&lines=99999`)).json()) as INeonLogTailSnapshot;
        assert.equal(missing.requestedLines, NEON_LOG_TAIL_MAX_LINES);
        assert.equal(missing.reason, "source-missing");

        const tail = (await (await fetch(`${handle.url}/api/neon-logs?service=runtime`)).json()) as INeonLogTailSnapshot;
        assert.deepEqual(tail.lines.map((line) => line.text), ["ready [REDACTED_SECRET]"]);
        assert.doesNotMatch(JSON.stringify([catalog, missing, tail]), new RegExp(escapeRegExp(root), "u"));

        const approvals = (await (await fetch(`${handle.url}/api/neon-approvals`)).json()) as INeonApprovalInboxSnapshot;
        assert.equal(approvals.state, "empty");
        assert.equal(approvals.sources.length, 4);

        const devices = (await (await fetch(`${handle.url}/api/neon-nodes/devices`)).json()) as INeonNodeDeviceOverviewSnapshot;
        assert.equal(devices.state, "empty");
        assert.equal(devices.contactWindow.state, "missing");

        const write = await fetch(`${handle.url}/api/neon-logs`, { method: "POST", body: "{}" });
        assert.equal(write.status, 405);
      } finally {
        await handle.close();
      }
    } finally {
      if (previousConfigRoot === undefined) {
        delete process.env["NEONIKA_CONFIG_ROOT"];
      } else {
        process.env["NEONIKA_CONFIG_ROOT"] = previousConfigRoot;
      }
      await rm(root, { recursive: true, force: true });
    }
  });

  it("routes the operator view paths to the built control UI and to server views without a build", async () => {
    assert.equal(resolveNeonMissionControlViewFromPathname("/mission-control/approvals"), "activity");
    assert.equal(resolveNeonMissionControlViewFromPathname("/mission-control/devices/"), "nodes");

    const root = await createTempRoot();
    try {
      const uiDir = join(root, "control-ui");
      await mkdir(uiDir, { recursive: true });
      await writeFile(join(uiDir, "index.html"), "<!doctype html><neon-control-app></neon-control-app>", "utf8");
      const handle = await listenNeonGatewayHttpServer({ projectRoot: root, controlUiDir: uiDir }, { host: "127.0.0.1", port: 0 });

      try {
        for (const view of ["approvals", "devices"]) {
          const response = await fetch(`${handle.url}/mission-control/${view}`);
          assert.equal(response.status, 200, view);
          assert.match(await response.text(), /<neon-control-app>/u);
        }
      } finally {
        await handle.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("answers only direct loopback peers on every operator endpoint", async () => {
    const root = await createTempRoot();
    try {
      const handle = await listenNeonGatewayHttpServer({ projectRoot: root }, { host: "127.0.0.1", port: 0 });
      const paths = ["/api/neon-logs", "/api/neon-approvals", "/api/neon-nodes/devices"];

      try {
        for (const path of paths) {
          for (const header of ["x-forwarded-for", "x-real-ip", "x-forwarded-host", "forwarded", "via", "cf-connecting-ip"]) {
            const proxied = await fetch(`${handle.url}${path}`, { headers: { [header]: "203.0.113.5" } });
            assert.equal(proxied.status, 403, `${path} ${header}`);
            assert.deepEqual(await proxied.json(), { error: "loopback-only" });
          }

          const remote = await dispatchFromRemotePeer(handle.server, path, "203.0.113.7");
          assert.deepEqual(remote, { status: 403, body: { error: "loopback-only" } }, path);
        }

        const mapped = await dispatchFromRemotePeer(handle.server, "/api/neon-approvals", "::ffff:127.0.0.1");
        assert.equal(mapped.status, 200);
      } finally {
        await handle.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("loopback lock beyond the operator views", () => {
  it("refuses the device-session and delivery-queue routes to a non-loopback peer that forges a loopback Host", async () => {
    const root = await createTempRoot();
    try {
      const handle = await listenNeonGatewayHttpServer({ projectRoot: root }, { host: "127.0.0.1", port: 0 });
      try {
        for (const path of ["/api/neon-nodes/device-sessions", "/api/neon-delivery/queue"]) {
          assert.deepEqual(await dispatchFromRemotePeer(handle.server, path, "203.0.113.7"), { status: 403, body: { error: "loopback-only" } }, path);
          const proxied = await fetch(`${handle.url}${path}`, { headers: { "x-forwarded-for": "203.0.113.5" } });
          assert.equal(proxied.status, 403, path);
          assert.equal((await fetch(`${handle.url}${path}`)).status, 200, path);
        }

        // Protocol discovery carries no operator data and answers a LAN peer.
        const protocol = await dispatchFromRemotePeer(handle.server, "/api/neon-gateway/protocol", "203.0.113.7");
        assert.equal(protocol.status, 200);
      } finally {
        await handle.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// Drives the server's request handler with a socket whose peer address the
// test chooses, since a real non-loopback connection is not available here.
async function dispatchFromRemotePeer(
  server: Server,
  path: string,
  remoteAddress: string
): Promise<{ readonly status: number; readonly body: unknown }> {
  const socket = new Socket();
  Object.defineProperty(socket, "remoteAddress", { value: remoteAddress });
  const request = new IncomingMessage(socket);
  request.method = "GET";
  request.url = path;
  request.headers = { host: "127.0.0.1" };
  const response = new ServerResponse(request);

  const finished = new Promise<{ readonly status: number; readonly body: unknown }>((resolvePromise) => {
    response.end = ((chunk?: unknown) => {
      resolvePromise({ status: response.statusCode, body: JSON.parse(String(chunk ?? "null")) });
      return response;
    }) as typeof response.end;
  });

  server.emit("request", request, response);
  try {
    return await finished;
  } finally {
    socket.destroy();
  }
}

// node:http instead of fetch: fetch does not let a caller set the Host header.
async function rawRequest(
  port: number,
  path: string,
  headers: Readonly<Record<string, string>>
): Promise<{ readonly status: number; readonly body: string }> {
  return await new Promise((resolvePromise, reject) => {
    const outgoing = httpRequest({ host: "127.0.0.1", port, path, headers }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        body += chunk;
      });
      response.on("end", () => resolvePromise({ status: response.statusCode ?? 0, body }));
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

async function rawUpgrade(port: number, headers: Readonly<Record<string, string>>): Promise<"upgraded" | "dropped" | "answered"> {
  return await new Promise((resolvePromise) => {
    const outgoing = httpRequest({ host: "127.0.0.1", port, path: NEON_GATEWAY_WS_PATH, headers });
    outgoing.on("upgrade", (_response, socket) => {
      socket.destroy();
      resolvePromise("upgraded");
    });
    outgoing.on("response", (response) => {
      response.resume();
      resolvePromise("answered");
    });
    outgoing.on("error", () => resolvePromise("dropped"));
    outgoing.end();
  });
}

async function createTempRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "neonika-operator-views-"));
}

// Without a state table every service counts as running on this host; with one,
// unlisted services are not loaded.
function fakeRuntime(states?: Readonly<Partial<Record<TNeonLogServiceRole, TNeonLogServiceState>>>): INeonLogTailRuntime {
  return {
    now: () => new Date("2026-11-08T12:00:00.000Z"),
    readServiceStates: async () => ({
      manager: "launchd",
      stateOf: (role: TNeonLogServiceRole): TNeonLogServiceState => (states ? (states[role] ?? "not-loaded") : "running")
    })
  };
}

async function writeLog(root: string, file: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), content, "utf8");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value)}\n`, "utf8");
}

function planSession(
  approvalId: string,
  status: INeonDiscordPlanApprovalSession["status"],
  createdAt: string,
  expiresAt: string
): INeonDiscordPlanApprovalSession {
  return {
    version: 1,
    approvalId,
    runId: `run-${approvalId}`,
    ownerUserId: fakeOwnerId,
    sessionKey: "neon:discord:test",
    target: { channel: "discord", accountId: "default", channelId: fakeChannelId },
    planText: `Plan: erst lesen,\n  dann bauen ${fakeSecret} an ${fakeMail}`,
    status,
    expiresAt,
    createdAt,
    updatedAt: status === "pending" ? createdAt : expiresAt
  };
}

function createRun(runId: string, status: INeonGatewayShadowRun["status"], finalText: string): INeonGatewayShadowRun {
  return {
    runId,
    mode: "shadow",
    status,
    request: {
      channel: "discord",
      accountId: "default",
      channelId: fakeChannelId,
      userId: "operator",
      agentId: "main",
      workspaceRoot: "/tmp/neonika",
      mode: "read-only",
      contentPreview: "operator view test",
      receivedAt: "2026-11-08T08:00:00.000Z"
    },
    harnessId: "codex-app-server",
    harnessSessionKey: "neon:discord:test",
    memoryState: "skipped",
    events: status === "failed" ? [{ kind: "failed", message: "failed" }] : [{ kind: "final", text: finalText }],
    finalText,
    delivery: {
      state: "suppressed",
      targetChannel: "discord",
      targetChannelId: fakeChannelId,
      reason: "shadow-mode",
      finalText
    },
    startedAt: "2026-11-08T08:00:00.000Z",
    completedAt: "2026-11-08T08:00:04.000Z"
  };
}

function deviceSession(
  sessionId: string,
  deviceId: string,
  displayName: string,
  acceptedAt: string,
  expiresAt: string
): INeonNodeDeviceSessionRecord {
  return {
    sessionId,
    tokenIssueId: `token-${sessionId}`,
    requestId: `request-${sessionId}`,
    approvalId: `approval-${sessionId}`,
    deviceId,
    displayName,
    requestedRole: "node",
    grantedScopes: ["node.heartbeat", "node.status", "file.read"],
    blockedScopes: [{ scope: "browser.control", reason: "approval-required" }],
    sessionFingerprint: `fingerprint-${sessionId}`,
    tokenFingerprint: `fingerprint-token-${sessionId}`,
    acceptedAt,
    expiresAt,
    acceptedBy: `discord:${fakeOwnerId}`,
    state: "active",
    actionPolicy: {
      fileTransfer: "approval-required",
      browser: "approval-required",
      phoneControl: "disabled",
      commandExecution: "disabled"
    },
    rawTokenPersisted: false,
    tokenMaterialPersisted: false,
    sessionSecretPersisted: false
  };
}
