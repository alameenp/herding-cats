// MV3 background service worker. Listens for tab navigations and calls the
// backend to classify the page. Pure logic (URL filter, throttle, request
// builder) is exported so the tests can hit it without a real worker context.

import {
  HerdingCatsAPI,
  QuotaExceededError,
  ServiceDegradedError,
} from "./lib/api.js";
import { getCached, setCached } from "./lib/classification-cache.js";
import {
  AUTO_SUMMARY_DEFAULT_TIME,
  BADGE_COLOR_NEEDS_GOAL,
  BADGE_TEXT_NEEDS_GOAL,
  HOST_DENYLIST,
  PAGE_TITLE_MAX_CHARS,
  RECENT_EVENTS_FOR_REQUEST,
  SCHEME_DENYLIST,
  TAB_UPDATE_DEBOUNCE_MS,
  THROTTLE_WINDOW_MS,
} from "./lib/config.js";
import { isEssentialUrl } from "./lib/essential-domains.js";
import {
  endSession,
  getActiveSession,
  getTodaysFocus,
  maybeFireBreakSuggestion,
  maybeFireCelebration,
  startSession,
  todayKey,
} from "./lib/focus-tracker.js";
import { setupIdleListener } from "./lib/idle.js";
import { fireNudge, handleNudgeButtonClick } from "./lib/nudge.js";
import { Storage } from "./lib/storage.js";
import {
  STRICT_SCHEDULE_ALARM,
  applySchedulesNow,
  wireUpScheduleAlarms,
} from "./lib/strict-schedule.js";
import { canonicalizeUrl, trimForLLM } from "./lib/url-canonical.js";

const DAILY_SUMMARY_ALARM = "daily_summary";
const LAST_SUMMARY_KEY = "last_summary";
const SUMMARY_NOTIFICATION_PREFIX = "summary-";

// Synthetic result the static essential filter writes to the per-tab cache.
// The LLM path produces the same shape but with `essentiality_source: "llm"`
// — both are read identically by the popup.
function _essentialStaticResult() {
  return {
    classification: "ESSENTIAL",
    confidence: 1.0,
    reason:
      "Essential service — banking, government, healthcare, payment, etc.",
    matched_goal: null,
    is_essential: true,
    essentiality_source: "static_list",
  };
}

// Resolve the page_title we persist into the recent-events ring buffer.
// Falling back to the full URL (the old behavior) used to bypass the
// backend's PageTitle length validator: a 2 KB URL pasted into page_title
// 422'd /predict for every subsequent navigation until the bad event
// rotated out. Hostname is the safe degraded value when there's no title.
export function _safePageTitle(tab) {
  if (tab && typeof tab.title === "string") {
    const trimmed = tab.title.trim();
    if (trimmed.length > 0) return trimmed.slice(0, PAGE_TITLE_MAX_CHARS);
  }
  try {
    return new URL(tab.url).hostname;
  } catch {
    return "";
  }
}

