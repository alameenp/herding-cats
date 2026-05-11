import { beforeEach, describe, expect, it, vi } from "vitest";

import { SUMMARY_QUOTA_PER_DAY } from "../lib/config.js";
import { Storage, summaryQuotaKey } from "../lib/storage.js";
import { runDailySummary } from "../service_worker.js";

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

const T_MAY_10_NOON = new Date("2026-05-10T12:00:00").getTime();
const T_MAY_11_NOON = new Date("2026-05-11T12:00:00").getTime();

describe("Storage summary-quota helpers", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("getSummaryQuota returns zeros for an empty day", async () => {
    const q = await storage.getSummaryQuota({ now: () => T_MAY_10_NOON });
    expect(q).toEqual({ used: 0, manual: 0, auto: 0 });
  });

  it("canManuallySummarize is true on an empty day and tracks the quota", async () => {
    expect(
      await storage.canManuallySummarize({ now: () => T_MAY_10_NOON }),
    ).toBe(true);

    for (let i = 0; i < SUMMARY_QUOTA_PER_DAY; i++) {
      await storage.incrementSummaryQuota("manual", { now: () => T_MAY_10_NOON });
    }
    expect(
      await storage.canManuallySummarize({ now: () => T_MAY_10_NOON }),
    ).toBe(false);
  });

  it("auto increments are kept in a separate counter from manual", async () => {
    await storage.incrementSummaryQuota("manual", { now: () => T_MAY_10_NOON });
    await storage.incrementSummaryQuota("auto", { now: () => T_MAY_10_NOON });
    const q = await storage.getSummaryQuota({ now: () => T_MAY_10_NOON });
    expect(q.manual).toBe(1);
    expect(q.auto).toBe(1);
    expect(q.used).toBe(2);
  });

  it("day rollover (different date key) resets the quota", async () => {
    for (let i = 0; i < SUMMARY_QUOTA_PER_DAY; i++) {
      await storage.incrementSummaryQuota("manual", { now: () => T_MAY_10_NOON });
    }
    expect(
      await storage.canManuallySummarize({ now: () => T_MAY_10_NOON }),
    ).toBe(false);
    // Tomorrow → fresh slate.
    expect(
      await storage.canManuallySummarize({ now: () => T_MAY_11_NOON }),
    ).toBe(true);
    // The yesterday key still exists; we just don't read from it.
    const yesterday = await storage.get(summaryQuotaKey("2026-05-10"));
    expect(yesterday.manual).toBe(SUMMARY_QUOTA_PER_DAY);
  });

  it("unknown source bumps `used` but no per-source counter", async () => {
    await storage.incrementSummaryQuota("???", { now: () => T_MAY_10_NOON });
    const q = await storage.getSummaryQuota({ now: () => T_MAY_10_NOON });
    expect(q.used).toBe(1);
    expect(q.manual).toBe(0);
    expect(q.auto).toBe(0);
  });

  it("getAutoSummaryTime falls back to the default for empty/malformed values", async () => {
    expect(await storage.getAutoSummaryTime()).toBe("20:00");
    await storage.setSettings({ autoSummaryTime: "not a time" });
    expect(await storage.getAutoSummaryTime()).toBe("20:00");
    await storage.setSettings({ autoSummaryTime: "07:30" });
    expect(await storage.getAutoSummaryTime()).toBe("07:30");
  });
});

// --------------------------------------------------------------------- //
// runDailySummary auto-fire defenses — both belong here because they    //
// only matter in the "auto path" branch the quota helpers gate.         //
// --------------------------------------------------------------------- //

