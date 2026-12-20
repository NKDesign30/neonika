// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";

import {
  computeNeonNextRunAtMs,
  computeNeonNextZonedCronSlot,
  describeNeonCronSchedule,
  isNeonCronScheduleDue,
  isNeonValidTimeZone,
  parseNeonCronSchedule,
  resolveNeonCronDueWindow,
  resolveNeonZonedWallClockMs
} from "../src/index.js";

const berlin = "Europe/Berlin";

describe("Zoned cron slots (wall clock of an IANA zone)", () => {
  it("finds Monday 07:30 Berlin from Sunday evening in winter time", () => {
    const slot = computeNeonNextZonedCronSlot("30 7 * * 1-5", Date.parse("2026-11-08T20:00:00.000Z"), berlin);

    assert.deepEqual(slot, {
      atMs: Date.parse("2026-11-09T06:30:00.000Z"),
      windowKey: "2026-11-09T07:30@Europe/Berlin"
    });
  });

  it("keeps 07:30 on the wall clock across the spring change (UTC moves by one hour)", () => {
    const friday = computeNeonNextZonedCronSlot("30 7 * * 1-5", Date.parse("2027-03-25T12:00:00.000Z"), berlin);
    const monday = computeNeonNextZonedCronSlot("30 7 * * 1-5", Date.parse("2027-03-26T12:00:00.000Z"), berlin);

    assert.equal(friday?.atMs, Date.parse("2027-03-26T06:30:00.000Z"));
    assert.equal(monday?.atMs, Date.parse("2027-03-29T05:30:00.000Z"));
    assert.equal(monday?.windowKey, "2027-03-29T07:30@Europe/Berlin");
  });

  it("skips a wall time that does not exist on the spring-forward night", () => {
    const slot = computeNeonNextZonedCronSlot("30 2 * * *", Date.parse("2027-03-27T12:00:00.000Z"), berlin);

    assert.equal(resolveNeonZonedWallClockMs({ year: 2027, month: 3, day: 28, hour: 2, minute: 30 }, berlin), undefined);
    assert.equal(slot?.windowKey, "2027-03-29T02:30@Europe/Berlin");
    assert.equal(slot?.atMs, Date.parse("2027-03-29T00:30:00.000Z"));
  });

  it("runs a repeated autumn wall time once, at its first occurrence", () => {
    const first = computeNeonNextZonedCronSlot("30 2 * * *", Date.parse("2026-10-24T12:00:00.000Z"), berlin);
    assert.equal(first?.windowKey, "2026-10-25T02:30@Europe/Berlin");
    assert.equal(first?.atMs, Date.parse("2026-10-25T00:30:00.000Z"));

    const afterFirst = computeNeonNextZonedCronSlot("30 2 * * *", first?.atMs ?? 0, berlin);
    assert.equal(afterFirst?.windowKey, "2026-10-26T02:30@Europe/Berlin");
    assert.equal(afterFirst?.atMs, Date.parse("2026-10-26T01:30:00.000Z"));

    // Inside the repeated hour (second pass) the passed wall time is not due again.
    const insideRepeat = computeNeonNextZonedCronSlot("45 2 * * *", Date.parse("2026-10-25T01:20:00.000Z"), berlin);
    assert.equal(insideRepeat?.windowKey, "2026-10-26T02:45@Europe/Berlin");
  });

  it("walks a multi-hour weekday schedule in order", () => {
    let after = Date.parse("2026-11-09T08:30:00.000Z");
    const keys: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const slot = computeNeonNextZonedCronSlot("0 9,12,15,18 * * 1-5", after, berlin);
      assert.ok(slot);
      keys.push(slot.windowKey);
      after = slot.atMs;
    }

    assert.deepEqual(keys, [
      "2026-11-09T12:00@Europe/Berlin",
      "2026-11-09T15:00@Europe/Berlin",
      "2026-11-09T18:00@Europe/Berlin",
      "2026-11-10T09:00@Europe/Berlin",
      "2026-11-10T12:00@Europe/Berlin"
    ]);
  });

  it("rejects non-cron schedules and unknown zones", () => {
    assert.equal(computeNeonNextZonedCronSlot("every-5m", 0, berlin), undefined);
    assert.equal(computeNeonNextZonedCronSlot("30 7 * * *", 0, "Mars/Olympus"), undefined);
    assert.equal(isNeonValidTimeZone("Europe/Berlin"), true);
    assert.equal(isNeonValidTimeZone("Mars/Olympus"), false);
    assert.equal(isNeonValidTimeZone(""), false);
  });

  it("only yields slots inside the active hours, on the zone's wall clock", () => {
    const window = { start: "08:00", end: "20:00" };
    // Hourly; 07:00 Berlin is outside, 08:00 Berlin (07:00Z in winter) is the first slot inside.
    const early = computeNeonNextZonedCronSlot("0 * * * *", Date.parse("2026-11-09T05:30:00.000Z"), berlin, window);
    assert.equal(early?.windowKey, "2026-11-09T08:00@Europe/Berlin");

    // 20:00 is the exclusive end, so after 19:00 the next slot is 08:00 the next day.
    const late = computeNeonNextZonedCronSlot("0 * * * *", Date.parse("2026-11-09T18:00:00.000Z"), berlin, window);
    assert.equal(late?.windowKey, "2026-11-10T08:00@Europe/Berlin");

    // A window over midnight keeps 23:00 and 01:00, drops 12:00.
    const night = { start: "22:00", end: "02:00" };
    const keys: string[] = [];
    let after = Date.parse("2026-11-09T12:00:00.000Z");
    for (let index = 0; index < 4; index += 1) {
      const slot = computeNeonNextZonedCronSlot("0 1,12,23 * * *", after, berlin, night);
      assert.ok(slot);
      keys.push(slot.windowKey);
      after = slot.atMs;
    }
    assert.deepEqual(keys, [
      "2026-11-09T23:00@Europe/Berlin",
      "2026-11-10T01:00@Europe/Berlin",
      "2026-11-10T23:00@Europe/Berlin",
      "2026-11-11T01:00@Europe/Berlin"
    ]);

    // No slot of the schedule ever lies inside the window.
    assert.equal(computeNeonNextZonedCronSlot("0 3 * * *", 0, berlin, window), undefined);
  });
});

