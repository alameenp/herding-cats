import { Storage } from "../lib/storage.js";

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

async function render(storage) {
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
    show("error-quota");
    return;
  }
  if (payload.error === "degraded") {
    show("error-degraded");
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

main().catch((err) => {
  console.error("[herding-cats popup]", err);
  show("empty-offline");
});
