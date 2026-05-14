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
//   time_log_2026-05-10         →  { productive: 27.4, neutral: 8, unproductive: 12, essential: 4 }
//   notification_log_2026-05-10 →  { celebration_total: true, break_total: true }
//
// `focus_log_<date>` is per-goal PRODUCTIVE minutes — still kept for the
// dashboard's per-goal stats. `time_log_<date>` is per-category minutes
// for ALL classifications and is the source of truth for the
// celebration + break thresholds, which fire on TOTAL daily productive
// minutes (not per-goal). Old per-goal dedupe keys (`celebration_<goalHash>`
// / `break_<goalHash>`) from before the refactor become dead data; they
// rotate out with their dateKey.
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

export function timeLogKey(dateKey) {
  return `time_log_${dateKey}`;
}

export function notificationLogKey(dateKey) {
  return `notification_log_${dateKey}`;
}

// Map a classification verdict to the time_log bucket it belongs in.
// Unknown verdicts fall through to "neutral" so a server-side change
// (new classification label) won't drop minutes on the floor — they
// just land in the catch-all bucket until the client is updated.
export function categoryForClassification(classification) {
  switch (classification) {
    case "PRODUCTIVE":
      return "productive";
    case "UNPRODUCTIVE":
      return "unproductive";
    case "ESSENTIAL":
      return "essential";
    case "NEUTRAL":
    default:
      return "neutral";
  }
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

// End the active session. Returns metadata the caller needs to decide
// whether to fire threshold notifications:
//
//   {
//     goal,                     // matched_goal of the session, may be null
//     minutes,                  // accrued seconds → minutes
//     classification,           // verdict the session was ended at
//     dateKey,                  // local-time date the session ended in
//     before, after,            // PER-GOAL focus_log before/after — null
//                                  when the session had no matched goal
//     productiveTotalBefore,    // TIME_LOG productive-bucket before/after.
//     productiveTotalAfter,        Always populated when the session was
//                                  PRODUCTIVE — the celebration / break
//                                  logic threshold-checks on these.
//   }
//
// When called with no active session: `{ goal: null, minutes: 0 }`.
//
// Threshold-crossing notifications live at the call site (service_worker
// hands these numbers to maybeFireCelebration / maybeFireBreakSuggestion).
// endSession's job is to accumulate, not to fire.
export async function endSession(storage, deps = {}) {
  const session = _activeSession;
  _activeSession = null;
  if (!session) return { goal: null, minutes: 0 };

  const now = (deps.now || Date.now)();
  const minutes = Math.max(0, (now - session.startedAt) / 60_000);
  const dateKey = todayKey(now);
  const classification = session.classification;

  // time_log_<date> tracks minutes per category for ALL classifications
  // — powers the dashboard pie + bar charts AND drives the celebration
  // / break thresholds (on the `productive` bucket). Capture the
  // pre-write value of the productive bucket so the caller can detect
  // the moment the daily total crosses the celebration threshold,
  // regardless of how many goals contributed to it.
  let productiveTotalBefore = 0;
  let productiveTotalAfter = 0;
  if (minutes > 0) {
    const tKey = timeLogKey(dateKey);
    const tLog = (await storage.get(tKey)) || {};
    productiveTotalBefore = Number(tLog.productive || 0);
    const bucket = categoryForClassification(classification);
    tLog[bucket] = Number(tLog[bucket] || 0) + minutes;
    await storage.set(tKey, tLog);
    productiveTotalAfter = Number(tLog.productive || 0);
  } else {
    // Zero-minute sessions: still surface the current productive total
    // so the caller can no-op on the threshold check uniformly.
    const tLog = (await storage.get(timeLogKey(dateKey))) || {};
    productiveTotalBefore = Number(tLog.productive || 0);
    productiveTotalAfter = productiveTotalBefore;
  }

  if (classification !== "PRODUCTIVE" || !session.matchedGoal) {
    // No goal credited — preserve the legacy contract `minutes: 0` so
    // existing call sites that key off `if (!ended.goal) ...` continue
    // to work. New fields are additive.
    return {
      goal: null,
      minutes: 0,
      classification,
      dateKey,
      before: null,
      after: null,
      productiveTotalBefore,
      productiveTotalAfter,
    };
  }

  const key = focusLogKey(dateKey);
  const log = (await storage.get(key)) || {};
  const before = Number(log[session.matchedGoal] || 0);
  const after = before + minutes;
  log[session.matchedGoal] = after;
  await storage.set(key, log);
  return {
    goal: session.matchedGoal,
    minutes,
    classification,
    dateKey,
    before,
    after,
    productiveTotalBefore,
    productiveTotalAfter,
  };
}

export async function getTodaysFocus(storage, deps = {}) {
  const dateKey = todayKey((deps.now || Date.now)());
  return (await storage.get(focusLogKey(dateKey))) || {};
}

// ---------------------------------------------------------------------------
// Once-per-day dedupe + notification firing
// ---------------------------------------------------------------------------

// Dedupe is per-day, per-kind (celebration / break) — and since the
// new threshold logic runs on TOTAL daily PRODUCTIVE minutes rather
// than per-goal, the flag name has no goal component. One celebration
// per day, period.
async function _alreadyFired(storage, dateKey, kind) {
  const log = (await storage.get(notificationLogKey(dateKey))) || {};
  return Boolean(log[`${kind}_total`]);
}

async function _markFired(storage, dateKey, kind) {
  const key = notificationLogKey(dateKey);
  const log = (await storage.get(key)) || {};
  log[`${kind}_total`] = true;
  await storage.set(key, log);
}

// Fires the celebration notification when TOTAL daily productive
// minutes crosses FOCUS_CELEBRATION_THRESHOLD_MIN. Threshold-crossing
// is bidirectional: only the (before < T) && (after >= T) edge fires.
// The dedupe flag is per-day (`celebration_total`), so once we've
// celebrated today we don't celebrate again until tomorrow's dateKey.
//
// Critically, this no longer cares which goal moved the needle — users
// hop between productive tasks throughout the day and the celebration
// should reward cumulative focus, not single-task perseverance.
//
// Returns true iff the notification actually fired.
export async function maybeFireCelebration(
  storage,
  { beforeTotalProductive, afterTotalProductive, dateKey },
  deps = {},
) {
  if (
    !(beforeTotalProductive < FOCUS_CELEBRATION_THRESHOLD_MIN &&
      afterTotalProductive >= FOCUS_CELEBRATION_THRESHOLD_MIN)
  ) {
    return false;
  }
  if (await _alreadyFired(storage, dateKey, "celebration")) {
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
      `celebration-total-${dateKey}`,
      {
        type: "basic",
        iconUrl: runtime && runtime.getURL ? runtime.getURL(ICON_PATH) : ICON_PATH,
        title: NOTIFICATION_TITLE_CELEBRATE,
        message: `${FOCUS_CELEBRATION_THRESHOLD_MIN} min of productive work today. Great rhythm — keep going.`,
        requireInteraction: false,
      },
    );
    await _markFired(storage, dateKey, "celebration");
    return true;
  } catch {
    return false;
  }
}

// Mirrors maybeFireCelebration but on FOCUS_BREAK_SUGGESTION_MIN, with
// the rotating BREAK_SUGGESTIONS copy and the `break_total` dedupe
// flag. Same total-PRODUCTIVE-minutes semantics — break suggestion
// fires when cumulative productive time crosses the higher threshold,
// regardless of how that time was distributed across goals.
export async function maybeFireBreakSuggestion(
  storage,
  { beforeTotalProductive, afterTotalProductive, dateKey },
  deps = {},
) {
  if (
    !(beforeTotalProductive < FOCUS_BREAK_SUGGESTION_MIN &&
      afterTotalProductive >= FOCUS_BREAK_SUGGESTION_MIN)
  ) {
    return false;
  }
  if (await _alreadyFired(storage, dateKey, "break")) {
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
      `break-total-${dateKey}`,
      {
        type: "basic",
        iconUrl: runtime && runtime.getURL ? runtime.getURL(ICON_PATH) : ICON_PATH,
        title: NOTIFICATION_TITLE_BREAK,
        message: suggestion,
        requireInteraction: false,
      },
    );
    await _markFired(storage, dateKey, "break");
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
