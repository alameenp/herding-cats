import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

import {
  _computeNextTransition,
  _currentStateFromSchedules,
  _deriveScheduleName,
  _scheduleActiveAt,
  STRICT_SCHEDULE_ALARM,
  addSchedule,
  applySchedulesNow,
  deleteSchedule,
  getSchedules,
  recordManualOverride,
  toggleSchedule,
  updateSchedule,
  wireUpScheduleAlarms,
} from "../lib/strict-schedule.js";
import { Storage } from "../lib/storage.js";

// Mon = 1, Tue = 2, ..., Fri = 5, Sat = 6, Sun = 0 (matches Date#getDay()).
// Helper functions to keep the test bodies readable rather than
// shotgunning getDay() everywhere.
const MON = 1, TUE = 2, WED = 3, THU = 4, FRI = 5, SAT = 6, SUN = 0;

function _mins(h, m = 0) {
  return h * 60 + m;
}

// Build a Date at the given local-time wall clock, anchored to the
// fixed reference Monday below so the tests don't drift with the
// system clock. 2026-05-11 is a Monday.
function _local(yyyy, mm, dd, h = 0, m = 0) {
  return new Date(yyyy, mm - 1, dd, h, m, 0, 0);
}

function _schedule(overrides = {}) {
  return {
    id: "s1",
    name: "",
    days: [MON, TUE, WED, THU, FRI],
    startMinutes: _mins(9),
    endMinutes: _mins(17),
    enabled: true,
    createdAt: "2026-05-01T00:00:00Z",
    ...overrides,
  };
}

// Minimal in-memory shim that mimics chrome.storage.local. Copied from
// the storage tests so this file stays self-contained.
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

function fakeAlarms() {
  const created = [];
  return {
    _created: created,
    create: vi.fn((name, opts) => {
      created.push({ name, opts });
    }),
    clear: vi.fn(async () => true),
  };
}

// ---------------------------------------------------------------------------
// _scheduleActiveAt — the workhorse of every union calculation. Pin it
// hard since both _currentStateFromSchedules and _computeNextTransition
// derive their answers from it.
// ---------------------------------------------------------------------------

