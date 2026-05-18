// Scheduled strict mode — repeating weekly windows that auto-toggle
// settings.strictModeEnabled at user-defined times.
//
// Two layers:
//   1. Pure functions (_currentStateFromSchedules, _computeNextTransition,
//      _scheduleActiveAt) take a `now` arg so the tests can drive the clock
//      without touching real timers. These hold all the date math.
//   2. Storage + alarm wrappers (getSchedules / addSchedule / applySchedulesNow
//      / wireUpScheduleAlarms) sit on top and talk to chrome.storage and
//      chrome.alarms. The service worker calls these on startup and after
//      every relevant change.
//
// Alarm strategy: we never poll every minute. Instead we set ONE alarm at
// the next moment any schedule transitions state (off→on or on→off). The
// alarm handler applies the new state, then recomputes and re-arms. Total
// service-worker wake-ups per day: 2× #schedules, not 1,440.

import { Storage } from "./storage.js";

export const STRICT_SCHEDULE_ALARM = "strict-schedule-tick";

// Free-tier cap. Paid users get unlimited; free users get one schedule
// so they can experience the auto-toggle (the most viral demo angle)
// before the paywall hits on the second add.
export const MAX_SCHEDULES_FREE = 1;

// Look this far ahead when scanning for the next transition. Seven days
// is enough because schedules are weekly; any pattern that doesn't fire
// in seven days won't fire at all (e.g. all schedules disabled, or
// `days` empty).
const TRANSITION_LOOKAHEAD_DAYS = 7;

const DAY_NAMES_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// ---------------------------------------------------------------------------
// Pure helpers — independent of chrome.* APIs, driven entirely by inputs.
// ---------------------------------------------------------------------------

// Minutes-from-local-midnight for a given Date. Local-time intentional
// — schedules are in the user's wall-clock time, so DST shifts the
// underlying UTC instant but never the "9 AM" the user picked.
function _minutesOfDay(d) {
  return d.getHours() * 60 + d.getMinutes();
}

// Day-of-week 0..6 where 0=Sunday, matching ISO-style day numbering
// the schedule shape uses. JavaScript's Date#getDay() already returns
// this; the helper just exists so call sites read naturally.
function _dayOfWeek(d) {
  return d.getDay();
}

// True iff `schedule` covers `now`. Two cases:
//   * Non-overnight (start < end): active iff today is in days[] AND
//     start ≤ minutesOfDay(now) < end.
//   * Overnight (end ≤ start): the schedule is anchored to the START
//     day. So a Fri 22:00 → Sat 02:00 schedule has days=[5] (Friday).
//     Active iff (today in days AND now ≥ start) OR (yesterday in days
//     AND now < end). The yesterday clause is how we catch the
//     post-midnight tail of the previous day's start.
//
// Exported so the test suite can pin this independently of the
// transition computation below.
export function _scheduleActiveAt(schedule, now) {
  if (!schedule || !schedule.enabled) return false;
  const days = Array.isArray(schedule.days) ? schedule.days : [];
  if (days.length === 0) return false;

  const minute = _minutesOfDay(now);
  const today = _dayOfWeek(now);
  const isOvernight = schedule.endMinutes <= schedule.startMinutes;

  if (!isOvernight) {
    return (
      days.includes(today) &&
      minute >= schedule.startMinutes &&
      minute < schedule.endMinutes
    );
  }
  // Overnight branch.
  if (days.includes(today) && minute >= schedule.startMinutes) return true;
  const yesterday = (today + 6) % 7;
  if (days.includes(yesterday) && minute < schedule.endMinutes) return true;
  return false;
}

// Union semantics: strict mode is ON iff ANY enabled schedule is
// currently active. Empty / all-disabled → false. The popup uses this
// to show the "scheduled until X" indicator and the alarm handler
// uses it to compute the desired strictModeEnabled value.
export function _currentStateFromSchedules(schedules, now) {
  for (const s of schedules || []) {
    if (_scheduleActiveAt(s, now)) return true;
  }
  return false;
}