export function shouldClassifyUrl(url) {
  if (!url || typeof url !== "string") return false;
  if (!/^https?:\/\//i.test(url)) return false;
  for (const scheme of SCHEME_DENYLIST) {
    if (url.startsWith(scheme)) return false;
  }
  try {
    const u = new URL(url);
    if (HOST_DENYLIST.includes(u.hostname)) return false;
  } catch {
    return false;
  }
  return true;
}

// Throttle helper. `recent` is a Map<tabId, {url, ts}>. Returns true if the
// caller should skip classification because the same (tab, url) was just done.
export function shouldThrottle(tabId, url, recent, now, windowMs = THROTTLE_WINDOW_MS) {
  const entry = recent.get(tabId);
  if (!entry) return false;
  if (entry.url !== url) return false;
  return now - entry.ts < windowMs;
}

export function recordClassification(tabId, url, recent, now) {
  recent.set(tabId, { url, ts: now });
}

// Build the /predict request body for a tab. Shrinks the URL via
// trimForLLM and caps the title at PAGE_TITLE_MAX_CHARS — both
// payload-side trims that don't affect anything the extension keeps in
// chrome.storage.local. The full URL is preserved in tab.url (callers
// log it via storage.addEvent), and the full title stays under
// tab.title. Only what the backend sees is trimmed.
export function buildRequestBody(tab, goals, recentEvents, userProfile) {
  const fullTitle = tab.title || tab.url;
  const trimmedTitle = fullTitle.slice(0, PAGE_TITLE_MAX_CHARS).trim();
  const trimmedUrl = trimForLLM(tab.url);
  const body = {
    url: trimmedUrl,
    page_title: trimmedTitle,
    goals,
    recent_events: (recentEvents || [])
      .slice(-RECENT_EVENTS_FOR_REQUEST)
      .map((e) => ({
        url: e.url,
        page_title: e.page_title,
        classification: e.classification,
        reasoning: e.reasoning || null,
        timestamp: e.timestamp,
      })),
  };
  // The API client also drops empty-name profiles, but doing it here too
  // keeps buildRequestBody contract-correct for tests that snapshot it.
  if (userProfile && userProfile.name && userProfile.name.length > 0) {
    body.user_profile = {
      name: userProfile.name,
      tone: userProfile.tone || "gentle",
    };
  }
  return body;
}

// In-memory throttle map. Service workers can be evicted; if that happens the
// map resets, which is fine — at worst we re-classify once.
const recentByTab = new Map();

// In-memory debounce timers, keyed by tabId. SPAs fire chrome.tabs.onUpdated
// multiple times per page load; we coalesce those into a single
// handleTabUpdate call against the *last* tab object seen in the window.
// Same eviction reasoning as recentByTab — losing this on worker restart
// just means the next onUpdated burst gets debounced from scratch.
const pendingUpdates = new Map();

// Schedule (or reschedule) a handleTabUpdate for a tab. Each call resets the
// timer for that tab; the inner handler only fires once the burst settles.
// Exported so tests can drive it directly with vi.useFakeTimers() instead of
// having to fake chrome.tabs.onUpdated.
export function debouncedTabUpdate(tabId, tab, deps = {}) {
  const handler = deps.handler || handleTabUpdate;
  const windowMs =
    deps.windowMs == null ? TAB_UPDATE_DEBOUNCE_MS : deps.windowMs;

  const existing = pendingUpdates.get(tabId);
  if (existing) clearTimeout(existing);

  const t = setTimeout(() => {
    pendingUpdates.delete(tabId);
    Promise.resolve(handler(tabId, tab, deps)).catch((err) => {
      console.warn("[herding-cats] tab update handler failed", err);
    });
  }, windowMs);
  pendingUpdates.set(tabId, t);
}

// Cancel any pending debounced update for a tab. Called from
// chrome.tabs.onRemoved so a closed tab doesn't fire a stale handler
// 3 s later against a stale tab object.
export function cancelPendingTabUpdate(tabId) {
  const t = pendingUpdates.get(tabId);
  if (t) clearTimeout(t);
  pendingUpdates.delete(tabId);
}

// ---------------------------------------------------------------------------
// Strict mode helper — group the user's open tabs by their cached
// classification so the redirect page can render "switch to one of
// these" cards. Pure: takes already-fetched tabs + the cache dict, no
// chrome.* deps. The message handler in the listener block below owns
// the I/O.
//
// `cache` is the raw classification_cache dict (see
// lib/classification-cache.js for the shape). Expired entries are
// treated as if cached — the spec calls out "show what's cached" so
// a stale-but-known verdict beats hiding the tab entirely.
//
// Bucket rules:
//   * PRODUCTIVE cached       → productive bucket
//   * NEUTRAL cached          → neutral bucket
//   * cache miss / unknown    → neutral bucket with matched_goal: null
//   * UNPRODUCTIVE / ESSENTIAL → skipped (UNPRODUCTIVE is what we just
//                                redirected away from; ESSENTIAL pages
//                                like banking aren't "what you should
//                                be doing now" either)
//
// Tabs without a classifiable URL (chrome://, file://, denylist) are
// skipped via shouldClassifyUrl. The current tab (`opts.skipTabId`)
// and other-window incognito tabs are skipped explicitly.
// ---------------------------------------------------------------------------

export function groupTabsByClassification(tabs, cache, opts = {}) {
  const skipTabId = opts.skipTabId == null ? null : opts.skipTabId;
  const allowIncognito = Boolean(opts.allowIncognito);
  const canon = opts.canonicalize || canonicalizeUrl;
  const productive = [];
  const neutral = [];

  for (const tab of tabs || []) {
    if (!tab || typeof tab !== "object") continue;
    if (tab.id == null) continue;
    if (skipTabId != null && tab.id === skipTabId) continue;
    if (tab.incognito && !allowIncognito) continue;
    if (!shouldClassifyUrl(tab.url)) continue;

    let canonical;
    try {
      canonical = canon(tab.url);
    } catch {
      continue;
    }
    const entry = cache ? cache[canonical] : null;
    const result = entry && entry.result ? entry.result : null;
    const cls = result ? result.classification : null;

    // Skip the two buckets that don't belong in "switch to this".
    if (cls === "UNPRODUCTIVE" || cls === "ESSENTIAL") continue;

    const card = {
      tabId: tab.id,
      windowId: tab.windowId,
      url: tab.url,
      title: tab.title || "",
      favIconUrl: tab.favIconUrl || "",
      hostname: _safeHostname(tab.url),
      matched_goal: result && result.matched_goal ? result.matched_goal : null,
    };

    if (cls === "PRODUCTIVE") productive.push(card);
    else neutral.push(card);
  }

  return { productive, neutral };
}

function _safeHostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Strict mode — opt-in "nuclear" redirect for UNPRODUCTIVE pages.
// ---------------------------------------------------------------------------

const STRICT_COOLDOWN_PREFIX = "strict_cooldown_";
const STRICT_LAST_NUDGE_PREFIX = "strict_last_nudge_";

// Pure cooldown writer for the overlay "Stay on this page" path.
// Reuses the strict-mode cooldown prefix + the user-configured
// `strictModeCooldownMs` (default 5 min) so an intervene click from
// the overlay and a "Back to my page" click from the strict redirect
// observe the same per-domain quiet window. Exported for testability.
export async function recordOverlayCooldown(storage, domain, now = Date.now()) {
  if (!domain || typeof domain !== "string") return false;
  const settings = await storage.getSettings();
  const cooldownMs = Number(settings.strictModeCooldownMs) || 5 * 60 * 1000;
  await storage.set(`${STRICT_COOLDOWN_PREFIX}${domain}`, now + cooldownMs);
  return true;
}

function _hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

// Inspect the classification result + settings and decide whether to
// hijack the tab. Returns { handled, action } so the caller can skip
// its default fireNudge when strict mode took over. action is one of:
//   * "noop"           — strict mode disabled, or result didn't trigger
//   * "redirect"       — tab navigated to strict.html (return early)
//   * "cooldown_nudge" — extra-frequency nudge fired during the window
//   * "cooldown_skip"  — in cooldown but the per-domain frequency
//                         throttle blocked the extra nudge (no-op)
//
// Pure: derive the effective classification given strict-mode state.
//
// In strict mode, NEUTRAL pages that are `is_distracting` AND not
// `is_essential` get promoted to UNPRODUCTIVE behaviour — the user
// explicitly asked for tight focus, and mild-drift surfaces (news
// scroll, casual social, algorithmic feeds without a clear goal
// mismatch) should still trigger the nudge / redirect path.
//
// Essential services are NEVER promoted (banking and healthcare stay
// NEUTRAL even in strict mode). PRODUCTIVE pages are never promoted;
// they're the user's goal-aligned activity. Outside strict mode the
// classification passes through unchanged.
//
// Exported so the test suite can drive it directly without a chrome.*
// runtime.
export function effectiveClassification(result, strictModeEnabled) {
  if (!result) return null;
  if (!strictModeEnabled) return result.classification;
  if (
    result.classification === "NEUTRAL" &&
    result.is_distracting === true &&
    result.is_essential !== true
  ) {
    return "UNPRODUCTIVE";
  }
  return result.classification;
}

// Generic fallback nudge text for the strict-mode cooldown path when
// a NEUTRAL page was promoted to UNPRODUCTIVE behaviour. Promoted
// pages have `result.nudge: null` (the LLM only writes nudges for
// classifications that were UNPRODUCTIVE before promotion). The
// fallback is intentionally tone-neutral; if we wanted per-tone
// variants later, this is the call site to extend.
function _strictModeFallbackNudge() {
  return "Strict mode is on — close this and get back to your goals.";
}

// Exported so tests can drive it directly without standing up a full
// chrome.* environment via the deps injection pattern.
export async function maybeHandleStrictMode(
  storage,
  tabId,
  tab,
  result,
  deps = {},
) {
  const settings = await storage.getSettings();
  // OFF mode short-circuits the strict-redirect path entirely. Classification
  // still ran (the caller already wrote tabResult + event); we just don't act
  // on it. Same intent as the fireNudge guard below — tracking, no
  // interruption.
  if (settings.mode === "off") return { handled: false, action: "noop" };
  if (!settings.strictModeEnabled) return { handled: false, action: "noop" };
  // Essential pages always win — the user is paying their bills, not
  // doomscrolling. Only the LLM verdict's is_essential flag is checked
  // here; the static essential filter short-circuited even earlier in
  // handleTabUpdate, so by the time we reach this code path the page
  // wasn't on the static list.
  //
  // The gate now reads the EFFECTIVE classification — strict mode
  // promotes NEUTRAL+is_distracting pages to UNPRODUCTIVE so they hit
  // the same nudge / redirect path. Without promotion, mild-drift
  // surfaces like news.ycombinator.com slid through strict mode
  // silently.
  const effectiveCls = effectiveClassification(result, true);
  if (effectiveCls !== "UNPRODUCTIVE") {
    return { handled: false, action: "noop" };
  }
  if (result.is_essential) return { handled: false, action: "noop" };

  const domain = _hostnameOf(tab.url);
  if (!domain) return { handled: false, action: "noop" };
  const now = (deps.now || Date.now)();
  const cooldownExpiry = await storage.get(`${STRICT_COOLDOWN_PREFIX}${domain}`);

  if (cooldownExpiry && Number(cooldownExpiry) > now) {
    // In cooldown — the user already opted to keep browsing. Fire a
    // higher-frequency nudge (still per-domain throttled, just on a
    // 90 s window instead of 1 hr). Bypass fireNudge's default
    // throttle via the new ignoreDomainThrottle flag.
    const lastNudgeKey = `${STRICT_LAST_NUDGE_PREFIX}${domain}`;
    const lastNudge = Number(await storage.get(lastNudgeKey)) || 0;
    if (now - lastNudge <= settings.strictModeNudgeFrequencyMs) {
      return { handled: true, action: "cooldown_skip" };
    }
    // Strict-mode-promoted NEUTRAL pages have `result.nudge: null` (the
    // backend only generates nudges for pages classified UNPRODUCTIVE
    // before promotion). Fall back to a generic line so the cooldown
    // nudge still fires for those — silence on a promoted page would
    // defeat the point of promotion.
    const nudgeText = result.nudge || _strictModeFallbackNudge();
    const nudgeDeps = { ...(deps.nudgeDeps || {}), ignoreDomainThrottle: true };
    // Don't await — same rationale as the regular fireNudge call.
    fireNudge(
      storage,
      { tabId, url: tab.url, title: tab.title || "", nudge: nudgeText },
      nudgeDeps,
    ).catch((err) => {
      console.warn("[herding-cats] strict-mode cooldown nudge failed", err);
    });
    await storage.set(lastNudgeKey, now);
    return { handled: true, action: "cooldown_nudge" };
  }

  // Outside cooldown → redirect the tab. The strict page reads ?return
  // for the bounce-back URL and shows the user's active goals. Tests
  // inject deps.tabsUpdate / deps.runtimeGetURL.
  const tabsUpdate =
    deps.tabsUpdate ||
    (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.update
      ? chrome.tabs.update.bind(chrome.tabs)
      : null);
  const runtimeGetURL =
    deps.runtimeGetURL ||
    (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL
      ? chrome.runtime.getURL.bind(chrome.runtime)
      : (path) => path);
  if (!tabsUpdate) return { handled: false, action: "noop" };
  const target = `${runtimeGetURL("strict/strict.html")}?return=${encodeURIComponent(tab.url)}`;
  try {
    await tabsUpdate(tabId, { url: target });
  } catch (err) {
    console.warn("[herding-cats] strict-mode redirect failed", err);
    return { handled: false, action: "noop" };
  }
  return { handled: true, action: "redirect" };
}

// End the current focus session (if any) and fire the celebration /
// break notifications when total daily PRODUCTIVE minutes crosses a
// threshold. Exported so the test suite can drive it directly without
// a chrome.* env.
//
// Threshold checks ONLY run when the just-ended session was PRODUCTIVE
// — UNPRODUCTIVE / NEUTRAL / ESSENTIAL sessions don't add to the
// productive total, so nothing could cross a threshold. Skipping the
// call avoids a redundant pair of storage reads on those sessions.
//
// endSession returns { productiveTotalBefore, productiveTotalAfter,
// classification, dateKey, ... }; we hand those directly to the
// celebration / break-suggestion functions, which threshold-check on
// the totals (not on per-goal minutes — see lib/focus-tracker.js docs).
export async function endSessionAndCheckThresholds(storage, deps = {}) {
  const ended = await endSession(storage, deps);
  // The threshold check only matters when the productive-total bucket
  // actually moved. That excludes:
  //   - sessions with no active session (productiveTotalBefore undefined)
  //   - UNPRODUCTIVE / NEUTRAL / ESSENTIAL sessions (bucket unchanged)
  //   - zero-duration sessions
  // It INCLUDES PRODUCTIVE sessions without a matched_goal — those
  // still credit minutes to the productive total even though `goal`
  // comes back null. Gating on the total movement (not on `ended.goal`
  // or `ended.minutes`) is what catches that case.
  const before = ended.productiveTotalBefore;
  const after = ended.productiveTotalAfter;
  if (before == null || after == null || after <= before) return ended;

  const args = {
    beforeTotalProductive: before,
    afterTotalProductive: after,
    dateKey: ended.dateKey,
  };
  await maybeFireCelebration(storage, args, deps);
  await maybeFireBreakSuggestion(storage, args, deps);
  return ended;
}

// ---------------------------------------------------------------------------
// Daily summary alarm (8 PM local time)
// ---------------------------------------------------------------------------

// Returns the timestamp of the next 8:00 PM local time. If we're already
// past 8 PM today, returns 8 PM tomorrow. Pure helper so tests can drive
// it with an injected `now`. Kept for back-compat with the existing
// daily-summary tests; production code goes through nextSummaryTime so
// the user-configured time is honored.
export function nextEightPm(now = new Date()) {
  return nextSummaryTime(now, "20:00");
}

// Generic version of nextEightPm — `hhmm` is "HH:MM" 24-hr local. Falls
// back to the spec default if the input is malformed so a typo'd
// settings value can never break the alarm.
export function nextSummaryTime(now = new Date(), hhmm = AUTO_SUMMARY_DEFAULT_TIME) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm || "");
  const hour = m ? Number(m[1]) : 20;
  const minute = m ? Number(m[2]) : 0;
  const target = new Date(now);
  target.setHours(hour, minute, 0, 0);
  if (target <= now) target.setDate(target.getDate() + 1);
  return target.getTime();
}