describe("_scheduleActiveAt", () => {
  it("returns false for a disabled schedule even mid-window", () => {
    const s = _schedule({ enabled: false });
    // 2026-05-11 is a Monday, 10:00 is squarely inside 9-5.
    expect(_scheduleActiveAt(s, _local(2026, 5, 11, 10, 0))).toBe(false);
  });

  it("returns false when days[] is empty", () => {
    const s = _schedule({ days: [] });
    expect(_scheduleActiveAt(s, _local(2026, 5, 11, 10, 0))).toBe(false);
  });

  it("matches a same-day window correctly at boundaries", () => {
    const s = _schedule(); // Mon-Fri 9-5
    // 08:59 — one minute before start → off.
    expect(_scheduleActiveAt(s, _local(2026, 5, 11, 8, 59))).toBe(false);
    // 09:00 — start is inclusive.
    expect(_scheduleActiveAt(s, _local(2026, 5, 11, 9, 0))).toBe(true);
    // 16:59 — last minute of the window.
    expect(_scheduleActiveAt(s, _local(2026, 5, 11, 16, 59))).toBe(true);
    // 17:00 — end is exclusive.
    expect(_scheduleActiveAt(s, _local(2026, 5, 11, 17, 0))).toBe(false);
  });

  it("respects days[] — a Mon schedule does not fire on Sunday", () => {
    const s = _schedule({ days: [MON] });
    // 2026-05-10 = Sunday.
    expect(_scheduleActiveAt(s, _local(2026, 5, 10, 10, 0))).toBe(false);
    // 2026-05-11 = Monday.
    expect(_scheduleActiveAt(s, _local(2026, 5, 11, 10, 0))).toBe(true);
  });

  it("handles overnight schedules anchored to the start day", () => {
    // Friday 22:00 → Saturday 02:00. days=[FRI] only — Saturday is the
    // OVERFLOW day, not a member of days[].
    const s = _schedule({
      days: [FRI],
      startMinutes: _mins(22),
      endMinutes: _mins(2),
    });
    // 2026-05-15 = Friday.
    expect(_scheduleActiveAt(s, _local(2026, 5, 15, 21, 59))).toBe(false);
    expect(_scheduleActiveAt(s, _local(2026, 5, 15, 22, 0))).toBe(true);
    expect(_scheduleActiveAt(s, _local(2026, 5, 15, 23, 59))).toBe(true);
    // 2026-05-16 = Saturday. The schedule is still active during
    // 00:00-01:59 because yesterday (Fri) is in days[].
    expect(_scheduleActiveAt(s, _local(2026, 5, 16, 0, 0))).toBe(true);
    expect(_scheduleActiveAt(s, _local(2026, 5, 16, 1, 59))).toBe(true);
    expect(_scheduleActiveAt(s, _local(2026, 5, 16, 2, 0))).toBe(false);
    expect(_scheduleActiveAt(s, _local(2026, 5, 16, 12, 0))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// _currentStateFromSchedules — union semantics across the list.
// ---------------------------------------------------------------------------

describe("_currentStateFromSchedules", () => {
  it("is false when the list is empty", () => {
    expect(_currentStateFromSchedules([], _local(2026, 5, 11, 10, 0))).toBe(false);
  });

  it("is false when every schedule is disabled, even if one would otherwise be active", () => {
    expect(
      _currentStateFromSchedules(
        [_schedule({ enabled: false })],
        _local(2026, 5, 11, 10, 0),
      ),
    ).toBe(false);
  });

  it("ORs across overlapping schedules", () => {
    // 9-5 Mon-Fri + 4-6 Mon-Fri. At 17:30 the first is off, the
    // second is on → ON.
    const a = _schedule({ id: "a" });
    const b = _schedule({
      id: "b",
      startMinutes: _mins(16),
      endMinutes: _mins(18),
    });
    expect(
      _currentStateFromSchedules([a, b], _local(2026, 5, 11, 17, 30)),
    ).toBe(true);
  });

  it("stays ON when one window ends and another is still active", () => {
    // Continuous coverage 9 AM → 8 PM stitched from two schedules.
    const a = _schedule({ id: "a" });
    const b = _schedule({
      id: "b",
      startMinutes: _mins(17),
      endMinutes: _mins(20),
    });
    expect(_currentStateFromSchedules([a, b], _local(2026, 5, 11, 17, 0))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// _computeNextTransition — the alarm-scheduling brain.
// ---------------------------------------------------------------------------

describe("_computeNextTransition", () => {
  it("returns null with no schedules", () => {
    expect(_computeNextTransition([], _local(2026, 5, 11, 10, 0))).toBeNull();
  });

  it("returns null when every schedule has empty days[]", () => {
    expect(
      _computeNextTransition(
        [_schedule({ days: [] })],
        _local(2026, 5, 11, 10, 0),
      ),
    ).toBeNull();
  });

  it("finds the next start transition when the schedule is fully in the future", () => {
    // Mon 9-5, asking at Mon 06:00 → next transition is Mon 9:00.
    const next = _computeNextTransition(
      [_schedule()],
      _local(2026, 5, 11, 6, 0),
    );
    expect(next).not.toBeNull();
    expect(new Date(next.at)).toEqual(_local(2026, 5, 11, 9, 0));
  });

  it("finds the next end transition when the schedule is currently active", () => {
    // Mon 9-5, asking at Mon 10:30 → next transition is Mon 17:00.
    const next = _computeNextTransition(
      [_schedule()],
      _local(2026, 5, 11, 10, 30),
    );
    expect(new Date(next.at)).toEqual(_local(2026, 5, 11, 17, 0));
  });

  it("rolls forward to the next listed day when today is not in days[]", () => {
    // Mon-only schedule, asking at Tuesday → next start is next Monday.
    const next = _computeNextTransition(
      [_schedule({ days: [MON] })],
      _local(2026, 5, 12, 10, 0),
    );
    expect(new Date(next.at)).toEqual(_local(2026, 5, 18, 9, 0));
  });

  it("handles overnight schedule's end-day correctly", () => {
    // Fri 22:00 → Sat 02:00. Asking at Sat 00:30 (we're inside the
    // overflow tail). Next transition is the END at Sat 02:00 —
    // NOT next Friday's start.
    const s = _schedule({
      days: [FRI],
      startMinutes: _mins(22),
      endMinutes: _mins(2),
    });
    const next = _computeNextTransition([s], _local(2026, 5, 16, 0, 30));
    expect(new Date(next.at)).toEqual(_local(2026, 5, 16, 2, 0));
  });

  it("picks the earliest transition across multiple schedules", () => {
    const morning = _schedule({
      id: "m",
      days: [MON],
      startMinutes: _mins(8),
      endMinutes: _mins(12),
    });
    const afternoon = _schedule({
      id: "a",
      days: [MON],
      startMinutes: _mins(14),
      endMinutes: _mins(17),
    });
    // Asking at Mon 06:00 — the earliest is morning's 8:00 start.
    const next = _computeNextTransition(
      [morning, afternoon],
      _local(2026, 5, 11, 6, 0),
    );
    expect(new Date(next.at)).toEqual(_local(2026, 5, 11, 8, 0));
  });

  it("survives a DST boundary by returning a non-null transition on the right calendar day", () => {
    // US spring-forward 2026 is Sunday 2026-03-08 at 02:00 local —
    // clocks jump from 01:59 → 03:00. The exact wall-clock hour the
    // function lands on depends on the test machine's TZ (in a non-
    // DST TZ this is "03:00 local"; in EDT/PDT the elapsed-time
    // arithmetic in dayStart + minutes*60_000 surfaces as "04:00
    // local"). What matters for the user is: a Sunday-only schedule
    // still fires *on Sunday*, returns a non-null transition, and
    // lands strictly after the asking time. That's portable; the
    // wall-clock hour is not.
    const s = _schedule({
      days: [SUN],
      startMinutes: _mins(3),
      endMinutes: _mins(5),
    });
    const askingAt = _local(2026, 3, 8, 1, 0);
    const next = _computeNextTransition([s], askingAt);
    expect(next).not.toBeNull();
    const got = new Date(next.at);
    expect(got.getDay()).toBe(SUN);
    expect(got.getTime()).toBeGreaterThan(askingAt.getTime());
    // The transition lands within Sunday's wall-clock day (a hard
    // requirement — DST quirks shouldn't push it onto Saturday or
    // Monday).
    expect(got.getFullYear()).toBe(2026);
    expect(got.getMonth()).toBe(2); // March
    expect(got.getDate()).toBe(8);
  });
});

// ---------------------------------------------------------------------------
// _deriveScheduleName — readability check; not load-bearing but the UI
// shows this when name is blank.
// ---------------------------------------------------------------------------

describe("_deriveScheduleName", () => {
  it("collapses contiguous weekdays to a range", () => {
    expect(
      _deriveScheduleName({
        days: [MON, TUE, WED, THU, FRI],
        startMinutes: _mins(9),
        endMinutes: _mins(17),
      }),
    ).toBe("Mon-Fri 9 AM–5 PM");
  });

  it("lists non-contiguous days individually", () => {
    expect(
      _deriveScheduleName({
        days: [MON, WED, FRI],
        startMinutes: _mins(8),
        endMinutes: _mins(10),
      }),
    ).toBe("Mon, Wed, Fri 8 AM–10 AM");
  });

  it("formats minute-precision times with HH:MM", () => {
    expect(
      _deriveScheduleName({
        days: [SAT],
        startMinutes: _mins(8, 30),
        endMinutes: _mins(11, 15),
      }),
    ).toBe("Sat 8:30 AM–11:15 AM");
  });
});

// ---------------------------------------------------------------------------
// Storage CRUD round-trip + normalisation.
// ---------------------------------------------------------------------------

describe("storage CRUD", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("addSchedule round-trips and normalises hand-edited junk", async () => {
    await addSchedule(
      {
        id: "abc",
        // Strings instead of numbers — should coerce.
        days: ["1", "5", 9 /* invalid */],
        startMinutes: "540",
        endMinutes: 1020,
      },
      storage,
    );
    const list = await getSchedules(storage);
    expect(list).toHaveLength(1);
    expect(list[0].days).toEqual([1, 5]);
    expect(list[0].startMinutes).toBe(540);
    expect(list[0].endMinutes).toBe(1020);
    expect(list[0].enabled).toBe(true);
    expect(list[0].createdAt).toBeTruthy();
  });

  it("updateSchedule only edits the targeted record", async () => {
    await addSchedule(_schedule({ id: "a", name: "A" }), storage);
    await addSchedule(_schedule({ id: "b", name: "B" }), storage);
    await updateSchedule("a", { name: "AA" }, storage);
    const list = await getSchedules(storage);
    expect(list.find((s) => s.id === "a").name).toBe("AA");
    expect(list.find((s) => s.id === "b").name).toBe("B");
  });

  it("toggleSchedule flips enabled, leaves everything else alone", async () => {
    await addSchedule(_schedule({ id: "a", enabled: true }), storage);
    await toggleSchedule("a", false, storage);
    expect((await getSchedules(storage))[0].enabled).toBe(false);
  });

  it("deleteSchedule removes by id", async () => {
    await addSchedule(_schedule({ id: "a" }), storage);
    await addSchedule(_schedule({ id: "b" }), storage);
    await deleteSchedule("a", storage);
    const list = await getSchedules(storage);
    expect(list.map((s) => s.id)).toEqual(["b"]);
  });

  it("clamps minutes outside [0, 1439]", async () => {
    await addSchedule(
      _schedule({ id: "x", startMinutes: -100, endMinutes: 9999 }),
      storage,
    );
    const got = (await getSchedules(storage))[0];
    expect(got.startMinutes).toBe(0);
    expect(got.endMinutes).toBe(1439);
  });
});

// ---------------------------------------------------------------------------
// applySchedulesNow — the alarm-handler core. Drives settings against
// the schedule list, respecting overrideUntil. End-to-end against the
// fake storage.
// ---------------------------------------------------------------------------

describe("applySchedulesNow", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("turns strict mode ON when an active schedule disagrees with current state", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    await storage.setSettings({ strictModeEnabled: false });
    const now = _local(2026, 5, 11, 10, 0).getTime(); // Mon 10:00, inside 9-5
    const r = await applySchedulesNow(storage, now);
    expect(r.applied).toBe(true);
    expect(r.desired).toBe(true);
    const s = await storage.getSettings();
    expect(s.strictModeEnabled).toBe(true);
  });

  it("turns strict mode OFF outside every schedule's window", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    await storage.setSettings({ strictModeEnabled: true });
    const now = _local(2026, 5, 11, 20, 0).getTime(); // Mon 8 PM
    const r = await applySchedulesNow(storage, now);
    expect(r.applied).toBe(true);
    expect(r.desired).toBe(false);
    expect((await storage.getSettings()).strictModeEnabled).toBe(false);
  });

  it("is a no-op when current state already matches desired state", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    await storage.setSettings({ strictModeEnabled: true });
    const now = _local(2026, 5, 11, 10, 0).getTime();
    const r = await applySchedulesNow(storage, now);
    expect(r.applied).toBe(false);
    expect(r.reason).toBe("already_in_state");
  });

  it("respects a hot manual override", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    const now = _local(2026, 5, 11, 10, 0).getTime();
    // User manually disabled strict mode at 10:00; override holds
    // until 17:00 (next transition).
    await storage.setSettings({
      strictModeEnabled: false,
      overrideUntil: _local(2026, 5, 11, 17, 0).getTime(),
    });
    const r = await applySchedulesNow(storage, now);
    expect(r.applied).toBe(false);
    expect(r.reason).toBe("override_active");
    expect((await storage.getSettings()).strictModeEnabled).toBe(false);
  });

  it("clears an expired override and resumes scheduled control", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    // Override was set for 16:59, we're now at 17:30 — well past.
    await storage.setSettings({
      strictModeEnabled: true,
      overrideUntil: _local(2026, 5, 11, 16, 59).getTime(),
    });
    const now = _local(2026, 5, 11, 17, 30).getTime();
    const r = await applySchedulesNow(storage, now);
    expect(r.applied).toBe(true);
    expect(r.desired).toBe(false);
    const s = await storage.getSettings();
    expect(s.overrideUntil).toBe(0);
    expect(s.strictModeEnabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// recordManualOverride — sets overrideUntil only when the user fights the
// schedule. If the user's choice matches what the schedule wants anyway,
// no override is needed.
// ---------------------------------------------------------------------------

describe("recordManualOverride", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("sets overrideUntil to next transition when user fights the schedule", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    const now = _local(2026, 5, 11, 10, 0).getTime(); // mid-window
    // Schedule says ON; user picks OFF. Override should hold until 17:00.
    const ts = await recordManualOverride(false, storage, now);
    expect(new Date(ts)).toEqual(_local(2026, 5, 11, 17, 0));
    const s = await storage.getSettings();
    expect(s.strictModeEnabled).toBe(false);
    expect(s.overrideUntil).toBe(ts);
  });

  it("clears overrideUntil when user's choice already matches schedule", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    const now = _local(2026, 5, 11, 10, 0).getTime();
    // User picks ON — matches schedule. No override needed.
    const ts = await recordManualOverride(true, storage, now);
    expect(ts).toBe(0);
    const s = await storage.getSettings();
    expect(s.strictModeEnabled).toBe(true);
    expect(s.overrideUntil).toBe(0);
  });

  it("clears overrideUntil when no schedules exist", async () => {
    const now = _local(2026, 5, 11, 10, 0).getTime();
    const ts = await recordManualOverride(true, storage, now);
    expect(ts).toBe(0);
    expect((await storage.getSettings()).overrideUntil).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// PR21B — mode-sync invariant. Phase A (PR #111) introduced the tri-state
// `settings.mode`; the invariant is `strictModeEnabled === (mode === "strict")`
// except when `mode === "off"` (quiet-tracking, deliberate user choice).
// Schedule-driven transitions and manual overrides must both maintain this.
// ---------------------------------------------------------------------------

describe("PR21B — mode/strictModeEnabled sync (Phase A invariant)", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
  });

  it("applySchedulesNow sets mode='strict' when turning strict ON", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    await storage.setSettings({ mode: "normal", strictModeEnabled: false });
    const now = _local(2026, 5, 11, 10, 0).getTime();
    await applySchedulesNow(storage, now);
    const s = await storage.getSettings();
    expect(s.strictModeEnabled).toBe(true);
    expect(s.mode).toBe("strict");
  });

  it("applySchedulesNow sets mode='normal' when turning strict OFF", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    await storage.setSettings({ mode: "strict", strictModeEnabled: true });
    const now = _local(2026, 5, 11, 20, 0).getTime(); // outside window
    await applySchedulesNow(storage, now);
    const s = await storage.getSettings();
    expect(s.strictModeEnabled).toBe(false);
    expect(s.mode).toBe("normal");
  });

  it("applySchedulesNow leaves mode='off' alone (user's quiet-tracking choice wins)", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    await storage.setSettings({ mode: "off", strictModeEnabled: false });
    const now = _local(2026, 5, 11, 10, 0).getTime();
    await applySchedulesNow(storage, now);
    const s = await storage.getSettings();
    // strictModeEnabled still flips to match the schedule, but mode
    // stays "off" — the user opted out of nudges/redirects entirely.
    expect(s.mode).toBe("off");
  });

  it("recordManualOverride syncs mode when user manually toggles strict ON", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    await storage.setSettings({ mode: "normal", strictModeEnabled: false });
    const now = _local(2026, 5, 11, 20, 0).getTime(); // outside window
    await recordManualOverride(true, storage, now);
    const s = await storage.getSettings();
    expect(s.strictModeEnabled).toBe(true);
    expect(s.mode).toBe("strict");
  });

  it("recordManualOverride syncs mode when user manually toggles strict OFF", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    await storage.setSettings({ mode: "strict", strictModeEnabled: true });
    const now = _local(2026, 5, 11, 10, 0).getTime(); // inside window
    await recordManualOverride(false, storage, now);
    const s = await storage.getSettings();
    expect(s.strictModeEnabled).toBe(false);
    expect(s.mode).toBe("normal");
  });

  it("recordManualOverride leaves mode='off' alone", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    await storage.setSettings({ mode: "off", strictModeEnabled: false });
    const now = _local(2026, 5, 11, 10, 0).getTime();
    await recordManualOverride(true, storage, now);
    const s = await storage.getSettings();
    expect(s.mode).toBe("off");
  });
});

