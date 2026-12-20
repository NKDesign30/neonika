// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import {
  appendNeonCronStoreEvent,
  createNeonCronDaemonService,
  createNeonCronStoreAutomationSnapshot,
  processNeonCronCommand,
  projectNeonCronStoreJobs,
  readNeonCronStoreEvents,
  renderNeonCronStoreJobs,
  resolveNeonAgentAttachment,
  resolveNeonCronDefaultTimeZone,
  resolveNeonCronMutation,
  resolveNeonCronStoreGate,
  resolveNeonCronStorePath,
  resolveNeonCronTimerGate,
  resolveNeonScheduledAgentExecutionGate,
  type ICodexHarnessInput,
  type INeonCronStoreJob,
  type INeonScheduledAgentRuntime,
  type IResolveNeonCronMutationInput
} from "../src/index.js";

const berlin = "Europe/Berlin";
const createdAtMs = Date.parse("2027-03-25T12:00:00.000Z");
const execFileAsync = promisify(execFile);
const cliPath = join(process.cwd(), "dist", "src", "cli.js");

describe("Cron store: scheduled-turn fields", () => {
  it("loads jobs written before zones existed exactly as before", async () => {
    const root = await tempRoot();
    try {
      // Lines in the shape the store wrote before this change.
      await writeLegacyStore(root, [
        { id: "legacy-interval", mutation: "add", atMs: 100, schedule: "every-15m", label: "Interval" },
        { id: "legacy-cron", mutation: "add", atMs: 100, schedule: "30 7 * * *", label: "Daily" },
        { id: "legacy-cron", mutation: "disable", atMs: 200 }
      ]);

      const jobs = projectNeonCronStoreJobs(await readNeonCronStoreEvents(root));

      assert.deepEqual(jobs, [
        { id: "legacy-cron", schedule: "30 7 * * *", label: "Daily", enabled: false, createdAtMs: 100, updatedAtMs: 200 },
        { id: "legacy-interval", schedule: "every-15m", label: "Interval", enabled: true, createdAtMs: 100, updatedAtMs: 100 }
      ]);
      assert.equal(
        renderNeonCronStoreJobs(jobs),
        [
          "Neonika Cron store: 2 job(s)",
          "- legacy-cron [disabled] 30 7 * * * :: Daily",
          "- legacy-interval [enabled] every-15m :: Interval"
        ].join("\n")
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("stores zone, prompt, agent, active hours, quiet flag and owner on add and keeps them across edits", async () => {
    const root = await tempRoot();
    const secret = ["sk", "live" + "deadbeef0123456789"].join("-");
    try {
      await addJob(root, {
        id: "brief",
        schedule: "30 7 * * 1-5",
        label: "Morning brief",
        timeZone: berlin,
        prompt: `Summarize open tasks.\r\nNever print ${secret}.`,
        agentId: "REX",
        activeHours: "07:00-19:00",
        quiet: true,
        ownerId: "owner-1"
      });
      await appendEvent(root, resolveOk([], { id: "x", mutation: "add", atMs: createdAtMs, schedule: "every-1h" }));
      const before = projectNeonCronStoreJobs(await readNeonCronStoreEvents(root));
      await appendEvent(root, resolveOk(before, { id: "brief", mutation: "update", atMs: createdAtMs + 1, label: "Brief" }));
      await appendEvent(root, resolveOk(before, { id: "brief", mutation: "disable", atMs: createdAtMs + 2 }));

      const brief = projectNeonCronStoreJobs(await readNeonCronStoreEvents(root)).find((job) => job.id === "brief");

      assert.deepEqual(brief, {
        id: "brief",
        schedule: "30 7 * * 1-5",
        label: "Brief",
        enabled: false,
        createdAtMs,
        updatedAtMs: createdAtMs + 2,
        timeZone: berlin,
        prompt: "Summarize open tasks.\nNever print [REDACTED_SECRET].",
        agentId: "rex",
        activeHours: { start: "07:00", end: "19:00" },
        quiet: true,
        ownerId: "owner-1"
      });
      assert.match(
        renderNeonCronStoreJobs(brief ? [brief] : []),
        /- brief \[disabled\] 30 7 \* \* 1-5 :: Brief \(tz=Europe\/Berlin, agent=rex, active=07:00-19:00, quiet, owner=linked\)\n {2}prompt: Summarize open tasks\. Never print \[REDACTED_SECRET\]\./u
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("resolves a one-shot wall-clock time in the job zone and stores it as an instant", () => {
    const resolved = resolveNeonCronMutation([], {
      id: "once",
      mutation: "add",
      atMs: createdAtMs,
      schedule: "at:2027-03-28T09:00",
      timeZone: berlin
    });
    const absolute = resolveNeonCronMutation([], {
      id: "once",
      mutation: "add",
      atMs: createdAtMs,
      schedule: "at:2027-03-28T09:00:30+02:00"
    });

    assert.equal(resolved.ok && resolved.event.schedule, "at:2027-03-28T07:00:00.000Z");
    assert.equal(absolute.ok && absolute.event.schedule, "at:2027-03-28T07:00:00.000Z");
  });

  it("rejects what cannot run instead of storing it", () => {
    const reject = (input: Omit<IResolveNeonCronMutationInput, "mutation" | "atMs" | "id">): string => {
      const resolved = resolveNeonCronMutation([], { id: "j", mutation: "add", atMs: createdAtMs, ...input });
      assert.equal(resolved.ok, false, JSON.stringify(input));
      return resolved.ok ? "" : resolved.reason;
    };

    assert.match(reject({ schedule: "30 7 * * *", timeZone: "Mars/Olympus" }), /time zone/u);
    assert.match(reject({ schedule: "not a schedule" }), /5-field cron/u);
    assert.match(reject({ schedule: "at:2027-03-20T09:00", timeZone: berlin }), /past/u);
    assert.match(reject({ schedule: "at:2027-03-28T02:30", timeZone: berlin }), /does not exist/u);
    assert.match(reject({ schedule: "every-1h", activeHours: "08:00-18:00" }), /cron expression/u);
    assert.match(reject({ schedule: "at:2027-04-01T20:00", timeZone: berlin, activeHours: "09:00-17:00" }), /cron expression/u);
    assert.match(reject({ schedule: "30 7 * * *", activeHours: "8-18" }), /HH:MM-HH:MM/u);
    assert.match(reject({ schedule: "0 3 * * *", timeZone: berlin, activeHours: "08:00-18:00" }), /no upcoming run/u);
    assert.match(reject({ schedule: "30 7 * * *", agentId: "nobody" }), /agent/u);
    assert.match(reject({ schedule: "30 7 * * *", prompt: "   " }), /prompt/u);
    assert.match(reject({ schedule: "30 7 * * *", prompt: "x".repeat(4001) }), /prompt/u);
  });

  it("gives a job added over Discord /cron to the onboarding owner, not the message author", async () => {
    const root = await tempRoot();
    try {
      const result = await processNeonCronCommand(
        root,
        {
          channel: "discord",
          accountId: "default",
          channelId: "900000000000000005",
          messageId: "cron-owner",
          userId: "900000000000000009",
          agentId: "chaty",
          workspaceRoot: root,
          mode: "read-only",
          content: "/cron add digest every-1h Digest",
          createdAt: "2027-03-25T12:00:00.000Z",
          guildId: "900000000000000001"
        },
        { env: { NEON_CRON_STORE_ENABLED: "ready", NEON_OWNER_ID: "owner-1" } }
      );

      assert.equal(result.state, "mutated");
      assert.equal(result.jobs.find((job) => job.id === "digest")?.ownerId, "owner-1");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("reads the default time zone from configuration, UTC when unset", () => {
    assert.equal(resolveNeonCronDefaultTimeZone({}), "UTC");
    assert.equal(resolveNeonCronDefaultTimeZone({ NEON_CRON_TIME_ZONE: " America/New_York " }), "America/New_York");
  });
});

describe("Cron daemon: zoned and one-shot jobs", () => {
  it("fires a zoned job at its local time on both sides of a DST change", async () => {
    const root = await tempRoot();
    let clock = Date.parse("2027-03-26T05:00:00.000Z");
    try {
      await addJob(root, { id: "daily", schedule: "30 7 * * *", label: "Daily", timeZone: berlin });
      const service = armedService(root, () => new Date(clock));
      const fired: string[] = [];
      // Ticks every 15 minutes from Friday until Monday morning.
      for (; clock <= Date.parse("2027-03-29T06:00:00.000Z"); clock += 15 * 60_000) {
        const outcome = await service.tickOnce();
        if (outcome.tick.tick.emitted.includes("daily")) {
          fired.push(`${outcome.tick.cursor.emitted["daily"]} @ ${outcome.tick.tickAt}`);
        }
      }

      assert.deepEqual(fired, [
        "2027-03-26T06:30:00.000Z @ 2027-03-26T06:30:00.000Z",
        "2027-03-27T06:30:00.000Z @ 2027-03-27T06:30:00.000Z",
        "2027-03-28T05:30:00.000Z @ 2027-03-28T05:30:00.000Z",
        "2027-03-29T05:30:00.000Z @ 2027-03-29T05:30:00.000Z"
      ]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("fires a one-shot job once and then reports it done", async () => {
    const root = await tempRoot();
    let clock = Date.parse("2027-03-28T06:30:00.000Z");
    try {
      await addJob(root, { id: "once", schedule: "at:2027-03-28T09:00", label: "Once", timeZone: berlin });
      const service = armedService(root, () => new Date(clock));
      const emittedAt: string[] = [];
      for (; clock <= Date.parse("2027-03-29T09:00:00.000Z"); clock += 15 * 60_000) {
        const outcome = await service.tickOnce();
        if (outcome.tick.tick.emitted.includes("once")) {
          emittedAt.push(outcome.tick.tickAt);
        }
      }
      const snapshot = await createNeonCronStoreAutomationSnapshot(root, {
        generatedAt: new Date(clock),
        lastRunAtByJobId: { once: "2027-03-28T07:00:00.000Z" }
      });
      const once = snapshot.jobs.find((job) => job.id === "once");

      assert.deepEqual(emittedAt, ["2027-03-28T07:00:00.000Z"]);
      assert.equal(once?.nextRunAt, undefined);
      assert.equal(once?.timeZone, berlin);
      assert.match(once?.summary ?? "", /one-shot.*done/iu);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("runs jobs written before this change as before: interval at once, UTC cron only after a seed", async () => {
    const root = await tempRoot();
    const clock = Date.parse("2027-03-28T07:31:00.000Z");
    try {
      await writeLegacyStore(root, [
        { id: "legacy-interval", mutation: "add", atMs: 100, schedule: "every-15m", label: "Interval" },
        { id: "legacy-cron", mutation: "add", atMs: 100, schedule: "30 7 * * *", label: "Daily" }
      ]);
      const unseeded = await armedService(root, () => new Date(clock)).tickOnce();
      const seeded = await createNeonCronStoreAutomationSnapshot(root, {
        generatedAt: new Date(clock),
        lastRunAtByJobId: { "legacy-cron": "2027-03-27T07:30:00.000Z" }
      });
      const legacyCron = seeded.jobs.find((job) => job.id === "legacy-cron");

      assert.deepEqual(unseeded.tick.tick.emitted, ["legacy-interval"]);
      assert.equal(unseeded.tick.cursor.emitted["legacy-interval"], "2027-03-28T07:31:00.000Z");
      // UTC wall clock, not the zone of any host or default.
      assert.equal(legacyCron?.nextRunAt, "2027-03-28T07:30:00.000Z");
      assert.equal(legacyCron?.timeZone, undefined);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("runs a job with its own prompt and agent", async () => {
    const root = await tempRoot();
    const clock = Date.parse("2027-03-26T06:31:00.000Z");
    const inputs: ICodexHarnessInput[] = [];
    try {
      await addJob(root, {
        id: "brief",
        schedule: "30 7 * * *",
        label: "Brief",
        timeZone: berlin,
        prompt: "List the three oldest open tasks.",
        agentId: "rex"
      });
      const service = createNeonCronDaemonService({
        projectRoot: root,
        intervalMs: 900_000,
        gate: resolveNeonCronTimerGate({ NEON_CRON_TIMER_ENABLED: "ready" }),
        agentId: "chaty",
        agentRuntime: capturingRuntime(inputs),
        now: () => new Date(clock)
      });

      const outcome = await service.tickOnce();

      assert.equal(outcome.execution.executedRunCount, 1);
      assert.equal(inputs.length, 1);
      assert.equal(inputs[0]?.agent?.id, "rex");
      assert.match(inputs[0]?.prompt ?? "", /List the three oldest open tasks\./u);
      assert.doesNotMatch(inputs[0]?.prompt ?? "", /Perform the configured work/u);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});

describe("cron-add CLI: scheduled-turn flags", () => {
  it("adds a job owned by the onboarding identity with zone, prompt, agent, active hours and quiet flag", async () => {
    const root = await tempRoot();
    try {
      await runCli(["onboard", "--yes", "--config-root", root], root);
      const added = await runCli(
        [
          "cron-add", "brief", "30 7 * * 1-5", "Morning", "brief",
          "--tz", berlin, "--prompt", "Summarize open tasks.", "--agent", "rex",
          "--active-hours", "07:00-19:00", "--quiet", "--config-root", root
        ],
        root,
        { NEON_CRON_STORE_ENABLED: "ready" }
      );
      const defaulted = await runCli(
        ["cron-add", "once", "at:2099-01-01T09:00", "Once", "--config-root", root],
        root,
        { NEON_CRON_STORE_ENABLED: "ready", NEON_CRON_TIME_ZONE: "America/New_York" }
      );
      const jobs = projectNeonCronStoreJobs(await readNeonCronStoreEvents(root));

      assert.match(added, /Cron store add brief: appended/u);
      assert.match(
        added,
        /- brief \[enabled\] 30 7 \* \* 1-5 :: Morning brief \(tz=Europe\/Berlin, agent=rex, active=07:00-19:00, quiet, owner=linked\)/u
      );
      assert.match(defaulted, /- once \[enabled\] at:2099-01-01T14:00:00\.000Z :: Once \(tz=America\/New_York, owner=linked\)/u);
      assert.ok(jobs.every((job) => typeof job.ownerId === "string" && job.ownerId.length > 0));
      assert.equal(jobs.find((job) => job.id === "brief")?.ownerId, jobs.find((job) => job.id === "once")?.ownerId);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("refuses a job without an onboarding owner and rejects unknown flags", async () => {
    const root = await tempRoot();
    try {
      const env = { NEON_CRON_STORE_ENABLED: "ready", NEONIKA_CONFIG_ROOT: join(root, "missing") };
      const ownerless = await runCli(["cron-add", "brief", "30 7 * * *", "Brief"], root, env);
      const unknown = await runCli(["cron-add", "brief", "30 7 * * *", "Brief", "--tzz", berlin], root, env);

      assert.match(ownerless, /rejected/u);
      assert.match(ownerless, /onboard/u);
      assert.match(unknown, /Unknown cron-add option: --tzz/u);
      assert.deepEqual(await readNeonCronStoreEvents(root), []);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});

async function tempRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "neonika-cron-turns-"));
}

async function writeLegacyStore(root: string, events: readonly Record<string, unknown>[]): Promise<void> {
  const storePath = resolveNeonCronStorePath(root);
  await mkdir(dirname(storePath), { recursive: true });
  await writeFile(storePath, events.map((event) => `${JSON.stringify(event)}\n`).join(""), "utf8");
}

async function addJob(
  root: string,
  input: Omit<IResolveNeonCronMutationInput, "mutation" | "atMs">
): Promise<void> {
  await appendEvent(root, resolveOk([], { ...input, mutation: "add", atMs: createdAtMs }));
}

function resolveOk(
  jobs: readonly INeonCronStoreJob[],
  input: IResolveNeonCronMutationInput
): Parameters<typeof appendNeonCronStoreEvent>[2] {
  const resolved = resolveNeonCronMutation(jobs, input);
  if (!resolved.ok) {
    throw new Error(resolved.reason);
  }
  return resolved.event;
}

async function appendEvent(root: string, event: Parameters<typeof appendNeonCronStoreEvent>[2]): Promise<void> {
  await appendNeonCronStoreEvent(root, resolveNeonCronStoreGate({ NEON_CRON_STORE_ENABLED: "ready" }), event);
}

function armedService(root: string, now: () => Date): ReturnType<typeof createNeonCronDaemonService> {
  return createNeonCronDaemonService({
    projectRoot: root,
    intervalMs: 900_000,
    gate: resolveNeonCronTimerGate({ NEON_CRON_TIMER_ENABLED: "ready" }),
    now
  });
}

function capturingRuntime(inputs: ICodexHarnessInput[]): INeonScheduledAgentRuntime {
  return {
    gate: resolveNeonScheduledAgentExecutionGate({ NEON_SCHEDULED_AGENT_EXECUTION_ENABLED: "ready" }),
    resolveAgent: (agentId) => resolveNeonAgentAttachment(agentId),
    resolveHarness: () => ({
      id: "codex-app-server",
      async run(input) {
        inputs.push(input);
        return {
          sessionKey: "cron-test",
          memoryState: input.memory.state,
          events: [{ kind: "final", text: "done" }],
          finalText: "done"
        };
      }
    }),
    resolveMemory: async () => ({ state: "skipped", hitCount: 0, note: "none" }),
    maxAttempts: 1
  };
}

async function runCli(
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>> = {}
): Promise<string> {
  const result = await execFileAsync(process.execPath, [cliPath, ...args], {
    cwd,
    env: { HOME: cwd, PATH: process.env["PATH"] ?? "", NODE_ENV: "test", ...env }
  });
  return result.stdout;
}
