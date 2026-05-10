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
  BADGE_COLOR_NEEDS_GOAL,
  BADGE_TEXT_NEEDS_GOAL,
  HOST_DENYLIST,
  RECENT_EVENTS_FOR_REQUEST,
  SCHEME_DENYLIST,
  TAB_UPDATE_DEBOUNCE_MS,
  THROTTLE_WINDOW_MS,
} from "./lib/config.js";
import { isEssentialUrl } from "./lib/essential-domains.js";
import { fireNudge, handleNudgeButtonClick } from "./lib/nudge.js";
import { Storage } from "./lib/storage.js";
import { canonicalizeUrl } from "./lib/url-canonical.js";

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

export function buildRequestBody(tab, goals, recentEvents, userProfile) {
  const body = {
    url: tab.url,
    page_title: tab.title || tab.url,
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

// Top-level guard so the test harness can import this module without
// registering listeners against a non-existent chrome.* runtime.
if (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status !== "complete") return;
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
  // OS notification uses (write goal_prefill, open options).
  if (chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.type !== "nudge_banner_action") return undefined;
      handleBannerAction(new Storage(), msg, sender)
        .then((r) => sendResponse(r))
        .catch((err) => {
          console.warn("[herding-cats] banner action failed", err);
          sendResponse({ ok: false, error: String(err) });
        });
      return true; // keep the message channel open for async sendResponse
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

  const goals = await storage.getGoals();
  if (!goals || goals.length === 0) {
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
  const body = buildRequestBody(tab, goals, recent, profile);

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
      page_title: tab.title || tab.url,
      classification: result.classification,
      reasoning: result.reason,
      timestamp: new Date().toISOString(),
    });

    if (typeof chrome !== "undefined" && chrome.action && chrome.action.setBadgeText) {
      await chrome.action.setBadgeText({ tabId, text: "" });
    }

    // Fire the nudge if the LLM produced one. Internal checks (null
    // nudge, throttle, essentiality) live inside fireNudge so this call
    // site stays a one-liner. Don't await — the 5 s delay would block
    // the next navigation handler; let it run in the background.
    if (result && result.classification === "UNPRODUCTIVE" && result.nudge) {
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