// Of all start- and end-times across the schedule set, find the
// earliest one strictly after `now`. Returns null when nothing's
// scheduled in the next 7 days (no enabled schedules, or all schedules
// have empty days[]). The caller passes the returned timestamp to
// chrome.alarms.create({ when }).
//
// Algorithm: iterate day-by-day for the next 7 days, materialise the
// start AND end timestamps for every (day × schedule) where the day
// is in the schedule's days[] (or — for overnight ends — yesterday is
// in days[]), keep only those strictly in the future, return the
// minimum. Done with local-time Date math so DST transparently shifts
// the absolute timestamp the alarm fires on without shifting the
// user-visible 9 AM.
export function _computeNextTransition(schedules, now) {
  const enabled = (schedules || []).filter((s) => s && s.enabled);
  if (enabled.length === 0) return null;
  const nowMs = now.getTime();
  let earliest = null;

  for (let offset = 0; offset <= TRANSITION_LOOKAHEAD_DAYS; offset++) {
    const dayStart = new Date(now);
    dayStart.setDate(dayStart.getDate() + offset);
    dayStart.setHours(0, 0, 0, 0);
    const dow = _dayOfWeek(dayStart);

    for (const s of enabled) {
      const days = Array.isArray(s.days) ? s.days : [];
      if (days.length === 0) continue;

      const isOvernight = s.endMinutes <= s.startMinutes;
      // Start transition: anchored to "today is in days[]".
      if (days.includes(dow)) {
        const at = _localMinutesToEpoch(dayStart, s.startMinutes);
        if (at > nowMs && (earliest === null || at < earliest)) earliest = at;
      }
      // End transition: anchored to today for non-overnight, to the
      // PREVIOUS day for overnight (the schedule starts yesterday and
      // ends this morning at endMinutes).
      const endDayMatch = isOvernight
        ? days.includes((dow + 6) % 7)
        : days.includes(dow);
      if (endDayMatch) {
        const at = _localMinutesToEpoch(dayStart, s.endMinutes);
        if (at > nowMs && (earliest === null || at < earliest)) earliest = at;
      }
    }
  }

  if (earliest === null) return null;
  return { at: earliest };
}

// DST-safe: takes a Date already anchored to local midnight and returns
// the absolute epoch ms for that day at `minutes` past midnight in the
// user's LOCAL wall-clock time. Using `setHours(h, m)` here rather than
// arithmetic on `getTime()` matters on DST switch days: "9 AM Monday"
// is the wall-clock 9 AM regardless of whether the clock sprang forward
// or fell back overnight; raw +9*3600*1000 ms would land on 8 or 10 AM
// depending on direction.
function _localMinutesToEpoch(dayStart, minutes) {
  const d = new Date(dayStart);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  d.setHours(h, m, 0, 0);
  return d.getTime();
}

// Human-readable default name for a schedule the user didn't name.
// Falls out of the days+times; the options UI uses this to fill the
// "Name" placeholder. Exported because the popup also shows it for
// the currently-active schedule and we want one source of truth.
export function _deriveScheduleName(schedule) {
  const days = (schedule.days || []).slice().sort((a, b) => a - b);
  return `${_formatDays(days)} ${_formatTime(schedule.startMinutes)}–${_formatTime(schedule.endMinutes)}`;
}

function _formatDays(days) {
  if (days.length === 0) return "(no days)";
  // Compact contiguous-weekday ranges so [1,2,3,4,5] reads "Mon-Fri".
  if (_isContiguous(days) && days.length >= 3) {
    return `${DAY_NAMES_SHORT[days[0]]}-${DAY_NAMES_SHORT[days[days.length - 1]]}`;
  }
  return days.map((d) => DAY_NAMES_SHORT[d]).join(", ");
}

function _isContiguous(days) {
  for (let i = 1; i < days.length; i++) {
    if (days[i] !== days[i - 1] + 1) return false;
  }
  return true;
}