// Run the end-of-day summary. Reads today's events / focus_log / goals /
// profile from storage, calls /summary, writes the response under
// last_summary, fires a notification linking to the options Stats tab.
// Empty events skip the backend call entirely (mirrors summarizer's
// quiet-day path) so we don't burn an LLM-quota slot on truly idle days.
//
// `deps.source` is "manual" or "auto" — drives which quota counter
// gets bumped on success. Defaults to "auto" since the alarm is the
// historical caller; the manual button in options.js passes "manual".
export async function runDailySummary(deps = {}) {
  const storage = deps.storage || new Storage();
  const source = deps.source || "auto";
  const today = todayKey((deps.now || Date.now)());

  // Auto-fire defenses: if the user already triggered a manual run today
  // (or a previous auto already ran), skip. Manual calls bypass — the
  // user explicitly asked for it and the per-day cap is enforced by
  // canManuallySummarize at the call site.
  if (source === "auto") {
    const lastSummary = await storage.get(LAST_SUMMARY_KEY);
    if (lastSummary && lastSummary.date === today) {
      return { skipped: true, reason: "already_summarized_today" };
    }
    const quota = await storage.getSummaryQuota(deps);
    if (quota.auto > 0) {
      return { skipped: true, reason: "auto_already_fired_today" };
    }
  }

  const events = await storage.getEvents();
  const todays = (events || []).filter((e) => {
    if (!e || !e.timestamp) return false;
    return String(e.timestamp).startsWith(today);
  });

  if (todays.length === 0) {
    return { skipped: true, reason: "no_events" };
  }

  const focusLog = await getTodaysFocus(storage, deps);
  // Only goals that are still active today are relevant to the summary.
  // Backend wants a list[str], so map down before sending.
  const activeGoals = await storage.getActiveGoals(deps);
  const profile = await storage.getProfile();

  const api = deps.api || (await HerdingCatsAPI.fromStorage(storage));
  let resp;
  try {
    resp = await api.summary({
      events: todays,
      focus_log: focusLog,
      active_goals: activeGoals.map((g) => g.text),
      user_profile: profile,
    });
  } catch (err) {
    console.warn("[herding-cats] daily summary failed", err);
    return { skipped: true, reason: "api_error", error: String(err) };
  }

  await storage.set(LAST_SUMMARY_KEY, { date: today, ...resp });
  // Bump quota only on success — failures shouldn't burn the user's
  // remaining manual slots or the single auto slot.
  await storage.incrementSummaryQuota(source, deps);

  // Fire notification — clicking opens the options page at the Stats tab,
  // which knows how to render last_summary (see options/options.js).
  const notifications =
    deps.notifications ||
    (typeof chrome !== "undefined" ? chrome.notifications : null);
  const runtime =
    deps.runtime || (typeof chrome !== "undefined" ? chrome.runtime : null);
  if (notifications && notifications.create) {
    try {
      await notifications.create(`${SUMMARY_NOTIFICATION_PREFIX}${today}`, {
        type: "basic",
        iconUrl:
          runtime && runtime.getURL
            ? runtime.getURL("icons/icon-128.png")
            : "icons/icon-128.png",
        title: "Your day, summarized →",
        message: resp.summary
          ? resp.summary.split("\n\n")[0].slice(0, 120)
          : "Click to view today's review.",
        requireInteraction: false,
      });
    } catch {
      /* swallow — notification failures shouldn't fail the summary write */
    }
  }
  return { skipped: false, summary: resp };
}

