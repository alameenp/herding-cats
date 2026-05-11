import { beforeEach, describe, expect, it } from "vitest";

import {
  EMPTY_BUCKET,
  getLastNDaysCategoryMinutes,
  getTodayCategoryMinutes,
  shouldShowPeriodEmpty,
  shouldShowTodayEmpty,
  totalMinutes,
} from "../lib/stats.js";
import { timeLogKey } from "../lib/focus-tracker.js";
import { Storage } from "../lib/storage.js";

// In-memory storage shim — same pattern the rest of the suite uses.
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

describe("getTodayCategoryMinutes", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("returns the all-zero bucket when storage is empty", async () => {
    const r = await getTodayCategoryMinutes(storage, { now: () => T_MAY_10_NOON });
    expect(r).toEqual({
      productive: 0,
      neutral: 0,
      unproductive: 0,
      essential: 0,
    });
  });

  it("returns today's bucket when present", async () => {
    await storage.set(timeLogKey("2026-05-10"), {
      productive: 30,
      unproductive: 12.5,
    });
    const r = await getTodayCategoryMinutes(storage, { now: () => T_MAY_10_NOON });
    expect(r.productive).toBe(30);
    expect(r.unproductive).toBe(12.5);
    // Missing fields stay at zero rather than become undefined.
    expect(r.neutral).toBe(0);
    expect(r.essential).toBe(0);
  });

  it("coerces string-typed numbers (defensive against hand-edited storage)", async () => {
    await storage.set(timeLogKey("2026-05-10"), {
      productive: "15",
      neutral: "2.5",
    });
    const r = await getTodayCategoryMinutes(storage, { now: () => T_MAY_10_NOON });
    expect(r.productive).toBe(15);
    expect(r.neutral).toBe(2.5);
  });
});

describe("getLastNDaysCategoryMinutes", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("returns n entries oldest-first; today is at the last index", async () => {
    await storage.set(timeLogKey("2026-05-10"), { productive: 10 });
    await storage.set(timeLogKey("2026-05-08"), { unproductive: 5 });

    const r = await getLastNDaysCategoryMinutes(storage, 5, { now: () => T_MAY_10_NOON });
    expect(r).toHaveLength(5);
    // 2026-05-10 is the 5th day in [06, 07, 08, 09, 10]; oldest-first.
    expect(r[0].date).toBe("2026-05-06");
    expect(r[4].date).toBe("2026-05-10");
    expect(r[4].productive).toBe(10);
    expect(r[2].date).toBe("2026-05-08");
    expect(r[2].unproductive).toBe(5);
  });

  it("missing days appear as zero-buckets, not gaps", async () => {
    const r = await getLastNDaysCategoryMinutes(storage, 3, { now: () => T_MAY_10_NOON });
    expect(r).toHaveLength(3);
    for (const d of r) {
      expect(d.productive).toBe(0);
      expect(d.neutral).toBe(0);
      expect(d.unproductive).toBe(0);
      expect(d.essential).toBe(0);
    }
  });

  it("returns [] for invalid n (zero, negative, non-integer)", async () => {
    expect(await getLastNDaysCategoryMinutes(storage, 0)).toEqual([]);
    expect(await getLastNDaysCategoryMinutes(storage, -3)).toEqual([]);
    expect(await getLastNDaysCategoryMinutes(storage, 1.5)).toEqual([]);
  });
});

describe("shouldShowTodayEmpty (donut overlay gate)", () => {
  it("is true when the bucket sums to zero", () => {
    expect(shouldShowTodayEmpty({ ...EMPTY_BUCKET })).toBe(true);
  });

  it("is false as soon as any single category has > 0 minutes", () => {
    expect(shouldShowTodayEmpty({ ...EMPTY_BUCKET, productive: 1 })).toBe(false);
    expect(shouldShowTodayEmpty({ ...EMPTY_BUCKET, neutral: 0.5 })).toBe(false);
    expect(shouldShowTodayEmpty({ ...EMPTY_BUCKET, unproductive: 12 })).toBe(false);
    expect(shouldShowTodayEmpty({ ...EMPTY_BUCKET, essential: 4 })).toBe(false);
  });

  it("treats null / non-object input as empty rather than throwing", () => {
    expect(shouldShowTodayEmpty(null)).toBe(true);
    expect(shouldShowTodayEmpty(undefined)).toBe(true);
    expect(shouldShowTodayEmpty("not a bucket")).toBe(true);
  });
});

describe("shouldShowPeriodEmpty (bar overlay gate)", () => {
  it("is true when every day in the period has all-zero buckets", () => {
    const days = [
      { date: "2026-05-09", ...EMPTY_BUCKET },
      { date: "2026-05-10", ...EMPTY_BUCKET },
    ];
    expect(shouldShowPeriodEmpty(days)).toBe(true);
  });

  it("is false as soon as a single day has any minutes", () => {
    const days = [
      { date: "2026-05-09", ...EMPTY_BUCKET },
      { date: "2026-05-10", ...EMPTY_BUCKET, unproductive: 0.5 },
    ];
    expect(shouldShowPeriodEmpty(days)).toBe(false);
  });

  it("is true for an empty array (defensive)", () => {
    expect(shouldShowPeriodEmpty([])).toBe(true);
    expect(shouldShowPeriodEmpty(null)).toBe(true);
  });
});

describe("totalMinutes", () => {
  it("sums all four buckets", () => {
    expect(totalMinutes({ productive: 10, neutral: 2, unproductive: 5, essential: 1 })).toBe(18);
  });

  it("treats missing or string fields as zero", () => {
    expect(totalMinutes({})).toBe(0);
    expect(totalMinutes({ productive: "15", neutral: "0.5" })).toBe(15.5);
  });

  it("EMPTY_BUCKET sums to 0 and is frozen", () => {
    expect(totalMinutes(EMPTY_BUCKET)).toBe(0);
    expect(Object.isFrozen(EMPTY_BUCKET)).toBe(true);
  });
});
