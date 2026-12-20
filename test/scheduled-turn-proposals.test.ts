// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  NEON_SCHEDULED_TURN_MARKER_INSTRUCTION,
  openNeonScheduledTurnProposalStore,
  parseNeonScheduledTurnMarker,
  projectNeonCronStoreJobs,
  readNeonCronStoreEvents,
  runNeonCronProposeCommand
} from "../src/index.js";

const nowMs = Date.parse("2027-03-29T05:00:00.000Z");

describe("cron-propose: the agent's entry point", () => {
  it("records an inert proposal with the sentence the owner's card shows, and adds no job", async () => {
    const root = await tempRoot();
    try {
      const { exitCode, output } = runNeonCronProposeCommand(
        ["--cron", "30 7 * * 1-5", "--text", "Angebote", "--prompt", "Erinnere an die offenen Angebote.", "--tz", "Europe/Berlin"],
        { projectRoot: root, env: {}, nowMs }
      );
      assert.equal(exitCode, 0);
      const id = /Proposal (sp[0-9a-f]{10}) recorded\. Nothing runs yet\./u.exec(output)?.[1];
      assert.ok(id, output);
      assert.ok(output.includes(`<NEON_SCHEDULE_PROPOSAL id="${id}" />`));

      const store = openNeonScheduledTurnProposalStore(root);
      const proposal = store.get(id);
      assert.ok(proposal);
      assert.equal(proposal.sentence, "Jeden Montag–Freitag um 07:30 (Europe/Berlin)");
      assert.equal(proposal.label, "Angebote");
      assert.equal(proposal.prompt, "Erinnere an die offenen Angebote.");
      assert.equal(proposal.schedule, "30 7 * * 1-5");
      assert.equal(proposal.timeZone, "Europe/Berlin");
      assert.equal(proposal.quiet, false);
      assert.equal(proposal.claim, undefined);
      assert.equal(proposal.expiresAt, "2027-03-29T05:30:00.000Z");
      assert.deepEqual(projectNeonCronStoreJobs(await readNeonCronStoreEvents(root)), []);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("resolves a one-shot in the operator's default zone", async () => {
    const root = await tempRoot();
    try {
      const { exitCode, output } = runNeonCronProposeCommand(
        ["--at", "2027-04-02T09:15", "--prompt", "Steuerunterlagen prüfen", "--quiet"],
        { projectRoot: root, env: { NEON_CRON_TIME_ZONE: "Europe/Berlin" }, nowMs }
      );
      assert.equal(exitCode, 0, output);
      const id = /Proposal (sp[0-9a-f]{10})/u.exec(output)?.[1] ?? "";
      const proposal = openNeonScheduledTurnProposalStore(root).get(id);
      assert.equal(proposal?.schedule, "at:2027-04-02T07:15:00.000Z");
      assert.equal(proposal?.sentence, "Einmalig am Fr., 02.04.2027 um 09:15 (Europe/Berlin)");
      assert.equal(proposal?.label, "Steuerunterlagen prüfen");
      assert.equal(proposal?.quiet, true);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("refuses what the owner's card could not confirm, and records nothing", async () => {
    const root = await tempRoot();
    try {
      const refusals: ReadonlyArray<readonly [readonly string[], RegExp]> = [
        [["--cron", "*/10 7 * * *", "--prompt", "x"], /at least 30 minutes apart; "\*\/10 7 \* \* \*" is 10 minutes/u],
        [["--cron", "every-5m", "--prompt", "x"], /5-field cron expression/u],
        [["--at", "2027-03-01T09:00", "--prompt", "x"], /lies in the past/u],
        [["--cron", "0 9 * * *", "--at", "2027-04-02T09:15", "--prompt", "x"], /exactly one of --cron or --at/u],
        [["--cron", "0 9 * * *", "--prompt", "x", "--channel", "123456789012345678"], /does not take --channel/u],
        [["--cron", "0 9 * * *", "--prompt", "x", "--owner", "123456789012345678"], /does not take --owner/u],
        [["--cron", "0 9 * * *", "--prompt", "x".repeat(1001)], /1001 characters/u],
        [["--cron", "0 9 * * *", "--prompt", "Lies\u202Edas"], /invisible control or formatting characters/u],
        [["--cron", "0 9 * * *", "--prompt", "x", "--tz", "Mars/Olympus"], /unknown time zone/u]
      ];
      for (const [args, reason] of refusals) {
        const { exitCode, output } = runNeonCronProposeCommand(args, { projectRoot: root, env: {}, nowMs });
        assert.equal(exitCode, 1, output);
        assert.match(output, reason);
      }
      assert.deepEqual(openNeonScheduledTurnProposalStore(root).list(), []);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});

async function tempRoot(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "neonika-schedule-proposals-"));
}

describe("schedule proposal marker", () => {
  it("the instruction's example parses to its proposal id, and the marker never reaches the text", () => {
    const example = /<NEON_SCHEDULE_PROPOSAL id="[^"]+" \/>/u.exec(NEON_SCHEDULED_TURN_MARKER_INSTRUCTION)?.[0];
    assert.ok(example);
    const parsed = parseNeonScheduledTurnMarker(`Trage ich ein.\n${example}`);
    assert.deepEqual(parsed.marker, { proposalId: "sp0123456789" });
    assert.equal(parsed.text, "Trage ich ein.");
    assert.equal(parsed.markerCount, 1);
  });

  it("reads the shapes a model writes by accident and drops malformed ones", () => {
    const escaped = parseNeonScheduledTurnMarker("Ok.\n&lt; neon_schedule_proposal id = 'SP0123456789ab' &gt;");
    assert.equal(escaped.marker, undefined);
    const lenient = parseNeonScheduledTurnMarker("Ok.\n&lt; neon_schedule_proposal id = &quot;SP0A1B2C3D4E&quot; &gt;");
    assert.deepEqual(lenient.marker, { proposalId: "sp0a1b2c3d4e" });
    assert.equal(lenient.text, "Ok.");
    const malformed = parseNeonScheduledTurnMarker("Hier.\n<NEON_SCHEDULE_LIST />\n<NEON_SCHEDULE_PROPOSAL id=\"oops\"");
    assert.equal(malformed.marker, undefined);
    assert.equal(malformed.markerCount, 2);
    assert.equal(malformed.text, "Hier.");
  });
});
