import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FOCUS_BREAK_SUGGESTION_MIN,
  FOCUS_CELEBRATION_THRESHOLD_MIN,
} from "../lib/config.js";
import {
  _resetForTests,
  endSession,
  focusLogKey,
  getActiveSession,
  getTodaysFocus,
  goalHash,
  maybeFireBreakSuggestion,
  maybeFireCelebration,
  notificationLogKey,
  startSession,
  todayKey,
} from "../lib/focus-tracker.js";
import { Storage } from "../lib/storage.js";

// Same in-memory storage fake the other tests use. Local copy so this
// test file doesn't reach across the test boundary.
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

function fakeNotifications() {
  return {
    create: vi.fn(async () => undefined),
  };
}

// Fixed clock for tests where day-rollover matters.
const T_MAY_10_NOON = new Date("2026-05-10T12:00:00").getTime();
const ONE_MINUTE = 60_000;

describe("focus-tracker pure helpers", () => {
  it("todayKey is YYYY-MM-DD in local time", () => {
    expect(todayKey(T_MAY_10_NOON)).toBe("2026-05-10");
  });

  it("goalHash is stable for the same input", () => {
    expect(goalHash("Finish midterm")).toBe(goalHash("Finish midterm"));
    expect(goalHash("Finish midterm")).not.toBe(goalHash("Different goal"));
  });
});

describe("startSession / endSession", () => {
  let storage;
  beforeEach(() => {
    _resetForTests();
    storage = new Storage(fakeChromeStorage());
  });
  afterEach(() => {
    _resetForTests();
  });

  it("accumulates minutes when classification is PRODUCTIVE with a matched_goal", async () => {
    startSession(1, "PRODUCTIVE", "Finish midterm", { now: () => T_MAY_10_NOON });
    const ended = await endSession(storage, {
      now: () => T_MAY_10_NOON + 6 * ONE_MINUTE,
    });

    expect(ended.goal).toBe("Finish midterm");
    expect(ended.minutes).toBeCloseTo(6, 5);
    expect(ended.before).toBe(0);
    expect(ended.after).toBeCloseTo(6, 5);

    const focus = await getTodaysFocus(storage, { now: () => T_MAY_10_NOON });
    expect(focus["Finish midterm"]).toBeCloseTo(6, 5);
    // The active session is cleared on end.
    expect(getActiveSession()).toBeNull();
  });

  it("UNPRODUCTIVE / NEUTRAL / ESSENTIAL classifications end the session but credit no time", async () => {
    for (const cls of ["UNPRODUCTIVE", "NEUTRAL", "ESSENTIAL"]) {
      startSession(1, cls, "Finish midterm", { now: () => T_MAY_10_NOON });
      const ended = await endSession(storage, {
        now: () => T_MAY_10_NOON + 30 * ONE_MINUTE,
      });
      expect(ended.goal).toBeNull();
      expect(ended.minutes).toBe(0);
    }
    const focus = await getTodaysFocus(storage, { now: () => T_MAY_10_NOON });
    expect(focus).toEqual({});
  });

  it("PRODUCTIVE with no matched_goal does not credit (can't attribute)", async () => {
    startSession(1, "PRODUCTIVE", null, { now: () => T_MAY_10_NOON });
    const ended = await endSession(storage, {
      now: () => T_MAY_10_NOON + 10 * ONE_MINUTE,
    });
    expect(ended.goal).toBeNull();
    expect(ended.minutes).toBe(0);
  });

  it("endSession with no active session is a no-op", async () => {
    const ended = await endSession(storage);
    expect(ended).toEqual({ goal: null, minutes: 0 });
  });

  it("two sessions in the same day on the same goal accumulate", async () => {
    startSession(1, "PRODUCTIVE", "Finish midterm", { now: () => T_MAY_10_NOON });
    await endSession(storage, { now: () => T_MAY_10_NOON + 10 * ONE_MINUTE });

    startSession(1, "PRODUCTIVE", "Finish midterm", {
      now: () => T_MAY_10_NOON + 30 * ONE_MINUTE,
    });
    const ended = await endSession(storage, {
      now: () => T_MAY_10_NOON + 45 * ONE_MINUTE,
    });
    expect(ended.before).toBeCloseTo(10, 5);
    expect(ended.after).toBeCloseTo(25, 5);
  });
});