// Schedule the next auto-summary alarm. Honors the user's configured
// time (settings.autoSummaryTime) and falls back to the spec default.
// Idempotent — chrome.alarms.create with the same name overwrites the
// existing one, so calling this from onSave / onAlarm-fire is safe.
async function scheduleDailySummaryAlarm() {
  if (typeof chrome === "undefined" || !chrome.alarms) return;
  let when = nextSummaryTime();
  try {
    const storage = new Storage();
    const hhmm = await storage.getAutoSummaryTime();
    when = nextSummaryTime(new Date(), hhmm);
  } catch {
    /* If storage isn't ready (very early on install), the default is fine. */
  }
  chrome.alarms.create(DAILY_SUMMARY_ALARM, { when });
}

// Top-level guard so the test harness can import this module without
// registering listeners against a non-existent chrome.* runtime.
if (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    // Fire on EITHER a full-page complete (regular navigation) OR a
    // pushState URL change (SPA routing — YouTube clicking a video from
    // search results, Twitter scrolling between tweets, etc.). For SPA
    // changes Chrome fires this listener with changeInfo.url set but
    // changeInfo.status NOT "complete"; the prior status-only guard
    // skipped those events and the user had to reload the page to get
    // a fresh classification. The TAB_UPDATE_DEBOUNCE_MS debounce
    // downstream coalesces rapid successive URL changes so we don't
    // over-classify on every keystroke in a search bar.
    if (changeInfo.status !== "complete" && !changeInfo.url) return;
    debouncedTabUpdate(tabId, tab);
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    cancelPendingTabUpdate(tabId);
    recentByTab.delete(tabId);
    const storage = new Storage();
    storage.clearTabResult(tabId).catch(() => {});
    // Closing the tab without interacting with the nudge would otherwise
    // leak `pending_nudge_<tabId>` forever. Same for the throttle map
    // entry above.
    storage.clearPendingNudge(tabId).catch(() => {});
    // End the focus session if the tab being closed was the active one.
    // Other-tab closes don't credit time — guard with the active session
    // tabId so a background-tab close while a focused tab is still being
    // worked on doesn't prematurely accrue minutes.
    const active = getActiveSession();
    if (active && active.tabId === tabId) {
      endSessionAndCheckThresholds(storage).catch(() => {});
    }
  });

  // Tab focus change → previous session ends. We don't restart here;
  // the next handleTabUpdate (or onActivated against a tab whose
  // classification we already cached) will start the new session.
  if (chrome.tabs.onActivated) {
    chrome.tabs.onActivated.addListener(() => {
      endSessionAndCheckThresholds(new Storage()).catch(() => {});
    });
  }

  // Browser lost focus entirely (cmd-tab to another app) → end session.
  // chrome.windows.WINDOW_ID_NONE is the documented signal for "no window
  // is focused". Some test/headless contexts don't expose chrome.windows;
  // guard accordingly.
  if (chrome.windows && chrome.windows.onFocusChanged) {
    chrome.windows.onFocusChanged.addListener((windowId) => {
      const NONE =
        (chrome.windows && chrome.windows.WINDOW_ID_NONE) || -1;
      if (windowId === NONE) {
        endSessionAndCheckThresholds(new Storage()).catch(() => {});
      }
    });
  }

  // Idle subscription. Going idle/locked ends the session immediately
  // (so a 25 min "focus" that was actually 24 min + a coffee break
  // doesn't get credit for the coffee break). Coming back to active is
  // a no-op here — the next page interaction will re-classify and
  // restart the session.
  setupIdleListener((state) => {
    if (state === "idle" || state === "locked") {
      endSessionAndCheckThresholds(new Storage()).catch(() => {});
    }
  });

  // Notification action buttons. Both buttons clear the notification;
  // button 0 ("Add to goals") also writes goal_prefill to storage and
  // opens the options page. Logic lives in lib/nudge.js so it's testable.
  if (chrome.notifications && chrome.notifications.onButtonClicked) {
    chrome.notifications.onButtonClicked.addListener((notifId, btnIdx) => {
      handleNudgeButtonClick(new Storage(), notifId, btnIdx).catch((err) => {
        console.warn("[herding-cats] nudge button click failed", err);
      });
    });
  }

  // In-page banner action button. The injected nudge banner sends a
  // chrome.runtime.sendMessage when its buttons are clicked. The
  // service worker translates that into the same Add-to-goals path the
  // OS notification uses (write goal_prefill, open options). The same
  // listener also handles the options-page "settings saved" nudge so we
  // can reschedule the auto-summary alarm against the new time.
  if (chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || typeof msg.type !== "string") return undefined;
      if (msg.type === "reschedule_daily_summary") {
        scheduleDailySummaryAlarm()
          .then(() => sendResponse({ ok: true }))
          .catch((err) => sendResponse({ ok: false, error: String(err) }));
        return true;
      }
      if (msg.type === "nudge_banner_action") {
        handleBannerAction(new Storage(), msg, sender)
          .then((r) => sendResponse(r))
          .catch((err) => {
            console.warn("[herding-cats] banner action failed", err);
            sendResponse({ ok: false, error: String(err) });
          });
        return true; // keep the message channel open for async sendResponse
      }
      if (msg.type === "nudge_overlay_action" || msg.type === "nudge_overlay_intervene") {
        // Overlay v2 sends `nudge_overlay_action` with an `action`
        // discriminator. The legacy `nudge_overlay_intervene` message
        // type (PR #109's v1 overlay) is treated as `dismiss` for
        // backward compatibility — an unreloaded demo Chrome still
        // running the v1 content script will set the cooldown correctly.
        const action =
          msg.type === "nudge_overlay_intervene"
            ? "dismiss"
            : (msg.action && String(msg.action)) || "dismiss";
        const domain =
          (msg.domain && String(msg.domain)) ||
          (() => {
            try {
              return new URL(msg.url || "").hostname;
            } catch {
              return "";
            }
          })();

        (async () => {
          try {
            // All active engagements share the same 5-min strict-mode
            // cooldown. Passive timeout (countdown reaches 0 without a
            // click) sends no message, so this handler isn't reached
            // and no cooldown is set — which is the intended distinction.
            const cooldownOk = await recordOverlayCooldown(new Storage(), domain);

            if (action === "add_to_goals") {
              // Same downstream path the OS-notification "Add to goals"
              // button uses (write goal_prefill, open options page).
              // The injected overlay's `sender.tab` is the host tab,
              // so handleBannerAction can look up the pending nudge
              // context that was written by fireNudge.
              const result = await handleBannerAction(
                new Storage(),
                { type: "nudge_banner_action", action: "add_to_goals", title: msg.title },
                sender,
              );
              sendResponse({ ok: cooldownOk, action, ...result });
              return;
            }

            sendResponse({ ok: cooldownOk, action });
          } catch (err) {
            console.warn("[herding-cats] overlay action failed", err);
            sendResponse({ ok: false, error: String(err) });
          }
        })();
        return true;
      }
      if (msg.type === "GET_OPEN_TABS_CLASSIFIED") {
        // The strict page asks for this on load. We fan out to
        // chrome.tabs.query + chrome.storage.local in parallel, then
        // hand both into the pure grouper. sender.tab.id is the strict
        // page's own tab — skip it so the user can't "switch to" the
        // page they're already on.
        (async () => {
          try {
            const skipTabId = sender && sender.tab ? sender.tab.id : null;
            const allowIncognito =
              sender && sender.tab ? Boolean(sender.tab.incognito) : false;
            const [tabs, cache] = await Promise.all([
              chrome.tabs.query({}),
              new Storage().get("classification_cache", {}),
            ]);
            const grouped = groupTabsByClassification(tabs, cache || {}, {
              skipTabId,
              allowIncognito,
            });
            sendResponse({ ok: true, ...grouped });
          } catch (err) {
            sendResponse({
              ok: false,
              error: (err && err.message) || String(err),
            });
          }
        })();
        return true;
      }
      if (msg.type === "SWITCH_TO_TAB") {
        // Called from the strict page when the user clicks a card.
        // Activates the tab AND focuses its window — without the
        // window.update step, clicking a tab in another window just
        // activates it silently in the background.
        (async () => {
          try {
            const { tabId, windowId } = msg;
            if (typeof tabId !== "number") {
              sendResponse({ ok: false, error: "tabId required" });
              return;
            }
            await chrome.tabs.update(tabId, { active: true });
            if (typeof windowId === "number") {
              await chrome.windows.update(windowId, { focused: true });
            }
            sendResponse({ ok: true });
          } catch (err) {
            sendResponse({
              ok: false,
              error: (err && err.message) || String(err),
            });
          }
        })();
        return true;
      }
      if (msg.type === "hc_glossary_generate") {
        // Content scripts don't carry the BYO-key header, so they
        // forward the request through the worker and we build the
        // client here with the user's saved settings (URL + key).
        (async () => {
          try {
            const api = await HerdingCatsAPI.fromStorage(new Storage());
            const data = await api.generateDefinition(msg.body || {});
            sendResponse({ ok: true, data });
          } catch (err) {
            sendResponse({
              ok: false,
              error: (err && err.message) || String(err),
            });
          }
        })();
        return true;
      }
      return undefined;
    });
  }

  // Daily summary alarm — schedule on install/update and re-schedule
  // after each fire. We also call scheduleDailySummaryAlarm() right here
  // (top-level on worker start) so a user who never triggers an install
  // event still gets the alarm registered.
  if (chrome.alarms) {
    scheduleDailySummaryAlarm();
    if (chrome.runtime && chrome.runtime.onInstalled) {
      chrome.runtime.onInstalled.addListener(() => scheduleDailySummaryAlarm());
    }
    chrome.alarms.onAlarm.addListener(async (alarm) => {
      if (alarm.name === DAILY_SUMMARY_ALARM) {
        try {
          // Auto path — runDailySummary itself short-circuits if the
          // user already manually summarized today.
          await runDailySummary({ source: "auto" });
        } finally {
          await scheduleDailySummaryAlarm();
        }
        return;
      }
      if (alarm.name === STRICT_SCHEDULE_ALARM) {
        // Scheduled strict-mode transition. applySchedulesNow respects
        // any active manual override, then re-wireUp re-arms the next
        // alarm. Either step failing must NOT block the other — a
        // wireUp failure is recoverable (the next user-driven edit
        // re-wires), but a missed applySchedulesNow leaves the user
        // in the wrong state until the next transition.
        const storage = new Storage();
        try {
          await applySchedulesNow(storage);
        } catch (err) {
          console.warn("[herding-cats] applySchedulesNow failed", err);
        }
        try {
          await wireUpScheduleAlarms(storage);
        } catch (err) {
          console.warn("[herding-cats] wireUpScheduleAlarms failed", err);
        }
        return;
      }
    });
  }

  // Strict-schedule bootstrap on every service-worker boot. The alarm
  // itself persists across SW restarts (chrome.alarms guarantees that),
  // but if the SW was dead WHEN the alarm's `when` came up, Chrome
  // delivers the alarm immediately on wake. Calling applySchedulesNow
  // here catches the rarer case where the alarm fired and was handled
  // but the SW died mid-recompute — the state-on-disk gets reconciled
  // and the next alarm is re-armed.
  (async () => {
    try {
      const storage = new Storage();
      await applySchedulesNow(storage);
      await wireUpScheduleAlarms(storage);
    } catch (err) {
      console.warn("[herding-cats] strict-schedule bootstrap failed", err);
    }
  })();

  // Re-wire the alarm when the options page mutates the schedule list.
  // We only listen for changes to `strict_schedules` — every other
  // key would needlessly recompute. The applySchedulesNow call here
  // covers the case where an edit ADDS a schedule whose window already
  // includes "now": the alarm fires next, but the user expects the
  // state to flip immediately.
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(async (changes, area) => {
      if (area !== "local") return;
      if (!changes.strict_schedules) return;
      try {
        const storage = new Storage();
        await applySchedulesNow(storage);
        await wireUpScheduleAlarms(storage);
      } catch (err) {
        console.warn(
          "[herding-cats] strict-schedule re-wire on storage change failed",
          err,
        );
      }
    });
  }

  // Click handler for the summary notification — open the options Stats
  // tab where the rendered summary lives. parseSummaryNotificationId
  // ignores non-summary notifications (the nudge handler already runs
  // for those via onButtonClicked / onClicked).
  if (chrome.notifications && chrome.notifications.onClicked) {
    chrome.notifications.onClicked.addListener((notifId) => {
      if (typeof notifId !== "string" || !notifId.startsWith(SUMMARY_NOTIFICATION_PREFIX)) {
        return;
      }
      try {
        const url = chrome.runtime.getURL("options/options.html?tab=stats");
        chrome.tabs.create({ url });
        chrome.notifications.clear(notifId).catch(() => {});
      } catch (err) {
        console.warn("[herding-cats] summary notification click failed", err);
      }
    });
  }

  // Glossary context menus. Registered on install AND every worker
  // boot — chrome.contextMenus state survives suspend/resume but NOT
  // a full extension reload, and recreating with `id` that already
  // exists throws. removeAll() first keeps the dance idempotent.
  if (chrome.contextMenus) {
    const installMenus = () => {
      chrome.contextMenus.removeAll(() => {
        chrome.contextMenus.create({
          id: "herding-cats-root",
          title: "Herding Cats",
          contexts: ["all", "selection"],
        });
        chrome.contextMenus.create({
          id: "hc-add-to-glossary",
          parentId: "herding-cats-root",
          title: "Add to glossary",
          contexts: ["selection"],
        });
        chrome.contextMenus.create({
          id: "hc-lookup-in-glossary",
          parentId: "herding-cats-root",
          title: "Look up in my glossary",
          contexts: ["selection"],
        });
        chrome.contextMenus.create({
          id: "hc-open-glossary",
          parentId: "herding-cats-root",
          title: "Open glossary",
          contexts: ["all"],
        });
      });
    };
    installMenus();
    if (chrome.runtime && chrome.runtime.onInstalled) {
      chrome.runtime.onInstalled.addListener(installMenus);
    }

    chrome.contextMenus.onClicked.addListener((info, tab) => {
      if (!info || !info.menuItemId) return;
      if (info.menuItemId === "hc-open-glossary") {
        const url = chrome.runtime.getURL("glossary/glossary.html");
        chrome.tabs.create({ url }).catch(() => {});
        return;
      }
      // Both Add and Lookup forward the selected text + page metadata
      // to the content script, which owns the popup UI. The content
      // script is injected via manifest content_scripts; if for some
      // reason it isn't loaded (chrome:// page etc.), the
      // tabs.sendMessage rejects and we swallow.
      if (!tab || tab.id == null) return;
      const selectionText = String(info.selectionText || "").trim();
      if (!selectionText) return;
      const cmd =
        info.menuItemId === "hc-add-to-glossary"
          ? "ADD"
          : info.menuItemId === "hc-lookup-in-glossary"
            ? "LOOKUP"
            : null;
      if (!cmd) return;
      chrome.tabs
        .sendMessage(tab.id, {
          type: "hc_glossary",
          cmd,
          term: selectionText.slice(0, 100),
          url: tab.url || "",
          page_title: tab.title || "",
        })
        .catch((err) => {
          console.warn("[herding-cats] glossary sendMessage failed", err);
        });
    });
  }
}

