// Per-day active-dwell tracker.
//
// A "session" is the period during which the user is actively looking at one
// (tabId, classification, matched_goal) tuple. The service worker calls
// startSession() right after a successful classification and endSession()
// whenever any of these happen:
//   - tab focus changes (tabs.onActivated, windows.onFocusChanged → NONE)
//   - the active tab is closed (tabs.onRemoved)
//   - chrome.idle reports idle / locked
//   - the same tab gets re-classified (e.g. SPA route change ⇒ new verdict)
//
// Only PRODUCTIVE sessions with a matched_goal accrue minutes. UNPRODUCTIVE,
// NEUTRAL, and ESSENTIAL all end the session but don't credit time.
//
// Storage layout — one chrome.storage.local key per local-time day so
// rollover is implicit (different key, no cron needed):
//
//   focus_log_2026-05-10        →  { "Finish ARIMA midterm": 27.4, ... }
//   notification_log_2026-05-10 →  { celebration_<goalHash>: true, break_<goalHash>: true }
//
// Threshold-crossing detection lives at the call site (service_worker), but
// the once-per-day dedupe helpers live here so the storage shape stays in
// one module.

import {
  BREAK_SUGGESTIONS,
  FOCUS_BREAK_SUGGESTION_MIN,
  FOCUS_CELEBRATION_THRESHOLD_MIN,
} from "./config.js";

// Module-level state. Same eviction-on-restart trade-off as recentByTab in
// the service worker — losing it just means we restart the session.
let _activeSession = null; // { tabId, classification, matchedGoal, startedAt }

const NOTIFICATION_TITLE_CELEBRATE = "Nice focus";
const NOTIFICATION_TITLE_BREAK = "60 min — time for a break?";
const ICON_PATH = "icons/icon-128.png";

// ---------------------------------------------------------------------------
// Pure helpers (testable without chrome.*)
// ---------------------------------------------------------------------------

