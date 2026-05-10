// Thin wrapper around chrome.idle. Used by lib/nudge.js to suppress the
// nudge fire path when the user is away from the keyboard — chastising
// someone who's not at their desk just queues a stale notification for
// when they return.
//
// All calls take an injectable `deps.idle` so unit tests can pass a fake
// chrome.idle without touching the global.

import { IDLE_THRESHOLD_S } from "./config.js";

// Returns true if the user is currently active (not idle, not locked).
// Defaults to true (active) when chrome.idle is missing — graceful
// degrade so the nudge still fires in environments without the API
// rather than going silent forever.
export async function isUserActive(deps = {}) {
  const idle =
    deps.idle || (typeof chrome !== "undefined" ? chrome.idle : null);
  if (!idle || !idle.queryState) return true;
  return new Promise((resolve) => {
    idle.queryState(IDLE_THRESHOLD_S, (state) => {
      resolve(state === "active");
    });
  });
}

// Subscribe to chrome.idle.onStateChanged so callers can react to
// transitions (e.g. clear pending banners when the user goes idle).
// Callback receives the new state string ("active" | "idle" | "locked").
// No-op if the API is missing — same graceful-degrade rationale as above.
export function setupIdleListener(callback, deps = {}) {
  const idle =
    deps.idle || (typeof chrome !== "undefined" ? chrome.idle : null);
  if (!idle || !idle.onStateChanged) return;
  // Detection interval must be set explicitly per chrome.idle docs;
  // without it Chrome defaults to 60s which is shorter than IDLE_THRESHOLD_S
  // and would surface state changes the rest of the code doesn't expect.
  if (idle.setDetectionInterval) {
    idle.setDetectionInterval(IDLE_THRESHOLD_S);
  }
  idle.onStateChanged.addListener(callback);
}