describe("Cron schedule kinds with a zone and one-shot times", () => {
  it("computes cron runs on the given zone and keeps UTC when none is given", () => {
    const after = Date.parse("2027-03-27T12:00:00.000Z");

    assert.equal(computeNeonNextRunAtMs("30 7 * * *", after), Date.parse("2027-03-28T07:30:00.000Z"));
    assert.equal(
      computeNeonNextRunAtMs("30 7 * * *", after, { timeZone: berlin }),
      Date.parse("2027-03-28T05:30:00.000Z")
    );
    assert.equal(
      computeNeonNextRunAtMs("30 7 * * *", after, { timeZone: "America/New_York" }),
      Date.parse("2027-03-28T11:30:00.000Z")
    );
    assert.equal(describeNeonCronSchedule("30 7 * * *"), "cron (UTC): 30 7 * * *");
    assert.equal(describeNeonCronSchedule("30 7 * * *", berlin), "cron (Europe/Berlin): 30 7 * * *");
  });

  it("parses an absolute one-shot time and fires it exactly once", () => {
    const atMs = Date.parse("2027-03-28T07:00:00.000Z");
    assert.deepEqual(parseNeonCronSchedule("at:2027-03-28T07:00:00.000Z"), { kind: "at", atMs });
    assert.deepEqual(parseNeonCronSchedule("at:2027-03-28T09:00+02:00"), { kind: "at", atMs });

    assert.equal(computeNeonNextRunAtMs("at:2027-03-28T07:00:00.000Z", atMs - 1), atMs);
    assert.equal(computeNeonNextRunAtMs("at:2027-03-28T07:00:00.000Z", atMs), undefined);

    assert.equal(isNeonCronScheduleDue("at:2027-03-28T07:00:00.000Z", atMs - 60_000), false);
    assert.equal(isNeonCronScheduleDue("at:2027-03-28T07:00:00.000Z", atMs + 60_000), true);
    assert.equal(isNeonCronScheduleDue("at:2027-03-28T07:00:00.000Z", atMs + 60_000, atMs), false);
    assert.match(describeNeonCronSchedule("at:2027-03-28T07:00:00.000Z"), /^one-shot: 2027-03-28T07:00:00.000Z/u);
  });

  it("rejects a one-shot time without an offset instead of guessing its zone", () => {
    const parsed = parseNeonCronSchedule("at:2027-03-28T09:00");

    assert.equal(parsed.kind, "invalid");
    assert.match(parsed.kind === "invalid" ? parsed.reason : "", /offset/u);
  });
});