export function todayKey(timestamp = Date.now()) {
  // Local-time YYYY-MM-DD. We deliberately do NOT use UTC — a user in
  // Auckland whose "today" started at midnight local should see today's
  // focus, not yesterday's UTC bucket.
  const d = new Date(timestamp);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function focusLogKey(dateKey) {
  return `focus_log_${dateKey}`;
}

export function notificationLogKey(dateKey) {
  return `notification_log_${dateKey}`;
}

// Stable per-goal id used to key the dedupe entries. btoa is a global
// in service workers AND the test runtime; the slice keeps the key short
// for storage hygiene. Non-ASCII goals would break btoa directly, so we
// utf-8-encode first via the unescape/encodeURIComponent trick — older
// than TextEncoder + Uint8Array but works in every JS runtime we target.
export function goalHash(goal) {
  const text = String(goal || "");
  try {
    return btoa(unescape(encodeURIComponent(text))).slice(0, 16);
  } catch {
    return text.slice(0, 16);
  }
}

// Day-of-year, 1..366. Used to rotate BREAK_SUGGESTIONS deterministically.
export function dayOfYear(date = new Date()) {
  const start = new Date(date.getFullYear(), 0, 0);
  return Math.floor((date - start) / 86_400_000);
}

export function pickBreakSuggestion(date = new Date()) {
  return BREAK_SUGGESTIONS[dayOfYear(date) % BREAK_SUGGESTIONS.length];
}

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

export function startSession(tabId, classification, matchedGoal, deps = {}) {
  _activeSession = {
    tabId,
    classification,
    matchedGoal: matchedGoal || null,
    startedAt: (deps.now || Date.now)(),
  };
}

export function getActiveSession() {
  return _activeSession;
}

// End the active session. Returns metadata about what landed:
//   { goal, minutes, before, after, dateKey } when credit-worthy
//   { goal: null, minutes: 0 }              otherwise (no session, non-productive, no goal)
//
// The threshold-crossing check belongs at the call site — endSession's job
// is to accumulate, not to fire notifications.
export async function endSession(storage, deps = {}) {
  const session = _activeSession;
  _activeSession = null;
  if (!session) return { goal: null, minutes: 0 };

  const now = (deps.now || Date.now)();
  const minutes = Math.max(0, (now - session.startedAt) / 60_000);
  if (session.classification !== "PRODUCTIVE" || !session.matchedGoal) {
    return { goal: null, minutes: 0 };
  }

  const dateKey = todayKey(now);
  const key = focusLogKey(dateKey);
  const log = (await storage.get(key)) || {};
  const before = Number(log[session.matchedGoal] || 0);
  const after = before + minutes;
  log[session.matchedGoal] = after;
  await storage.set(key, log);
  return { goal: session.matchedGoal, minutes, before, after, dateKey };
}

export async function getTodaysFocus(storage, deps = {}) {
  const dateKey = todayKey((deps.now || Date.now)());
  return (await storage.get(focusLogKey(dateKey))) || {};
}

// ---------------------------------------------------------------------------
// Once-per-day dedupe + notification firing
// ---------------------------------------------------------------------------

async function _alreadyFired(storage, dateKey, kind, goal) {
  const log = (await storage.get(notificationLogKey(dateKey))) || {};
  return Boolean(log[`${kind}_${goalHash(goal)}`]);
}

async function _markFired(storage, dateKey, kind, goal) {
  const key = notificationLogKey(dateKey);
  const log = (await storage.get(key)) || {};
  log[`${kind}_${goalHash(goal)}`] = true;
  await storage.set(key, log);
}

// Fires the celebration notification if (a) the after-minutes crossed
// FOCUS_CELEBRATION_THRESHOLD_MIN and (b) we haven't already celebrated
// this goal today. Returns true iff the notification actually fired.
export async function maybeFireCelebration(
  storage,
  { goal, before, after, dateKey },
  deps = {},
) {
  if (
    !goal ||
    !(before < FOCUS_CELEBRATION_THRESHOLD_MIN &&
      after >= FOCUS_CELEBRATION_THRESHOLD_MIN)
  ) {
    return false;
  }
  if (await _alreadyFired(storage, dateKey, "celebration", goal)) {
    return false;
  }

  const notifications =
    deps.notifications ||
    (typeof chrome !== "undefined" ? chrome.notifications : null);
  const runtime =
    deps.runtime || (typeof chrome !== "undefined" ? chrome.runtime : null);
  if (!notifications || !notifications.create) return false;

  try {
    await notifications.create(
      `celebration-${goalHash(goal)}-${dateKey}`,
      {
        type: "basic",
        iconUrl: runtime && runtime.getURL ? runtime.getURL(ICON_PATH) : ICON_PATH,
        title: NOTIFICATION_TITLE_CELEBRATE,
        message: `${FOCUS_CELEBRATION_THRESHOLD_MIN} min focused on "${goal}". Keep going.`,
        requireInteraction: false,
      },
    );
    await _markFired(storage, dateKey, "celebration", goal);
    return true;
  } catch {
    return false;
  }
}

export async function maybeFireBreakSuggestion(
  storage,
  { goal, before, after, dateKey },
  deps = {},
) {
  if (
    !goal ||
    !(before < FOCUS_BREAK_SUGGESTION_MIN &&
      after >= FOCUS_BREAK_SUGGESTION_MIN)
  ) {
    return false;
  }
  if (await _alreadyFired(storage, dateKey, "break", goal)) {
    return false;
  }

  const notifications =
    deps.notifications ||
    (typeof chrome !== "undefined" ? chrome.notifications : null);
  const runtime =
    deps.runtime || (typeof chrome !== "undefined" ? chrome.runtime : null);
  if (!notifications || !notifications.create) return false;

  const suggestion = pickBreakSuggestion(deps.date || new Date());
  try {
    await notifications.create(
      `break-${goalHash(goal)}-${dateKey}`,
      {
        type: "basic",
        iconUrl: runtime && runtime.getURL ? runtime.getURL(ICON_PATH) : ICON_PATH,
        title: NOTIFICATION_TITLE_BREAK,
        message: suggestion,
        requireInteraction: false,
      },
    );
    await _markFired(storage, dateKey, "break", goal);
    return true;
  } catch {
    return false;
  }
}

// Tests reset module state between cases so an unended session from one test
// can't leak into the next.
export function _resetForTests() {
  _activeSession = null;
}