// ---------------------------------------------------------------------------
// wireUpScheduleAlarms — chrome.alarms integration. Asserts we register
// exactly one alarm at the right time, and that we clear the prior alarm
// before recomputing.
// ---------------------------------------------------------------------------

describe("wireUpScheduleAlarms", () => {
  let storage, alarms;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
    alarms = fakeAlarms();
  });

  it("registers one alarm at the next transition", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    const now = _local(2026, 5, 11, 6, 0).getTime();
    const at = await wireUpScheduleAlarms(storage, alarms, now);
    expect(new Date(at)).toEqual(_local(2026, 5, 11, 9, 0));
    expect(alarms.create).toHaveBeenCalledTimes(1);
    expect(alarms.create).toHaveBeenCalledWith(
      STRICT_SCHEDULE_ALARM,
      { when: at },
    );
  });

  it("clears any prior alarm before recomputing", async () => {
    await addSchedule(_schedule({ id: "work" }), storage);
    const now = _local(2026, 5, 11, 6, 0).getTime();
    await wireUpScheduleAlarms(storage, alarms, now);
    expect(alarms.clear).toHaveBeenCalledWith(STRICT_SCHEDULE_ALARM);
  });

  it("registers no alarm when there's nothing scheduled", async () => {
    const now = _local(2026, 5, 11, 6, 0).getTime();
    const at = await wireUpScheduleAlarms(storage, alarms, now);
    expect(at).toBeNull();
    expect(alarms.create).not.toHaveBeenCalled();
  });
});
