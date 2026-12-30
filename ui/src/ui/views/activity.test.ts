// @vitest-environment jsdom
// Adapted in part from NK Design's Mission Control for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../../i18n/index.js";
import { neonClient } from "../gateway.js";
import { NeonActivity } from "./activity.js";

const originalLocale = i18n.getLocale();
const totals = { entries: 0, runs: 4, running: 0, done: 0, errors: 0 };
const recaps = ["failed", "completed", "cancelled", "running"].map((status, i) => ({
  conversationId: "chat-" + i, runId: "run-" + i, runCount: 2, agentId: "neo",
  channel: "discord", channelId: "one", threadId: "thread-" + i,
  status, topic: "Release " + i, updatedAt: "2026-07-12T12:00:00Z",
  ...(i === 0 ? { result: "Build passed", failure: "Missing input" } : {}),
  openTasks: i === 0 ? ["Check the report"] : [], openTaskCount: i === 0 ? 1 : i === 1 ? null : 0,
}));

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  i18n.setLocale(originalLocale);
  vi.restoreAllMocks();
});

async function show(snapshot: unknown): Promise<NeonActivity> {
  vi.spyOn(neonClient, "activity").mockResolvedValue(snapshot);
  const view = new NeonActivity();
  document.body.append(view);
  await vi.waitFor(() => expect(view.querySelector(".card")).not.toBeNull());
  return view;
}

describe("activity chat recaps", () => {
  it("keeps a slow recap request through a poll, then resumes polling until disconnected", async () => {
    vi.useFakeTimers();
    const load = vi.spyOn(neonClient, "activity").mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ totals, entries: [], recaps }), 12_000)),
    );
    const view = new NeonActivity();
    document.body.append(view);

    await vi.advanceTimersByTimeAsync(12_000);
    await view.updateComplete;
    expect(load).toHaveBeenCalledTimes(1);
    expect(view.querySelector(".recap")).not.toBeNull();

    await vi.advanceTimersByTimeAsync(8_000);
    expect(load).toHaveBeenCalledTimes(2);
    const refresh = view.reload();
    expect(load.mock.calls[1]?.[0]?.signal?.aborted).toBe(true);
    view.remove();
    expect(load.mock.calls[2]?.[0]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    await refresh;
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("retries a stalled request after two minutes and ignores its late response", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
    const load = vi.spyOn(neonClient, "activity")
      .mockResolvedValue({ totals, entries: [], recaps })
      .mockImplementationOnce(() => new Promise((resolve) => {
        setTimeout(() => resolve({ totals, entries: [], recaps: [] }), 125_000);
      }));
    const view = new NeonActivity();
    document.body.append(view);

    await vi.advanceTimersByTimeAsync(119_999);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_001);
    await view.updateComplete;
    expect(load).toHaveBeenCalledTimes(2);
    expect(load.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
    expect(view.querySelector(".recap")).not.toBeNull();
  });

  it("shows outcomes and pending work, expands and opens the correct run", async () => {
    i18n.setLocale("de");
    const replay = vi.spyOn(neonClient, "replay").mockResolvedValue({ runs: [] });
    const view = await show({ totals, entries: [], recaps });
    const rows = () => view.querySelectorAll<HTMLButtonElement>(".recap");
    expect(rows()).toHaveLength(3);
    const first = rows()[0]!;
    expect(first.textContent).toContain("Build passed");
    expect(first.textContent).toContain("Missing input");
    expect(first.textContent).toContain("Check the report");
    expect(first.textContent).toContain("Fehlgeschlagen");
    expect(rows()[1]?.textContent).toContain("Aufgaben nicht verfügbar");
    const expand = view.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expand.click();
    await view.updateComplete;
    expect(rows()).toHaveLength(4);
    expect(expand.getAttribute("aria-expanded")).toBe("true");
    rows()[2]!.focus();
    rows()[2]!.click();
    await vi.waitFor(() => expect(replay.mock.calls[0]?.[0]).toBe("run-2"));
    const detail = view.querySelector("neon-run-detail")!;
    const close = detail.querySelector("button")!;
    close.focus();
    for (const shiftKey of [false, true]) {
      const tab = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
      close.dispatchEvent(tab);
      expect(tab.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(close);
    }
    close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await view.updateComplete;
    expect(view.querySelector("neon-run-detail")).toBeNull();
    expect(document.activeElement).toBe(rows()[2]);
    expand.click();
    await view.updateComplete;
    expect(rows()).toHaveLength(3);
  });

  it("restores focus to refresh if polling removes the triggering recap", async () => {
    vi.spyOn(neonClient, "replay").mockResolvedValue({ runs: [] });
    const view = await show({ totals, entries: [], recaps });
    const trigger = view.querySelector<HTMLButtonElement>(".recap")!;
    trigger.focus();
    trigger.click();
    await view.updateComplete;
    vi.mocked(neonClient.activity).mockResolvedValue({ totals, entries: [], recaps: [] });
    await view.reload();
    await view.updateComplete;
    expect(trigger.isConnected).toBe(false);
    view.querySelector<HTMLButtonElement>("neon-run-detail button")!.click();
    await view.updateComplete;
    expect(document.activeElement).toBe(view.querySelector(".page__head button"));
  });

  it("keeps the feed available on an older gateway or when no chat is present", async () => {
    const view = await show({ totals, entries: [{ id: "x", runId: "x", kind: "tool", title: "Test event" }] });
    expect(view.querySelector(".recap")).toBeNull();
    expect(view.textContent).toContain("Test event");
  });
});