async function handleBannerAction(storage, msg, sender) {
  const tabId = sender && sender.tab && sender.tab.id;
  // Pending context is consumed (or rejected) on every path here, so
  // clean it up once at the end regardless of branch — keeps the
  // dismiss/close/add_to_goals exits all symmetric.
  try {
    if (msg.action !== "add_to_goals") {
      return { ok: true, action: msg.action };
    }
    if (tabId == null) return { ok: false, error: "no tab id on sender" };

    const pending = await storage.get(`pending_nudge_${tabId}`);
    const suggested = (pending && pending.suggestedGoal) || _topicFromTitle(msg.title);
    if (!suggested) return { ok: true, action: "add_to_goals", prefilled: false };

    await storage.set("goal_prefill", suggested);
    if (chrome.runtime && chrome.runtime.openOptionsPage) {
      try {
        chrome.runtime.openOptionsPage();
      } catch {
        /* swallow */
      }
    }
    return { ok: true, action: "add_to_goals", prefilled: true };
  } finally {
    if (tabId != null) {
      await storage.clearPendingNudge(tabId).catch(() => {});
    }
  }
}

function _topicFromTitle(title) {
  return (title || "").split(/\s+/).filter(Boolean).slice(0, 6).join(" ").trim();
}

// Exported for tests so they can inject a fake storage/API and call this
// directly without standing up a chrome.* runtime. Production callers (the
// listener above) pass no `deps` and get the live wiring.
export async function handleTabUpdate(tabId, tab, deps = {}) {
  if (!shouldClassifyUrl(tab.url)) return;

  const storage = deps.storage || new Storage();
  if (!(await storage.isEnabled())) return;

  // OFF mode = pause everything. No /predict call, no event logging, no
  // tabResult write, no nudges, no strict redirect. Badge from the prior
  // classification stays until the user flips back to NORMAL/STRICT.
  const settings = await storage.getSettings();
  if (settings.mode === "off") return;

  // Static essentiality filter — short-circuits the entire predict path
  // (no cache lookup, no LLM call, no /predict request). Catches the
  // obvious cases (banks, .gov, MyChart) that should never see a nudge.
  // The LLM-derived `is_essential` flag in PredictResponse handles the
  // long tail (regional banks, niche health portals).
  if (isEssentialUrl(tab.url)) {
    await storage.setTabResult(tabId, {
      url: tab.url,
      title: tab.title || "",
      result: _essentialStaticResult(),
      ts: Date.now(),
    });
    return;
  }

  // Active goals only: completed goals + ones outside their date range
  // are excluded from the prompt. Same behaviour as "no goals at all"
  // when nothing is active — show the badge, skip the predict call.
  const activeGoals = await storage.getActiveGoals(deps);
  if (!activeGoals || activeGoals.length === 0) {
    // Nudge the user to add a goal so the popup shows a useful empty state.
    if (typeof chrome !== "undefined" && chrome.action && chrome.action.setBadgeText) {
      await chrome.action.setBadgeText({ tabId, text: BADGE_TEXT_NEEDS_GOAL });
      await chrome.action.setBadgeBackgroundColor({
        tabId,
        color: BADGE_COLOR_NEEDS_GOAL,
      });
    }
    return;
  }

  const canonical = canonicalizeUrl(tab.url);

  // Cache check first — cheap, no LLM call, prevents the YouTube-style
  // 5-15 calls per page that the per-tab throttle alone can't catch
  // (different tabs, repeated visits, SPA route shuffles within the
  // throttle window are all stopped here).
  const cached = await getCached(storage, canonical);
  if (cached) {
    await storage.setTabResult(tabId, {
      url: tab.url,
      title: tab.title || "",
      result: cached,
      ts: Date.now(),
      cached: true,
    });
    // Strict-mode redirect / nudge must run on cache hits too — otherwise
    // repeat visits within the 30 min cache TTL bypass strict mode silently.
    const strict = await maybeHandleStrictMode(
      storage,
      tabId,
      tab,
      cached,
      deps,
    );
    // OFF-mode guard: classification + tabResult still flow (popup verdict,
    // History view), but no nudges fire. Read settings once and gate both
    // the cache-hit and post-predict fireNudge call sites.
    const settingsForMode = await storage.getSettings();
    if (
      settingsForMode.mode !== "off" &&
      !strict.handled &&
      cached &&
      cached.classification === "UNPRODUCTIVE" &&
      cached.nudge
    ) {
      fireNudge(storage, {
        tabId,
        url: tab.url,
        title: tab.title || "",
        nudge: cached.nudge,
      }, deps.nudgeDeps).catch((err) => {
        console.warn("[herding-cats] fireNudge failed", err);
      });
    }
    return;
  }

  // Per-tab throttle as a second layer: if the same tab fires
  // tabs.onUpdated 3x in a second for one URL, only the first call
  // makes it past here.
  const throttleNow = (deps.now || Date.now)();
  if (shouldThrottle(tabId, tab.url, recentByTab, throttleNow)) return;

  const recent = await storage.getEvents();
  // Profile is optional — if the user hasn't set a name, the API client
  // will skip the user_profile field entirely and the backend uses its
  // own defaults ("you" + gentle).
  const profile = await storage.getProfile();
  // Backend contract is unchanged — list[str] of goal text. Goal objects
  // (id/dates/completedAt) stay client-side.
  const body = buildRequestBody(
    tab,
    activeGoals.map((g) => g.text),
    recent,
    profile,
  );

  try {
    const api = deps.api || (await HerdingCatsAPI.fromStorage(storage));
    const result = await api.predict(body);

    // Only record on success — failed predicts (network blip, 429, 503)
    // shouldn't keep this tab silent for 30 s. The next navigation will
    // retry immediately.
    recordClassification(tabId, tab.url, recentByTab, (deps.now || Date.now)());

    await storage.setTabResult(tabId, {
      url: tab.url,
      title: tab.title || "",
      result,
      ts: Date.now(),
    });
    await setCached(storage, canonical, result);
    await storage.addEvent({
      url: tab.url,
      page_title: _safePageTitle(tab),
      classification: result.classification,
      reasoning: result.reason,
      timestamp: new Date().toISOString(),
      is_distracting: Boolean(result.is_distracting),
    });

    if (typeof chrome !== "undefined" && chrome.action && chrome.action.setBadgeText) {
      await chrome.action.setBadgeText({ tabId, text: "" });
    }

    // Focus tracking: end any prior session (credit its accumulated time)
    // and start a new one against this classification. Only PRODUCTIVE
    // sessions with a matched_goal accrue minutes — endSession knows that.
    // Threshold-crossing notifications (celebration / break) fire from
    // endSessionAndCheckThresholds.
    await endSessionAndCheckThresholds(storage, deps);
    startSession(tabId, result.classification, result.matched_goal, deps);

    // Strict mode wins over the default nudge path when active. Returns
    // `handled: true` if it took action (either redirected the tab or
    // fired a cooldown-frequency nudge); we then skip the regular
    // fireNudge below because either (a) the user is being redirected
    // anyway or (b) a nudge already went out from the cooldown branch.
    const strict = await maybeHandleStrictMode(
      storage,
      tabId,
      tab,
      result,
      deps,
    );

    // Fire the nudge if the LLM produced one. Internal checks (null
    // nudge, throttle, essentiality) live inside fireNudge so this call
    // site stays a one-liner. Don't await — the 5 s delay would block
    // the next navigation handler; let it run in the background.
    // OFF mode short-circuits — tracking continues (we already wrote the
    // event above) but the user asked for quiet.
    const settingsForMode = await storage.getSettings();
    if (
      settingsForMode.mode !== "off" &&
      !strict.handled &&
      result &&
      result.classification === "UNPRODUCTIVE" &&
      result.nudge
    ) {
      fireNudge(storage, {
        tabId,
        url: tab.url,
        title: tab.title || "",
        nudge: result.nudge,
      }, deps.nudgeDeps).catch((err) => {
        console.warn("[herding-cats] fireNudge failed", err);
      });
    }
  } catch (err) {
    if (err instanceof QuotaExceededError) {
      await storage.setTabResult(tabId, {
        url: tab.url,
        title: tab.title || "",
        error: "quota",
        ts: Date.now(),
      });
    } else if (err instanceof ServiceDegradedError) {
      await storage.setTabResult(tabId, {
        url: tab.url,
        title: tab.title || "",
        error: "degraded",
        ts: Date.now(),
      });
    } else {
      // Network blip or unexpected error — log and move on. No retry: the
      // next navigation will trigger another attempt.
      console.warn("[herding-cats] predict failed", err);
    }
  }
}
