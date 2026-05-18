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

import {
  IN_PAGE_BANNER_LINGER_MS,
  NUDGE_DELAY_MS,
  NUDGE_DELIVERY_DEFAULT,
  NUDGE_DELIVERY_OPTIONS,
  NUDGE_OVERLAY_COUNTDOWN_SECONDS,
  NUDGE_THROTTLE_MS,
  NUDGE_USE_LEGACY_BANNER,
} from "./config.js";
import { isUserActive } from "./idle.js";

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
// Delivery routing — which mechanism(s) the user wants nudges via.
// ---------------------------------------------------------------------------

export async function resolveDelivery(storage) {
  // Per-user override comes from the settings record (written by the
  // options page). Falls back to the compile-time default.
  try {
    const settings = await storage.getSettings();
    const choice = (settings && settings.nudgeDelivery) || NUDGE_DELIVERY_DEFAULT;
    return NUDGE_DELIVERY_OPTIONS.includes(choice) ? choice : NUDGE_DELIVERY_DEFAULT;
  } catch {
    return NUDGE_DELIVERY_DEFAULT;
  }
}

// ---------------------------------------------------------------------------
// In-page overlay — injected via chrome.scripting.executeScript into the
// tab the user is currently on. v2 (PR #20) replaces the v1 video element
// with a card-style overlay: typewriter AI message, 7-second countdown
// with progressively-focused inline-SVG cats, three actions (X dismiss /
// Quick dismiss / "Not a distraction? Add to goals"), post-countdown
// "Watch again" replay. The legacy banner path is kept reachable via the
// NUDGE_USE_LEGACY_BANNER kill switch for emergency rollback.
//
// Survives the OS notification permission being off; doesn't survive
// the user navigating away (the overlay lives in the page DOM, which
// dies on unload).
// ---------------------------------------------------------------------------

async function _injectOverlay(tabId, message, deps = {}) {
  // Kill switch: read at call time (not import time) so flipping the
  // const + reload-extension is a one-step rollback.
  if (NUDGE_USE_LEGACY_BANNER) {
    return _injectLegacyBanner(tabId, message, deps);
  }

  const scripting = deps.scripting || (typeof chrome !== "undefined" ? chrome.scripting : null);
  const runtime = deps.runtime || (typeof chrome !== "undefined" ? chrome.runtime : null);
  if (!scripting || !scripting.executeScript) return false;

  // Insert the CSS first so the overlay renders styled on its first
  // frame. insertCSS is allowed even when the page has a strict
  // inline-style CSP because it's the extension's stylesheet.
  if (scripting.insertCSS) {
    try {
      await scripting.insertCSS({
        target: { tabId },
        files: ["content/nudge_overlay.css"],
      });
    } catch {
      // Some pages (chrome://, view-source:, sandboxed iframes) refuse
      // both CSS and JS injection. Swallow — the OS notification (if
      // configured) is the fallback surface on those pages.
    }
  }

  try {
    await scripting.executeScript({
      target: { tabId },
      files: ["content/nudge_overlay.js"],
    });
    await scripting.executeScript({
      target: { tabId },
      func: (payload) => {
        // eslint-disable-next-line no-undef
        if (typeof renderNudgeOverlay === "function") renderNudgeOverlay(payload);
      },
      args: [
        {
          message,
          countdownSeconds: NUDGE_OVERLAY_COUNTDOWN_SECONDS,
          tabId,
          extensionId: runtime && runtime.id ? runtime.id : "",
        },
      ],
    });
    return true;
  } catch {
    return false;
  }
}