function _formatTime(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const period = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${h12} ${period}` : `${h12}:${String(m).padStart(2, "0")} ${period}`;
}

// ---------------------------------------------------------------------------
// Storage CRUD — wraps chrome.storage.local. All functions accept an
// optional `storage` for testability; production callers pass `new Storage()`.
// ---------------------------------------------------------------------------

const KEY_STRICT_SCHEDULES = "strict_schedules";

export async function getSchedules(storage) {
  const s = storage || new Storage();
  return (await s.get(KEY_STRICT_SCHEDULES, [])) || [];
}

// Returns the saved schedule. Caller is responsible for `id` being
// unique — the production callers use crypto.randomUUID(). When
// `name` is empty, the derived name (from days+times) is used
// downstream by the UI; we DON'T pre-fill `name` here because we
// want edits to a schedule to keep regenerating the derived name as
// the user tweaks days/times.
export async function addSchedule(schedule, storage) {
  const s = storage || new Storage();
  const list = await getSchedules(s);
  const normalised = _normaliseSchedule(schedule);
  list.push(normalised);
  await s.set(KEY_STRICT_SCHEDULES, list);
  return normalised;
}

export async function updateSchedule(id, fields, storage) {
  const s = storage || new Storage();
  const list = await getSchedules(s);
  const next = list.map((sched) =>
    sched.id === id ? _normaliseSchedule({ ...sched, ...fields }) : sched,
  );
  await s.set(KEY_STRICT_SCHEDULES, next);
  return next.find((sched) => sched.id === id) || null;
}

export async function deleteSchedule(id, storage) {
  const s = storage || new Storage();
  const list = await getSchedules(s);
  const next = list.filter((sched) => sched.id !== id);
  await s.set(KEY_STRICT_SCHEDULES, next);
}

export async function toggleSchedule(id, enabled, storage) {
  return await updateSchedule(id, { enabled: Boolean(enabled) }, storage);
}

// Normalises a schedule into the canonical shape. Defends against
// hand-edits in chrome.storage and against UI bugs that hand us
// strings where numbers should be.
function _normaliseSchedule(s) {
  return {
    id: String(s.id || ""),
    name: String(s.name || "").trim(),
    days: (Array.isArray(s.days) ? s.days : [])
      .map((d) => Number(d))
      .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
    startMinutes: _clampMinutes(s.startMinutes),
    endMinutes: _clampMinutes(s.endMinutes),
    enabled: s.enabled !== false, // default true on add
    createdAt: s.createdAt || new Date().toISOString(),
  };
}

function _clampMinutes(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1439, Math.floor(n)));
}

// ---------------------------------------------------------------------------
// State application — runs on alarm fire AND on extension startup. The
// startup call catches the case where the service worker was sleeping
// when a transition was due (chrome.alarms persists across restarts,
// but if the clock jumped past the scheduled `when` while the SW was
// dead, the alarm fires once on wake-up — which is exactly this path).
// ---------------------------------------------------------------------------

// `now` lets tests drive this without touching real time. Production
// callers omit it.
export async function applySchedulesNow(storage, now) {
  const s = storage || new Storage();
  const clock = now == null ? Date.now() : now;
  const schedules = await getSchedules(s);

  const settings = await s.getSettings();
  const desired = _currentStateFromSchedules(schedules, new Date(clock));
  const current = Boolean(settings.strictModeEnabled);
  const overrideUntil = Number(settings.overrideUntil) || 0;

  // Manual override is still hot — user toggled against the schedule,
  // and the override hasn't expired yet. Don't touch strictModeEnabled.
  if (overrideUntil > clock) {
    return { applied: false, reason: "override_active", desired, current };
  }

  // Override expired: clear it AND fall through to the normal apply.
  // We always clear `overrideUntil` once `clock` is past it so a stale
  // value can't accumulate; the alarm handler is the canonical place
  // for this clean-up because it's the moment the schedule "takes
  // over" again from the manual override.
  if (overrideUntil > 0) {
    await s.setSettings({ overrideUntil: 0 });
  }

  if (desired === current) {
    return { applied: false, reason: "already_in_state", desired, current };
  }

  // Phase A (PR #111) made `settings.mode` the tri-state source of truth
  // for the dashboard topbar toggle. The invariant is
  // `strictModeEnabled === (mode === "strict")`, so when a schedule alarm
  // flips strict on/off it must move BOTH fields in lock-step. We only
  // touch `mode` here if the previous value was "normal"/"strict" —
  // `mode === "off"` is a deliberate user choice (no nudges, no redirect)
  // and the schedule shouldn't override it.
  const prevMode = String(settings.mode || "normal");
  const modePatch =
    prevMode === "off" ? {} : { mode: desired ? "strict" : "normal" };
  await s.setSettings({ strictModeEnabled: desired, ...modePatch });
  return { applied: true, desired, previous: current };
}

// Set `overrideUntil = nextTransition` when a manual toggle moves
// state to the opposite of what the schedule wants RIGHT NOW. If
// the schedule already agrees with the user's new value, no override
// is needed — the user isn't fighting anything. Returns the override
// timestamp that ended up in storage (0 = no override).
//
// The override expires at the next transition because that's the
// next moment the schedule's notion of state changes — past that
// point the user's override no longer disagrees with whatever the
// schedule currently wants, so the manual choice can dissolve back
// into normal scheduled control. (Note: if the override should
// outlast multiple transitions, that's a separate "snooze until X"
// feature; this function intentionally implements the spec's
// "respect override until NEXT transition" rule.)
//
// Called from the popup's strict-mode toggle and from options.js
// when the user flips the "Strict mode" checkbox directly.
export async function recordManualOverride(newValue, storage, now) {
  const s = storage || new Storage();
  const clock = now == null ? Date.now() : now;
  const schedules = await getSchedules(s);
  const scheduledNow = _currentStateFromSchedules(schedules, new Date(clock));
  const next = _computeNextTransition(schedules, new Date(clock));

  // Phase A invariant: keep `mode` in sync with `strictModeEnabled`
  // unless the user has explicitly chosen `mode === "off"` (quiet
  // tracking — no nudges, no redirect). In that case, leave `mode`
  // alone; the user's OFF choice supersedes any strict toggle.
  const settings = await s.getSettings();
  const prevMode = String(settings.mode || "normal");
  const modePatch =
    prevMode === "off" ? {} : { mode: newValue ? "strict" : "normal" };

  if (scheduledNow !== Boolean(newValue) && next) {
    // User is fighting an active (or active-by-absence) schedule AND
    // there's an upcoming transition to anchor the override to. Hold.
    await s.setSettings({
      strictModeEnabled: Boolean(newValue),
      overrideUntil: next.at,
      ...modePatch,
    });
    return next.at;
  }
  // Either no conflict, or no transition coming — clear any stale
  // override and just save the user's choice.
  await s.setSettings({
    strictModeEnabled: Boolean(newValue),
    overrideUntil: 0,
    ...modePatch,
  });
  return 0;
}

// ---------------------------------------------------------------------------
// Alarm wiring — single alarm at the next transition; recomputed on each
// fire and on every schedule-list change.
// ---------------------------------------------------------------------------

// `chromeAlarms` is the chrome.alarms namespace (or a test fake). When
// omitted, defaults to the live API; throws gracefully if neither is
// available (e.g. a non-MV3 test harness).
export async function wireUpScheduleAlarms(storage, chromeAlarms, now) {
  const s = storage || new Storage();
  const alarms =
    chromeAlarms ||
    (typeof chrome !== "undefined" && chrome.alarms ? chrome.alarms : null);
  if (!alarms || !alarms.create) return null;

  // Clear the previous alarm before recomputing. If schedules were
  // edited, the old `when` is stale and we don't want it to fire on
  // top of the new one.
  try {
    await alarms.clear(STRICT_SCHEDULE_ALARM);
  } catch {
    /* swallow — clear() returns a promise on MV3 but may throw on
       weird shims; not load-bearing. */
  }

  const schedules = await getSchedules(s);
  const next = _computeNextTransition(schedules, new Date(now == null ? Date.now() : now));
  if (!next) {
    // No active schedules → no alarm. Manual toggle remains the only
    // path to strict mode.
    return null;
  }

  alarms.create(STRICT_SCHEDULE_ALARM, { when: next.at });
  return next.at;
}
