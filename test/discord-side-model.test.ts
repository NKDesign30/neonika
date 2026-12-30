// Adapted in part from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { createNeonDiscordSideModel } from "../src/llm/discordSideModel.js";

for (const [isolated, networkAccess] of [[false, false], [true, true], [true, false]] as const) {
  it(`sends a side question only after the app server attests isolation (isolated=${isolated}, network=${networkAccess})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "neon-side-model-"));
    try {
      const command = join(dir, "model-cli");
      const log = join(dir, "calls.jsonl");
      await writeFile(command, [
        `#!${process.execPath}`,
        `const reply = (x) => process.stdout.write(JSON.stringify(x) + "\\n");`,
        `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {`,
        `  require("node:fs").appendFileSync(${JSON.stringify(log)}, line+"\\n");`,
        `  const { id, method } = JSON.parse(line);`,
        `  if (method === "initialize") return reply({ id, result: { userAgent: "neon_btw/0.180.0" } });`,
        `  if (method === "account/read") return reply({ id, result: { account: { type: "chatgpt" } } });`,
        `  if (method === "thread/start") return reply({ id, result: { isolatedDynamicTools: ${isolated},`,
        `      thread: { id: "new", ephemeral: true }, modelProvider: "openai", instructionSources: [],`,
        `      sandbox: { type: "readOnly", networkAccess: ${networkAccess} }, approvalPolicy: "never" } });`,
        `  if (method !== "turn/start") process.exit(1);`,
        `  reply({ id, result: { turn: { id: "one" } } });`,
        `  reply({ method: "item/completed", params: { threadId: "new", item: { type: "agentMessage", text: "OK" } } });`,
        `  reply({ method: "turn/completed", params: { threadId: "new", turn: { id: "one", status: "completed" } } });`,
        `});`
      ].join("\n"), { mode: 0o700 });
      const ask = createNeonDiscordSideModel(command, "Answer in one sentence.");
      if (isolated && !networkAccess) {
        assert.equal(await ask("private-question"), "OK");
      } else {
        await assert.rejects(ask("private-question"), /isolation/i);
      }
      const calls = await readFile(log, "utf8");
      assert.match(calls, /"isolatedDynamicTools":true/);
      assert.match(calls, /"ephemeral":true/);
      assert.match(calls, /"dynamicTools":\[\]/);
      assert.doesNotMatch(calls, /thread\/resume/);
      assert.equal(calls.match(/private-question/g)?.length ?? 0, isolated && !networkAccess ? 1 : 0);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
}
