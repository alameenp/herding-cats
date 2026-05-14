import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FOCUS_BREAK_SUGGESTION_MIN,
  FOCUS_CELEBRATION_THRESHOLD_MIN,
} from "../lib/config.js";
import {
  _resetForTests,
  categoryForClassification,
  endSession,
  focusLogKey,
  getActiveSession,
  getTodaysFocus,
  goalHash,
  maybeFireBreakSuggestion,
  maybeFireCelebration,
  notificationLogKey,
  startSession,
  timeLogKey,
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

describe("time_log_<date> writes (drives the dashboard pie + bar)", () => {
  let storage;
  beforeEach(() => {
    _resetForTests();
    storage = new Storage(fakeChromeStorage());
  });
  afterEach(() => {
    _resetForTests();
  });

  it("PRODUCTIVE session writes both focus_log and time_log under productive", async () => {
    startSession(1, "PRODUCTIVE", "Finish midterm", { now: () => T_MAY_10_NOON });
    await endSession(storage, { now: () => T_MAY_10_NOON + 8 * ONE_MINUTE });

    const tlog = await storage.get(timeLogKey("2026-05-10"));
    expect(tlog.productive).toBeCloseTo(8, 5);
    expect(tlog.unproductive || 0).toBe(0);
  });

  it("UNPRODUCTIVE / NEUTRAL / ESSENTIAL still bump time_log even though focus_log stays empty", async () => {
    const cases = [
      ["UNPRODUCTIVE", "unproductive"],
      ["NEUTRAL", "neutral"],
      ["ESSENTIAL", "essential"],
    ];
    for (const [cls, bucket] of cases) {
      startSession(1, cls, null, { now: () => T_MAY_10_NOON });
      await endSession(storage, { now: () => T_MAY_10_NOON + 3 * ONE_MINUTE });
      const tlog = await storage.get(timeLogKey("2026-05-10"));
      expect(tlog[bucket]).toBeGreaterThan(0);
    }
    // focus_log only ever holds PRODUCTIVE+matched_goal credit.
    const flog = await storage.get(focusLogKey("2026-05-10"));
    expect(flog).toBeNull();
  });

  it("categoryForClassification maps known + unknown verdicts safely", () => {
    expect(categoryForClassification("PRODUCTIVE")).toBe("productive");
    expect(categoryForClassification("UNPRODUCTIVE")).toBe("unproductive");
    expect(categoryForClassification("ESSENTIAL")).toBe("essential");
    expect(categoryForClassification("NEUTRAL")).toBe("neutral");
    // Unknown verdicts default to neutral so minutes don't get dropped
    // if the backend ships a new label before the client knows about it.
    expect(categoryForClassification("MYSTERY")).toBe("neutral");
    expect(categoryForClassification(null)).toBe("neutral");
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

describe("threshold-crossing notifications (total-productive basis)", () => {
  let storage;
  beforeEach(() => {
    _resetForTests();
    storage = new Storage(fakeChromeStorage());
  });
  afterEach(() => {
    _resetForTests();
  });

  // Convenience constructor: the new celebration / break logic threshold-
  // checks against TOTAL daily productive minutes (the time_log productive
  // bucket), not per-goal minutes. Tests express crossings in those terms.
  const crossing = (beforeT, afterT, dateKey = "2026-05-10") => ({
    beforeTotalProductive: beforeT,
    afterTotalProductive: afterT,
    dateKey,
  });

  it("first crossing of celebration threshold fires once; second crossing same day does not", async () => {
    const notifications = fakeNotifications();
    const args = crossing(
      FOCUS_CELEBRATION_THRESHOLD_MIN - 5,
      FOCUS_CELEBRATION_THRESHOLD_MIN + 5,
    );

    expect(await maybeFireCelebration(storage, args, { notifications })).toBe(true);
    expect(notifications.create).toHaveBeenCalledTimes(1);

    // Replay the same crossing — dedupe blocks the second fire.
    expect(await maybeFireCelebration(storage, args, { notifications })).toBe(false);
    expect(notifications.create).toHaveBeenCalledTimes(1);

    // Dedupe lives under notification_log_<date>.celebration_total (NOT
    // suffixed by a goalHash anymore — see the focus-tracker module docs
    // for the migration rationale).
    const log = await storage.get(notificationLogKey("2026-05-10"));
    expect(log.celebration_total).toBe(true);
  });

  it("does not fire if the threshold wasn't actually crossed", async () => {
    const notifications = fakeNotifications();
    // before and after both already past the threshold — no crossing.
    const args = crossing(
      FOCUS_CELEBRATION_THRESHOLD_MIN + 1,
      FOCUS_CELEBRATION_THRESHOLD_MIN + 5,
    );
    expect(await maybeFireCelebration(storage, args, { notifications })).toBe(false);
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it("break suggestion has its own dedupe slot — celebration firing earlier doesn't block it", async () => {
    const notifications = fakeNotifications();
    // Celebrate first.
    await maybeFireCelebration(
      storage,
      crossing(0, FOCUS_CELEBRATION_THRESHOLD_MIN),
      { notifications },
    );
    expect(notifications.create).toHaveBeenCalledTimes(1);

    // Hours later, cross the break threshold. Different dedupe key
    // (`break_total` vs `celebration_total`), so it fires.
    const fired = await maybeFireBreakSuggestion(
      storage,
      crossing(
        FOCUS_BREAK_SUGGESTION_MIN - 5,
        FOCUS_BREAK_SUGGESTION_MIN + 5,
      ),
      { notifications },
    );
    expect(fired).toBe(true);
    expect(notifications.create).toHaveBeenCalledTimes(2);
  });

  // -------------------------------------------------------------------
  // New cases pinning the total-vs-per-goal semantics. These are the
  // scenarios the old per-goal logic missed entirely — the whole reason
  // for the refactor.
  // -------------------------------------------------------------------

  it("aggregates across multiple goals — 10 + 10 + 8 = 28 fires once", async () => {
    const notifications = fakeNotifications();
    // Three productive sessions on three different goals, none of which
    // would individually cross the per-goal threshold. After the third,
    // the running productive total is 28 — celebration fires.
    expect(
      await maybeFireCelebration(storage, crossing(0, 10), { notifications }),
    ).toBe(false);
    expect(
      await maybeFireCelebration(storage, crossing(10, 20), { notifications }),
    ).toBe(false);
    expect(
      await maybeFireCelebration(storage, crossing(20, 28), { notifications }),
    ).toBe(true);
    expect(notifications.create).toHaveBeenCalledTimes(1);
  });

  it("only PRODUCTIVE minutes contribute — NEUTRAL time between productives is ignored", async () => {
    const notifications = fakeNotifications();
    // 10 productive → +20 neutral interleaved → 10 more productive.
    // The neutral minutes never move the productive bucket, so by the
    // second productive crossing the total is 20 (below threshold).
    expect(
      await maybeFireCelebration(storage, crossing(0, 10), { notifications }),
    ).toBe(false);
    expect(
      await maybeFireCelebration(storage, crossing(10, 20), { notifications }),
    ).toBe(false);
    expect(notifications.create).not.toHaveBeenCalled();

    // Another 6 productive lands us at 26 — now we cross.
    expect(
      await maybeFireCelebration(storage, crossing(20, 26), { notifications }),
    ).toBe(true);
    expect(notifications.create).toHaveBeenCalledTimes(1);
  });

  it("fires at most once per day even when productive minutes keep climbing", async () => {
    const notifications = fakeNotifications();
    // Cross at 25.
    expect(
      await maybeFireCelebration(
        storage,
        crossing(20, FOCUS_CELEBRATION_THRESHOLD_MIN),
        { notifications },
      ),
    ).toBe(true);
    // 25 → 50, 50 → 75, 75 → 100. None re-fire.
    for (const [b, a] of [[25, 50], [50, 75], [75, 100]]) {
      expect(
        await maybeFireCelebration(storage, crossing(b, a), { notifications }),
      ).toBe(false);
    }
    expect(notifications.create).toHaveBeenCalledTimes(1);
  });

  it("a new dateKey clears the dedupe — yesterday's flag does not block today", async () => {
    const notifications = fakeNotifications();
    // Yesterday: fire.
    expect(
      await maybeFireCelebration(
        storage,
        crossing(0, FOCUS_CELEBRATION_THRESHOLD_MIN, "2026-05-09"),
        { notifications },
      ),
    ).toBe(true);
    // Today: same crossing, different dateKey → fires again.
    expect(
      await maybeFireCelebration(
        storage,
        crossing(0, FOCUS_CELEBRATION_THRESHOLD_MIN, "2026-05-10"),
        { notifications },
      ),
    ).toBe(true);
    expect(notifications.create).toHaveBeenCalledTimes(2);
  });

  it("notification message reads 'productive work today', not a specific goal", async () => {
    const notifications = fakeNotifications();
    await maybeFireCelebration(
      storage,
      crossing(0, FOCUS_CELEBRATION_THRESHOLD_MIN),
      { notifications },
    );
    const [, opts] = notifications.create.mock.calls[0];
    expect(opts.message).toMatch(/productive work today/i);
    expect(opts.message).toContain(String(FOCUS_CELEBRATION_THRESHOLD_MIN));
    // Old copy named a specific goal; the new copy must not.
    expect(opts.message).not.toMatch(/focused on "/);
  });

  it("notification id is per-day, not per-goal — chrome dedupes correctly across goals", async () => {
    const notifications = fakeNotifications();
    await maybeFireCelebration(
      storage,
      crossing(0, FOCUS_CELEBRATION_THRESHOLD_MIN),
      { notifications },
    );
    const [id] = notifications.create.mock.calls[0];
    expect(id).toBe("celebration-total-2026-05-10");
  });

  it("break suggestion threshold-crosses on totals too", async () => {
    const notifications = fakeNotifications();
    expect(
      await maybeFireBreakSuggestion(
        storage,
        crossing(
          FOCUS_BREAK_SUGGESTION_MIN - 1,
          FOCUS_BREAK_SUGGESTION_MIN,
        ),
        { notifications },
      ),
    ).toBe(true);
    // Dedupe under `break_total`, not `break_<goalHash>`.
    const log = await storage.get(notificationLogKey("2026-05-10"));
    expect(log.break_total).toBe(true);
  });
});
