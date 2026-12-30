// Adapted in part from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { readDiscordSideFile } from "../src/gateway/discordSideFile.js";
import {
  createDryRunHarness,
  createNeonDiscordSideCommands,
  startNeonDiscordShadowTap,
  type INeonDiscordMessageEnvelope,
  type INeonDiscordSlashInteractionEnvelope,
  type INeonDiscordTapAdapter
} from "../src/index.js";

type Slash = INeonDiscordSlashInteractionEnvelope;
function question(file: string, userId = "42"): Slash {
  return {
    commandName: "btw", accountId: "default", guildId: "11", channelId: "22", interactionId: "123",
    createdAt: new Date().toISOString(), author: { id: userId, username: "operator" },
    options: [{ name: "frage", value: "Worauf muss ich achten?" }, { name: "datei", value: file }]
  };
}

it("reads one explicitly selected file in a private side reply, never a normal run", async () => {
  const root = await mkdtemp(join(tmpdir(), "side-file-"));
  const prompts: string[] = [];
  const replies: string[] = [];
  const policy = {
    agentId: "neo", workspaceRoot: root, mode: "read-only", mentionPolicy: "guild",
    allowedGuildIds: ["11"], allowedChannelIds: ["22"]
  } as const;
  const config = {
    projectRoot: root, policy,
    canReadFile: (caller: { userId: string }) => caller.userId === "42",
    ask: async (prompt: string) => {
      prompts.push(prompt);
      return "Die Änderung betrifft die Tests.";
    }
  };
  let emit: ((interaction: Slash) => void | Promise<void>) | undefined;
  const adapter: INeonDiscordTapAdapter<INeonDiscordMessageEnvelope, Slash> = {
    listen: () => undefined,
    listenInteractions: (handler) => { emit = handler; },
    deferInteractionReply: async () => undefined,
    editInteractionReply: async (_, reply) => { replies.push(reply); },
    login: async () => undefined,
    close: async () => undefined
  };
  let calls = 0;
  const dry = createDryRunHarness();
  const tap = await startNeonDiscordShadowTap({
    token: "fixture", projectRoot: root, policy, adapter,
    mapMessage: (message) => message, mapInteraction: (interaction) => interaction,
    harness: { ...dry, run: async (input) => { calls++; return dry.run(input); } },
    sideCommands: createNeonDiscordSideCommands(config)
  });
  try {
    assert.ok(emit);
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs", "job.md"), [
      "Ausgelassene erste Zeile", "Nur die Tests ändern", "ghp_aBcD1234567890aBcD1234567890aBcD12",
      "weitere Infos ".repeat(1200), "nicht im Ausschnitt"
    ].join("\n"));
    await emit(question("docs/job.md:2"));
    assert.deepEqual(replies, ["Die Änderung betrifft die Tests."]);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0] ?? "", /Nur die Tests ändern/);
    assert.match(prompts[0] ?? "", /docs\/job\.md/);
    assert.match(prompts[0] ?? "", /Worauf muss ich achten/);
    assert.doesNotMatch(prompts[0] ?? "", /Ausgelassene|ghp_aBcD|nicht im Ausschnitt/);
    assert.ok((prompts[0]?.length ?? 0) < 10_000);
    await emit(question("docs/job.md", "77"));
    await emit({ ...question("docs/job.md"), channelId: "33" });
    assert.equal(prompts.length, 1);
    assert.equal(calls, 0);
    assert.equal(tap.stats.interactionsAccepted, 0);

  } finally {
    await tap.close();
    await rm(root, { force: true, recursive: true });
  }
});

it("keeps the original source line after masking an entire multiline block", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "side-lines-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const block = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
  await writeFile(join(root, "README.md"), [
    "before", block, "not-for-output", block.replace("BEGIN", "END"), "target", "next"
  ].join("\r\n"));
  const excerpt = await readDiscordSideFile(root, "README.md:5");
  assert.match(excerpt ?? "", /ab Zeile 5 .*\ntarget\r?\nnext$/u);
  const masked = await readDiscordSideFile(root, "README.md:3");
  assert.doesNotMatch(masked ?? "", /not-for-output|PRIVATE KEY/u);
  assert.match(masked ?? "", /\n\r\n\r\ntarget/u);
});

it("denies missing grants, unsafe paths, link escapes, binary data and missing lines before inference", async () => {
  const root = await mkdtemp(join(tmpdir(), "side-deny-"));
  try {
    const policy = { agentId: "neo", workspaceRoot: root, mode: "read-only", mentionPolicy: "never" } as const;
    const prompts: string[] = [];
    const config = { policy, projectRoot: root, ask: async (p: string) => { prompts.push(p); return "yes"; } };
    const denied = createNeonDiscordSideCommands(config);
    const allowed = createNeonDiscordSideCommands({ ...config, canReadFile: () => true });
    await mkdir(join(root, "docs"));
    await mkdir(join(root, "state"));
    await writeFile(join(root, "README.md"), "Projektbeschreibung");
    await writeFile(join(root, "state", "private.md"), "Interner Text");
    await writeFile(join(root, "docs", "blob.md"), "binary\0data");
    await symlink(join(root, "state"), join(root, "docs", "other"));
    await symlink(join(root, "state", "private.md"), join(root, "docs", "link.md"));
    await link(join(root, "state", "private.md"), join(root, "docs", "hard.md"));
    await denied.handle(question("README.md"));
    for (const path of ["../README.md", "state/private.md", ".env", "docs/link.md", "docs/other/private.md",
      "docs/hard.md", "docs/blob.md", "docs/../README.md", "README.md:4", join(root, "README.md")]) {
      const result = await allowed.handle(question(path));
      assert.ok(result && !result.includes(root) && !result.includes("Interner Text"), path);
    }
    assert.deepEqual(prompts, []);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