describe("day rollover", () => {
  let storage;
  beforeEach(() => {
    _resetForTests();
    storage = new Storage(fakeChromeStorage());
  });
  afterEach(() => {
    _resetForTests();
  });

  it("a session that ends on a different local day writes to that day's key", async () => {
    const start = T_MAY_10_NOON;
    const nextDayNoon = new Date("2026-05-11T12:00:00").getTime();

    startSession(1, "PRODUCTIVE", "Finish midterm", { now: () => start });
    await endSession(storage, { now: () => nextDayNoon });

    // Today's (the 10th) log should be empty; the 11th got the credit
    // because the *end* timestamp is what dateKey is derived from.
    const may10 = await storage.get(focusLogKey("2026-05-10"));
    const may11 = await storage.get(focusLogKey("2026-05-11"));
    // Storage.get returns null (its `def` param) for missing keys, not undefined.
    expect(may10).toBeNull();
    expect(may11["Finish midterm"]).toBeGreaterThan(0);
  });
});

describe("threshold-crossing notifications", () => {
  let storage;
  beforeEach(() => {
    _resetForTests();
    storage = new Storage(fakeChromeStorage());
  });
  afterEach(() => {
    _resetForTests();
  });

  it("first crossing of celebration threshold fires once; second crossing same day does not", async () => {
    const notifications = fakeNotifications();
    const args = {
      goal: "Finish midterm",
      before: FOCUS_CELEBRATION_THRESHOLD_MIN - 5,
      after: FOCUS_CELEBRATION_THRESHOLD_MIN + 5,
      dateKey: "2026-05-10",
    };

    expect(await maybeFireCelebration(storage, args, { notifications })).toBe(true);
    expect(notifications.create).toHaveBeenCalledTimes(1);

    // Replay the same crossing — dedupe blocks the second fire.
    expect(await maybeFireCelebration(storage, args, { notifications })).toBe(false);
    expect(notifications.create).toHaveBeenCalledTimes(1);

    // Storage records the dedupe under notification_log_<date>.
    const log = await storage.get(notificationLogKey("2026-05-10"));
    expect(log[`celebration_${goalHash("Finish midterm")}`]).toBe(true);
  });

  it("does not fire if the threshold wasn't actually crossed", async () => {
    const notifications = fakeNotifications();
    // before and after both already past the threshold — no crossing.
    const args = {
      goal: "Finish midterm",
      before: FOCUS_CELEBRATION_THRESHOLD_MIN + 1,
      after: FOCUS_CELEBRATION_THRESHOLD_MIN + 5,
      dateKey: "2026-05-10",
    };
    expect(await maybeFireCelebration(storage, args, { notifications })).toBe(false);
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it("break suggestion has its own dedupe slot — celebration firing earlier doesn't block it", async () => {
    const notifications = fakeNotifications();
    // Celebrate first.
    await maybeFireCelebration(
      storage,
      {
        goal: "Finish midterm",
        before: 0,
        after: FOCUS_CELEBRATION_THRESHOLD_MIN,
        dateKey: "2026-05-10",
      },
      { notifications },
    );
    expect(notifications.create).toHaveBeenCalledTimes(1);

    // Hours later, cross the break threshold. Different storage key, so it fires.
    const fired = await maybeFireBreakSuggestion(
      storage,
      {
        goal: "Finish midterm",
        before: FOCUS_BREAK_SUGGESTION_MIN - 5,
        after: FOCUS_BREAK_SUGGESTION_MIN + 5,
        dateKey: "2026-05-10",
      },
      { notifications },
    );
    expect(fired).toBe(true);
    expect(notifications.create).toHaveBeenCalledTimes(2);
  });
});
