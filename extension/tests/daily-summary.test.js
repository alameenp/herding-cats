import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  nextEightPm,
  nextSummaryTime,
  runDailySummary,
} from "../service_worker.js";
import { Storage } from "../lib/storage.js";

function fakeChromeStorage() {
  const store = new Map();
  return {
    async get(key) {
      if (key == null) {
        const out = {};
        for (const [k, v] of store) out[k] = v;
        return out;
      }
      if (typeof key === "string") {
        return store.has(key) ? { [key]: store.get(key) } : {};
      }
      const out = {};
      for (const k of key) if (store.has(k)) out[k] = store.get(k);
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    },
    async remove(key) {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) store.delete(k);
    },
  };
}

function todayKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

describe("nextEightPm", () => {
  it("returns today 8 PM when called before 8 PM", () => {
    const now = new Date("2026-05-10T14:30:00");
    const target = new Date(nextEightPm(now));
    expect(target.getHours()).toBe(20);
    expect(target.getMinutes()).toBe(0);
    expect(target.getDate()).toBe(now.getDate());
    expect(target.getMonth()).toBe(now.getMonth());
  });

  it("returns tomorrow 8 PM when called after 8 PM", () => {
    const now = new Date("2026-05-10T21:00:00");
    const target = new Date(nextEightPm(now));
    expect(target.getHours()).toBe(20);
    expect(target.getDate()).toBe(now.getDate() + 1);
  });

  it("returns tomorrow 8 PM when called exactly at 8 PM (target <= now is strict)", () => {
    const now = new Date("2026-05-10T20:00:00");
    const target = new Date(nextEightPm(now));
    // Implementation uses target <= now → exactly-at-8 means we wait 24h
    // rather than firing 0ms later.
    expect(target.getDate()).toBe(now.getDate() + 1);
  });
});

describe("nextSummaryTime", () => {
  it("honors a custom HH:MM and rolls to tomorrow when already past", () => {
    const now = new Date("2026-05-10T07:00:00");
    const t = new Date(nextSummaryTime(now, "06:30"));
    // 06:30 already passed today → tomorrow at 06:30.
    expect(t.getHours()).toBe(6);
    expect(t.getMinutes()).toBe(30);
    expect(t.getDate()).toBe(now.getDate() + 1);
  });

  it("falls back to the default 20:00 when given a malformed string", () => {
    const now = new Date("2026-05-10T14:00:00");
    const t = new Date(nextSummaryTime(now, "garbage"));
    expect(t.getHours()).toBe(20);
    expect(t.getMinutes()).toBe(0);
    expect(t.getDate()).toBe(now.getDate());
  });

  it("nextEightPm delegates to nextSummaryTime(\"20:00\") and stays back-compatible", () => {
    const now = new Date("2026-05-10T14:00:00");
    expect(nextEightPm(now)).toBe(nextSummaryTime(now, "20:00"));
  });
});

describe("runDailySummary", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("skips the API entirely when there are no events for today", async () => {
    // Yesterday's event should NOT count.
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
      .toISOString();
    await storage.set("events", [
      {
        url: "https://twitter.com/",
        page_title: "X",
        classification: "UNPRODUCTIVE",
        timestamp: yesterday,
      },
    ]);

    const api = { summary: vi.fn() };
    const r = await runDailySummary({ storage, api, notifications: null });

    expect(r.skipped).toBe(true);
    expect(r.reason).toBe("no_events");
    expect(api.summary).not.toHaveBeenCalled();
    expect(await storage.get("last_summary")).toBeNull();
  });

  it("calls the API when today has events and writes today's date into last_summary", async () => {
    const today = todayKey();
    // Today event — timestamp must START with today's date for the
    // service worker's prefix-match filter to include it.
    await storage.set("events", [
      {
        url: "https://twitter.com/x",
        page_title: "X",
        classification: "UNPRODUCTIVE",
        timestamp: `${today}T11:30:00.000Z`,
      },
    ]);

    const fakeResp = {
      summary: "P1\n\nP2\n\nP3",
      wins: ["a"],
      gaps: ["b"],
      tomorrow_suggestion: "Block twitter morning",
    };
    const api = { summary: vi.fn().mockResolvedValue(fakeResp) };

    const r = await runDailySummary({ storage, api, notifications: null });

    expect(r.skipped).toBe(false);
    expect(api.summary).toHaveBeenCalledTimes(1);

    const stored = await storage.get("last_summary");
    expect(stored.date).toBe(today);
    expect(stored.summary).toBe("P1\n\nP2\n\nP3");
    expect(stored.wins).toEqual(["a"]);
    expect(stored.tomorrow_suggestion).toBe("Block twitter morning");
  });

  it("returns skipped reason 'api_error' (and writes nothing) when /summary fails", async () => {
    const today = todayKey();
    await storage.set("events", [
      {
        url: "https://twitter.com/",
        page_title: "X",
        classification: "UNPRODUCTIVE",
        timestamp: `${today}T11:30:00.000Z`,
      },
    ]);
    const api = {
      summary: vi.fn().mockRejectedValue(new Error("boom")),
    };
    const r = await runDailySummary({ storage, api, notifications: null });
    expect(r.skipped).toBe(true);
    expect(r.reason).toBe("api_error");
    expect(await storage.get("last_summary")).toBeNull();
  });
});
