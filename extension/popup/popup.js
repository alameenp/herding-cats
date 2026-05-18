import {
  goalReviewClearAll,
  goalReviewSnooze,
  shouldRenderGoalReviewCard,
  todayLocal,
} from "../lib/goal-review.js";
import { Storage } from "../lib/storage.js";
import {
  _computeNextTransition,
  _currentStateFromSchedules,
  getSchedules,
} from "../lib/strict-schedule.js";

// "Scheduled until 5:00 PM"-style indicator at the top of the popup.
// Visible only when an enabled schedule is currently active AND there
// IS an upcoming transition (i.e. the active window will end). Hides
// itself otherwise — silence is the right default when nothing's on.
async function renderScheduleIndicator(storage) {
  const el = document.getElementById("scheduleIndicator");
  const textEl = document.getElementById("scheduleIndicatorText");
  if (!el || !textEl) return;
  try {
    const schedules = await getSchedules(storage);
    const now = new Date();
    const active = _currentStateFromSchedules(schedules, now);
    if (!active) {
      el.setAttribute("hidden", "");
      return;
    }
    const next = _computeNextTransition(schedules, now);
    if (!next) {
      el.setAttribute("hidden", "");
      return;
    }
    const until = new Date(next.at);
    const hh = until.getHours();
    const mm = until.getMinutes();
    const period = hh >= 12 ? "PM" : "AM";
    const h12 = hh % 12 === 0 ? 12 : hh % 12;
    const mmText = mm === 0 ? "" : `:${String(mm).padStart(2, "0")}`;
    textEl.textContent = `until ${h12}${mmText} ${period}`;
    el.removeAttribute("hidden");
  } catch {
    // Indicator is decorative; failure to render must NOT block the
    // rest of the popup.
    el.setAttribute("hidden", "");
  }
}

const STATES = [
  "result",
  "essential",
  "empty-no-goals",
  "empty-offline",
  "empty-disabled",
  "empty-no-result",
  "error-quota",
  "error-degraded",
];

// Tri-state mode contract — shared with options.js. Any value outside
// this set is treated as "normal" so a hand-edited junk value doesn't
// lock the user out of the popup UI.
const VALID_MODES = ["off", "normal", "strict"];

// Stamp the active class onto whichever mode-cat button matches the
// argument. Idempotent — safe to call on every render.
function _renderModeToggle(mode) {
  const buttons = document.querySelectorAll("#modeToggle .mode-cat");
  for (const btn of buttons) {
    const isActive = btn.dataset.mode === mode;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-checked", String(isActive));
  }
}

// Resolve the mode from current settings, migrating from the legacy
// `strictModeEnabled` boolean when a returning user has no `mode`
// field yet. Same logic options.js uses; the two surfaces share storage
// so whichever opens first persists the derived value and the other
// just reads it back.
//
// Exported so the migration logic is testable without a DOM.
export async function _resolveAndPersistMode(storage) {
  const raw = (await storage.get("settings", {})) || {};
  if (VALID_MODES.includes(raw.mode)) return raw.mode;
  const derived = raw.strictModeEnabled ? "strict" : "normal";
  await storage.setSettings({
    mode: derived,
    strictModeEnabled: derived === "strict",
  });
  return derived;
}

// Wire the click handler on each .mode-cat. Click persists both `mode`
// AND `strictModeEnabled` so the existing strict-schedule alarm code
// keeps working without refactor (Phase A invariant from options.js).
async function _initModeToggle(storage) {
  const initialMode = await _resolveAndPersistMode(storage);
  _renderModeToggle(initialMode);
  for (const btn of document.querySelectorAll("#modeToggle .mode-cat")) {
    btn.addEventListener("click", async () => {
      const next = btn.dataset.mode;
      if (!VALID_MODES.includes(next)) return;
      await storage.setSettings({
        mode: next,
        strictModeEnabled: next === "strict",
      });
      _renderModeToggle(next);
    });
  }
}

function show(stateId) {
  document.getElementById("loading")?.setAttribute("hidden", "");
  for (const s of STATES) {
    const el = document.getElementById(s);
    if (!el) continue;
    if (s === stateId) el.removeAttribute("hidden");
    else el.setAttribute("hidden", "");
  }
}

function renderResult(payload) {
  const cls = payload.result.classification;
  const el = document.getElementById("classification");
  el.textContent = cls;
  el.dataset.cls = cls;

  document.getElementById("reason").textContent = payload.result.reason || "";

  const matched = payload.result.matched_goal;
  if (matched) {
    document.getElementById("matchedGoalText").textContent = matched;
    document.getElementById("matchedGoal").removeAttribute("hidden");
  } else {
    document.getElementById("matchedGoal").setAttribute("hidden", "");
  }

  // Tiny "(cached)" hint when the service worker served this from the
  // global classification cache rather than calling /predict. Useful in
  // dev to confirm the cache is actually firing.
  const cacheEl = document.getElementById("cacheIndicator");
  if (cacheEl) {
    if (payload.cached) cacheEl.removeAttribute("hidden");
    else cacheEl.setAttribute("hidden", "");
  }

  show("result");
}

async function activeTabId() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0]?.id ?? null;
}