describe("Latest due window after downtime", () => {
  it("finds the latest missed window of a zoned every-minute job in well under 50 ms", () => {
    const nowMs = Date.parse("2027-03-30T10:03:20.000Z");
    const lastRunMs = nowMs - 30 * 3_600_000;
    resolveNeonCronDueWindow("*/1 * * * *", lastRunMs, nowMs, { timeZone: berlin });

    const started = performance.now();
    const window = resolveNeonCronDueWindow("*/1 * * * *", lastRunMs, nowMs, { timeZone: berlin });
    const elapsedMs = performance.now() - started;

    assert.deepEqual(window, {
      dueAtMs: Date.parse("2027-03-30T10:03:00.000Z"),
      nextAtMs: Date.parse("2027-03-30T10:04:00.000Z")
    });
    assert.ok(elapsedMs < 50, `took ${elapsedMs.toFixed(1)} ms`);
  });

  it("takes the latest wall-clock slot across the spring change and skips slots older than 24 hours", () => {
    // 07:30 Berlin: 06:30Z in winter, 05:30Z from Sunday 28 March 2027.
    const lastRunMs = Date.parse("2027-03-25T06:30:00.000Z");
    assert.deepEqual(
      resolveNeonCronDueWindow("30 7 * * *", lastRunMs, Date.parse("2027-03-29T09:00:00.000Z"), { timeZone: berlin }),
      { dueAtMs: Date.parse("2027-03-29T05:30:00.000Z"), nextAtMs: Date.parse("2027-03-30T05:30:00.000Z") }
    );
    assert.deepEqual(
      resolveNeonCronDueWindow("30 7 * * *", lastRunMs, Date.parse("2027-03-29T05:00:00.000Z"), { timeZone: berlin }),
      { dueAtMs: Date.parse("2027-03-28T05:30:00.000Z"), nextAtMs: Date.parse("2027-03-29T05:30:00.000Z") }
    );
    assert.deepEqual(
      resolveNeonCronDueWindow("30 7 * * *", lastRunMs, Date.parse("2027-03-29T05:31:00.000Z"), { timeZone: berlin, activeHours: { start: "08:00", end: "09:00" } }),
      {}
    );
    // 02:30 does not exist on 28 March; the 27 March slot is older than 24 hours.
    assert.deepEqual(
      resolveNeonCronDueWindow("30 2 * * *", lastRunMs, Date.parse("2027-03-28T08:00:00.000Z"), { timeZone: berlin }),
      { nextAtMs: Date.parse("2027-03-29T00:30:00.000Z") }
    );
  });

  it("honours active hours and keeps UTC for jobs without a zone", () => {
    const nowMs = Date.parse("2027-06-02T20:10:00.000Z");
    const lastRunMs = Date.parse("2027-06-01T07:00:00.000Z");
    assert.deepEqual(
      resolveNeonCronDueWindow("0 * * * *", lastRunMs, nowMs, { timeZone: berlin, activeHours: { start: "09:00", end: "17:00" } }),
      { dueAtMs: Date.parse("2027-06-02T14:00:00.000Z"), nextAtMs: Date.parse("2027-06-03T07:00:00.000Z") }
    );
    assert.deepEqual(resolveNeonCronDueWindow("15 9 * * *", lastRunMs, nowMs), {
      dueAtMs: Date.parse("2027-06-02T09:15:00.000Z"),
      nextAtMs: Date.parse("2027-06-03T09:15:00.000Z")
    });
    const atMs = Date.parse("2027-06-02T18:00:00.000Z");
    assert.deepEqual(resolveNeonCronDueWindow("at:2027-06-02T18:00:00.000Z", lastRunMs, nowMs), { dueAtMs: atMs });
    assert.deepEqual(resolveNeonCronDueWindow("at:2027-06-02T18:00:00.000Z", atMs, nowMs), {});
  });
});