// Legacy banner code path. Retained as a kill-switch fallback: flip
// NUDGE_USE_LEGACY_BANNER to true in config.js and the in-page surface
// reverts to the pre-overlay banner. Untouched from the original
// implementation so the dormant code stays bit-stable.
async function _injectLegacyBanner(tabId, message, deps = {}) {
  const scripting = deps.scripting || (typeof chrome !== "undefined" ? chrome.scripting : null);
  const runtime = deps.runtime || (typeof chrome !== "undefined" ? chrome.runtime : null);
  if (!scripting || !scripting.executeScript) return false;

  if (scripting.insertCSS) {
    try {
      await scripting.insertCSS({
        target: { tabId },
        files: ["content/nudge_banner.css"],
      });
    } catch {
      /* same swallow rationale as the overlay path above */
    }
  }

  try {
    await scripting.executeScript({
      target: { tabId },
      files: ["content/nudge_banner.js"],
    });
    await scripting.executeScript({
      target: { tabId },
      func: (payload) => {
        // eslint-disable-next-line no-undef
        if (typeof renderNudgeBanner === "function") renderNudgeBanner(payload);
      },
      args: [
        {
          message,
          lingerMs: IN_PAGE_BANNER_LINGER_MS,
          extensionId: runtime && runtime.id ? runtime.id : "",
        },
      ],
    });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// TTS — optional spoken nudge, opt-in via the Settings → "Spoken nudges"
// toggle. Voice mapping picks a macOS-bundled voice per tone; if the
// named voice isn't installed, chrome.tts silently falls back to the
// system default rather than failing.
// ---------------------------------------------------------------------------

export function _voiceFor(tone) {
  switch (tone) {
    case "direct":
      return { voiceName: "Alex", rate: 1.05, pitch: 1.0 };
    case "dry_humor":
      return { voiceName: "Daniel", rate: 1.0, pitch: 0.95 };
    case "gentle":
    default:
      return { voiceName: "Samantha", rate: 0.95, pitch: 1.0 };
  }
}

export async function speakNudge(text, tone, deps = {}) {
  const tts =
    deps.tts || (typeof chrome !== "undefined" ? chrome.tts : null);
  if (!tts || !tts.speak || !text) return false;
  const opts = { ..._voiceFor(tone), volume: 0.8, lang: "en-US" };
  try {
    tts.speak(text, opts);
    return true;
  } catch {
    // chrome.tts.speak doesn't reject — it surfaces failures via the
    // event callback. The try/catch is here for the synchronous-throw
    // case (e.g. tts API exists but speak isn't a function).
    return false;
  }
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
  // Strict-mode cooldown uses a separate, faster per-domain throttle
  // (strictModeNudgeFrequencyMs, ~90s) and tracks the last fire under
  // its own storage key. The caller passes ignoreDomainThrottle:true to
  // bypass the 1-hour default; tests likewise pass it to verify the
  // strict-mode path fires.
  if (!deps.ignoreDomainThrottle && (await isThrottled(storage, domain))) {
    return { fired: false, reason: "throttled" };
  }

  // Don't chastise someone who's away from the keyboard. Checked before
  // the NUDGE_DELAY_MS sleep so an idle user doesn't see a 5 s-late
  // banner pop in when they sit back down.
  if (!(await isUserActive(deps))) {
    return { fired: false, reason: "user_idle" };
  }

  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const notifications = deps.notifications || (typeof chrome !== "undefined" ? chrome.notifications : null);
  const runtime = deps.runtime || (typeof chrome !== "undefined" ? chrome.runtime : null);

  await sleep(NUDGE_DELAY_MS);

  const delivery = await resolveDelivery(storage);
  const wantsOs = delivery === "os" || delivery === "both";
  const wantsBanner = delivery === "in_page" || delivery === "both";

  // Always persist the pending context BEFORE either delivery mechanism
  // fires — both routes' Add-to-goals path reads from it and we don't
  // want a race where the user clicks the button before storage settles.
  await storage.set(`${PENDING_NUDGE_PREFIX}${tabId}`, {
    url,
    title,
    suggestedGoal: extractTopic(title),
    ts: Date.now(),
  });

  let osFired = false;
  let bannerFired = false;
  let notifId = null;

  if (wantsOs && notifications && notifications.create) {
    notifId = notificationIdFor(tabId);
    try {
      await notifications.create(notifId, {
        type: "basic",
        iconUrl: runtime && runtime.getURL ? runtime.getURL(ICON_PATH) : ICON_PATH,
        title: NOTIFICATION_TITLE,
        message: nudge,
        buttons: [{ title: "Add to goals" }, { title: "Dismiss" }],
        requireInteraction: false,
      });
      osFired = true;
    } catch {
      // OS path can fail silently if Chrome notifications are off at
      // the macOS level — the in-page banner is now the primary surface.
    }
  }

  if (wantsBanner) {
    bannerFired = await _injectOverlay(tabId, nudge, deps);
  }

  // Spoken nudge — opt-in. Reads the saved setting + the user's tone
  // each fire so a tone change in Settings takes effect immediately
  // without a page reload. Errors here don't fail the nudge; the
  // visual surfaces have already done the real work.
  //
  // When the overlay surface is active (the new default — see
  // NUDGE_USE_LEGACY_BANNER), TTS is suppressed by default to avoid
  // colliding with the cats-herded video's own audio. A user who
  // explicitly wants both can opt in via `spokenNudgeWithOverlay` on
  // their profile.
  try {
    if (await storage.getNudgeAudioEnabled()) {
      const profile = await storage.getProfile();
      const overlayActive = bannerFired && !NUDGE_USE_LEGACY_BANNER;
      const allowDuringOverlay =
        profile && profile.spokenNudgeWithOverlay === true;
      if (!overlayActive || allowDuringOverlay) {
        await speakNudge(nudge, profile.tone, deps);
      }
    }
  } catch {
    /* never let a TTS hiccup break the nudge fire path */
  }

  // Record the nudge if any surface fired (or if we tried with both off
  // and got nothing — still mark the throttle so we don't re-attempt).
  await recordNudge(storage, domain);

  if (!osFired && !bannerFired) {
    return {
      fired: false,
      reason: "no_delivery_succeeded",
      delivery,
      osFired,
      bannerFired,
    };
  }
  return { fired: true, delivery, osFired, bannerFired, notifId };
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

  // Pending context is consumed once per nudge, regardless of which
  // button the user clicked. Run cleanup in a finally so the entry
  // can't leak even if the prefill write throws.
  try {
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
  } finally {
    if (storage && typeof storage.clearPendingNudge === "function") {
      await storage.clearPendingNudge(tabId).catch(() => {});
    }
  }
}
