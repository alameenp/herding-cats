// OS-notification firing for UNPRODUCTIVE classifications.
//
// The classifier returns a `nudge` string (PR #27); this module turns it
// into a chrome.notifications.create call after a short delay, throttled
// per-domain. Skips entirely when:
//   - nudge is null/empty (PRODUCTIVE / NEUTRAL / ESSENTIAL)
//   - the domain has been nudged within NUDGE_THROTTLE_MS
//
// Click handling lives in service_worker.js — this module is just the
// "decide + fire" half.

import { NUDGE_DELAY_MS, NUDGE_THROTTLE_MS } from "./config.js";

export const NUDGE_LOG_KEY = "nudge_log";
export const PENDING_NUDGE_PREFIX = "pending_nudge_";
export const GOAL_PREFILL_KEY = "goal_prefill";

const NOTIFICATION_TITLE = "Herding Cats";
const ICON_PATH = "icons/icon-128.png";

// ---------------------------------------------------------------------------
// Pure helpers (testable without chrome.* / DOM)
// ---------------------------------------------------------------------------

export function extractTopic(title) {
  // Six words is enough to suggest a goal but short enough to fit a goal
  // textarea row. Fallback to empty string keeps the caller's null checks
  // simple.
  return (title || "").split(/\s+/).filter(Boolean).slice(0, 6).join(" ").trim();
}

function _domain(url) {
  try {
    return new URL(url).hostname || "";
  } catch {
    return "";
  }
}

export async function isThrottled(storage, domain, now = Date.now()) {
  if (!domain) return false;
  const log = (await storage.get(NUDGE_LOG_KEY)) || {};
  const last = log[domain];
  return Boolean(last) && now - last < NUDGE_THROTTLE_MS;
}

export async function recordNudge(storage, domain, now = Date.now()) {
  if (!domain) return;
  const log = (await storage.get(NUDGE_LOG_KEY)) || {};
  // Evict-on-write: drop entries older than the throttle window so the
  // map doesn't grow unbounded over months of use.
  const cutoff = now - NUDGE_THROTTLE_MS;
  for (const [d, ts] of Object.entries(log)) {
    if (ts < cutoff) delete log[d];
  }
  log[domain] = now;
  await storage.set(NUDGE_LOG_KEY, log);
}

export function notificationIdFor(tabId, now = Date.now()) {
  return `nudge-${tabId}-${now}`;
}

// Pull the tabId back out of `nudge-<tabId>-<timestamp>`. Returns null if
// the id isn't ours so the click handler can skip non-nudge notifications
// safely.
export function parseNotificationId(notifId) {
  const m = /^nudge-(\d+)-/.exec(notifId || "");
  return m ? parseInt(m[1], 10) : null;
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

// fireNudge is the single entry point service_worker.js calls. Designed
// for testability: every external dep is injectable through `deps`. In
// production the defaults wire to chrome.* and globalThis.
export async function fireNudge(
  storage,
  { tabId, url, title, nudge },
  deps = {},
) {
  if (!nudge || typeof nudge !== "string" || nudge.trim().length === 0) {
    return { fired: false, reason: "no_nudge" };
  }

  const domain = _domain(url);
  if (await isThrottled(storage, domain)) {
    return { fired: false, reason: "throttled" };
  }

  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const notifications = deps.notifications || (typeof chrome !== "undefined" ? chrome.notifications : null);
  const runtime = deps.runtime || (typeof chrome !== "undefined" ? chrome.runtime : null);

  await sleep(NUDGE_DELAY_MS);

  if (!notifications || !notifications.create) {
    // No chrome.notifications in this environment (tests, content script,
    // service worker without permission). Still record the nudge so the
    // throttle behaves correctly.
    await recordNudge(storage, domain);
    return { fired: false, reason: "no_notifications_api" };
  }

  const notifId = notificationIdFor(tabId);
  await notifications.create(notifId, {
    type: "basic",
    iconUrl: runtime && runtime.getURL ? runtime.getURL(ICON_PATH) : ICON_PATH,
    title: NOTIFICATION_TITLE,
    message: nudge,
    buttons: [{ title: "Add to goals" }, { title: "Dismiss" }],
    requireInteraction: false,
  });

  await recordNudge(storage, domain);
  await storage.set(`${PENDING_NUDGE_PREFIX}${tabId}`, {
    url,
    title,
    suggestedGoal: extractTopic(title),
    ts: Date.now(),
  });

  return { fired: true, notifId };
}

// ---------------------------------------------------------------------------
// Click handler — invoked from service_worker.js when chrome fires
// onButtonClicked. Splits out so the listener stays a one-liner and the
// logic is testable.
// ---------------------------------------------------------------------------

export async function handleNudgeButtonClick(
  storage,
  notifId,
  buttonIndex,
  deps = {},
) {
  const tabId = parseNotificationId(notifId);
  if (tabId === null) return { handled: false, reason: "not_our_notification" };

  const notifications = deps.notifications || (typeof chrome !== "undefined" ? chrome.notifications : null);
  const runtime = deps.runtime || (typeof chrome !== "undefined" ? chrome.runtime : null);

  // Always clear the notification — both buttons should dismiss it.
  if (notifications && notifications.clear) {
    try { await notifications.clear(notifId); } catch { /* swallow */ }
  }

  // Button 0 is "Add to goals", button 1 is "Dismiss".
  if (buttonIndex !== 0) {
    return { handled: true, action: "dismiss" };
  }

  const pending = await storage.get(`${PENDING_NUDGE_PREFIX}${tabId}`);
  if (!pending || !pending.suggestedGoal) {
    return { handled: true, action: "add_to_goals", prefilled: false };
  }

  await storage.set(GOAL_PREFILL_KEY, pending.suggestedGoal);

  if (runtime && runtime.openOptionsPage) {
    try { runtime.openOptionsPage(); } catch { /* swallow */ }
  }
  return { handled: true, action: "add_to_goals", prefilled: true };
}