describe("runDailySummary auto-fire skip rules", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("auto skips when the user already manually summarized today", async () => {
    // Simulate a manual run earlier today.
    await storage.set("last_summary", { date: "2026-05-10", summary: "..." });
    // Also some events so the no_events guard wouldn't otherwise skip.
    await storage.set("events", [
      {
        url: "https://x/",
        page_title: "x",
        classification: "PRODUCTIVE",
        timestamp: "2026-05-10T11:00:00Z",
      },
    ]);

    const api = { summary: vi.fn() };
    const r = await runDailySummary({
      storage,
      api,
      notifications: null,
      source: "auto",
      now: () => T_MAY_10_NOON,
    });

    expect(r).toEqual({
      skipped: true,
      reason: "already_summarized_today",
    });
    expect(api.summary).not.toHaveBeenCalled();
  });

  it("auto skips when an auto run already fired today (alarm dup defense)", async () => {
    // Prior auto run bumped the auto counter, but last_summary got
    // wiped manually. Defense-in-depth: still skip.
    await storage.incrementSummaryQuota("auto", { now: () => T_MAY_10_NOON });
    await storage.set("events", [
      {
        url: "https://x/",
        page_title: "x",
        classification: "PRODUCTIVE",
        timestamp: "2026-05-10T11:00:00Z",
      },
    ]);

    const api = { summary: vi.fn() };
    const r = await runDailySummary({
      storage,
      api,
      notifications: null,
      source: "auto",
      now: () => T_MAY_10_NOON,
    });

    expect(r).toEqual({
      skipped: true,
      reason: "auto_already_fired_today",
    });
    expect(api.summary).not.toHaveBeenCalled();
  });

  it("manual path bypasses the auto defenses (user explicitly asked)", async () => {
    // last_summary already exists (e.g., earlier manual run today) — the
    // *manual* path should still let the second invocation through; the
    // SUMMARY_QUOTA_PER_DAY cap is enforced at the call site by
    // canManuallySummarize, not by runDailySummary.
    await storage.set("last_summary", { date: "2026-05-10", summary: "..." });
    await storage.set("events", [
      {
        url: "https://x/",
        page_title: "x",
        classification: "PRODUCTIVE",
        timestamp: "2026-05-10T11:00:00Z",
      },
    ]);

    const api = {
      summary: vi.fn().mockResolvedValue({
        summary: "fresh",
        wins: [],
        gaps: [],
        tomorrow_suggestion: null,
      }),
    };
    const r = await runDailySummary({
      storage,
      api,
      notifications: null,
      source: "manual",
      now: () => T_MAY_10_NOON,
    });
    expect(r.skipped).toBe(false);
    expect(api.summary).toHaveBeenCalledTimes(1);

    // Manual increments only the manual counter.
    const q = await storage.getSummaryQuota({ now: () => T_MAY_10_NOON });
    expect(q.manual).toBe(1);
    expect(q.auto).toBe(0);
  });

  it("a successful run bumps the source's quota counter", async () => {
    await storage.set("events", [
      {
        url: "https://x/",
        page_title: "x",
        classification: "PRODUCTIVE",
        timestamp: "2026-05-10T11:00:00Z",
      },
    ]);
    const api = {
      summary: vi.fn().mockResolvedValue({
        summary: "ok",
        wins: [],
        gaps: [],
        tomorrow_suggestion: null,
      }),
    };
    const r = await runDailySummary({
      storage,
      api,
      notifications: null,
      source: "auto",
      now: () => T_MAY_10_NOON,
    });
    expect(r.skipped).toBe(false);
    const q = await storage.getSummaryQuota({ now: () => T_MAY_10_NOON });
    expect(q.auto).toBe(1);
    expect(q.manual).toBe(0);
  });

  it("a failed run does NOT bump the quota counter", async () => {
    await storage.set("events", [
      {
        url: "https://x/",
        page_title: "x",
        classification: "PRODUCTIVE",
        timestamp: "2026-05-10T11:00:00Z",
      },
    ]);
    const api = {
      summary: vi.fn().mockRejectedValue(new Error("nope")),
    };
    const r = await runDailySummary({
      storage,
      api,
      notifications: null,
      source: "manual",
      now: () => T_MAY_10_NOON,
    });
    expect(r.skipped).toBe(true);
    expect(r.reason).toBe("api_error");
    const q = await storage.getSummaryQuota({ now: () => T_MAY_10_NOON });
    expect(q.manual).toBe(0);
  });
});