// "Yesterday's progress" review card. Renders when the user has
// ≥1 completed-but-not-deleted goal AND has not acknowledged the card
// today (lastGoalReviewDate < today). Three terminal actions:
//   - Clear all: deletes every completed goal, stamps today.
//   - Review:    opens options + stamps today.
//   - Remind tomorrow: stamps today without deleting.
//
// Exported (via not-defaultexport — it's at module scope) so the
// popup tests can drive it directly with a fake storage + injected
// chrome API stubs. Pure-ish in that sense.
export async function renderGoalReviewCard(storage, deps = {}) {
  const root = document.getElementById("goal-review-card");
  if (!root) return;

  const settings = await storage.getSettings();
  const today = (deps.today || todayLocal)();
  const completed = await storage.getCompletedGoals();
  if (!shouldRenderGoalReviewCard(settings, (completed || []).length, today)) {
    root.setAttribute("hidden", "");
    return;
  }

  // Build the body. We show at most 3 goal lines + a "+N more"
  // overflow line so the card stays small even after a wins-heavy day.
  const list = document.getElementById("goal-review-list");
  if (list) {
    list.innerHTML = "";
    const head = completed.slice(0, 3);
    for (const g of head) {
      const li = document.createElement("li");
      li.textContent = "✓ " + g.text;
      list.appendChild(li);
    }
    if (completed.length > head.length) {
      const li = document.createElement("li");
      li.className = "goal-review-overflow";
      li.textContent = `+${completed.length - head.length} more`;
      list.appendChild(li);
    }
  }

  root.removeAttribute("hidden");

  // Re-bind the three action buttons fresh each render so the closure
  // captures the latest storage / today snapshot. We strip prior
  // listeners by cloning the node — cheaper than tracking handler refs.
  const rebind = (id, handler) => {
    const old = document.getElementById(id);
    if (!old) return;
    const fresh = old.cloneNode(true);
    old.parentNode.replaceChild(fresh, old);
    fresh.addEventListener("click", handler);
  };

  rebind("goal-review-clear", async () => {
    await goalReviewClearAll(storage, today);
    root.setAttribute("hidden", "");
  });
  rebind("goal-review-open", async () => {
    await goalReviewSnooze(storage, today);
    const url =
      (deps.runtimeGetURL ||
        (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL
          ? chrome.runtime.getURL.bind(chrome.runtime)
          : (p) => p))(`options/options.html?tab=goals`);
    const tabsCreate =
      deps.tabsCreate ||
      (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.create
        ? chrome.tabs.create.bind(chrome.tabs)
        : null);
    if (tabsCreate) tabsCreate({ url });
    root.setAttribute("hidden", "");
  });
  rebind("goal-review-snooze", async () => {
    await goalReviewSnooze(storage, today);
    root.setAttribute("hidden", "");
  });
}

async function render(storage) {
  // Schedule indicator runs alongside the main state machine — it's
  // a decoration on top, not part of the state switch — so we fire
  // it (best-effort) before the early-returns below. Same story for
  // the "yesterday's progress" review card.
  renderScheduleIndicator(storage).catch(() => {});
  renderGoalReviewCard(storage).catch(() => {});

  const enabled = await storage.isEnabled();
  document.getElementById("enabled").checked = enabled;

  if (!enabled) {
    show("empty-disabled");
    return;
  }

  const goals = await storage.getGoals();
  if (!goals || goals.length === 0) {
    show("empty-no-goals");
    return;
  }

  const tabId = await activeTabId();
  if (tabId == null) {
    show("empty-no-result");
    return;
  }

  const payload = await storage.getTabResult(tabId);
  if (!payload) {
    show("empty-no-result");
    return;
  }

  if (payload.error === "quota") {
    // DEMO-WEEK: while ABUSE_DISABLED is on in production, /predict
    // never returns 429 so this branch shouldn't fire. Defensive
    // fallback for stale cached results / rolling deploys: render
    // the generic empty state instead of the explicit quota message.
    // Restore `show("error-quota")` after the demo window.
    show("empty-no-result");
    return;
  }
  if (payload.error === "degraded") {
    // DEMO-WEEK: ABUSE_DISABLED is on in production so /predict won't
    // return 503-budget. Defensive fallback for stale cached results /
    // rolling deploys: render the generic empty state instead of the
    // explicit "Service paused" message. Restore `show("error-degraded")`
    // after the demo window.
    show("empty-no-result");
    return;
  }
  if (payload.result) {
    // Essentiality wins over the regular verdict — the user shouldn't see
    // "OFF-TRACK" while looking at their bank statement. Source can be
    // either "static_list" (extension-side filter) or "llm" (LLM said so);
    // both render the same pill. The source is in payload.result for
    // debug/telemetry but we don't surface it in the UI.
    if (payload.result.is_essential) {
      show("essential");
      return;
    }
    renderResult(payload);
    return;
  }
  show("empty-no-result");
}

function wireOptionsLinks() {
  for (const el of document.querySelectorAll("[data-open-options]")) {
    el.addEventListener("click", () => {
      const tab = el.dataset.openOptions;
      // openOptionsPage doesn't accept a query string; use a manual URL so the
      // options page can read ?tab=… to pick the initial section.
      const url = chrome.runtime.getURL(`options/options.html?tab=${tab}`);
      chrome.tabs.create({ url });
    });
  }
}

async function main() {
  const storage = new Storage();
  wireOptionsLinks();
  // Fire-and-forget — the mode toggle is decorative; failure to wire
  // up the buttons must NOT block the main verdict render below.
  _initModeToggle(storage).catch((err) => {
    console.warn("[herding-cats popup] mode toggle init failed", err);
  });

  document.getElementById("enabled").addEventListener("change", async (ev) => {
    await storage.setEnabled(ev.target.checked);
    render(storage);
  });

  // Re-render on storage changes — useful when the service worker writes a
  // new result while the popup is open.
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(() => render(storage));
  }

  await render(storage);
}

// Guard the DOM bootstrap so vitest can import pure helpers from this
// module (`_resolveAndPersistMode`, `renderGoalReviewCard`) in node env
// without triggering `new Storage()` or DOM queries at import time.
if (typeof window !== "undefined" && window.document && window.document.getElementById) {
  main().catch((err) => {
    console.error("[herding-cats popup]", err);
    show("empty-offline");
  });
}
