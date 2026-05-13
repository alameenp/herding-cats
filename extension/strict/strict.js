// Strict-mode "Stay on task" redirect page.
//
// Loaded via chrome.tabs.update from the service worker when strict mode
// is on AND the page was UNPRODUCTIVE + not essential. The page reads:
//   ?return=<encoded URL>   — where to bounce back if the user opts out
//
// Renders:
//   * The user's other open tabs grouped into PRODUCTIVE (primary
//     cards) and NEUTRAL (smaller cards) so they can switch back to
//     real work in one click rather than fishing through tab strips.
//   * The user's active goals (each with optional workingUrl link).
//   * Two buttons: "Take me back for 5 minutes" + "Open my goals page".
//     If no productive tabs are open, the goals button is promoted to
//     the primary action.
//
// The service-worker exposes GET_OPEN_TABS_CLASSIFIED + SWITCH_TO_TAB
// runtime messages — see groupTabsByClassification in service_worker.js
// for the pure grouping rules.

import { Storage } from "../lib/storage.js";

const COOLDOWN_PREFIX = "strict_cooldown_";
const TITLE_MAX = 60;

function _hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function _returnUrl() {
  const params = new URLSearchParams(location.search);
  return params.get("return") || "";
}

function _truncate(s, max) {
  if (!s) return "";
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// Exported for tests. Builds the <button class="tab-card"> for one tab
// entry. We use a button (not <a>) so the click handler can use
// chrome.tabs.update — there's no real URL to navigate to.
export function renderTabCard(card, { onClick } = {}) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "tab-card";
  btn.dataset.tabId = String(card.tabId);
  btn.dataset.windowId =
    card.windowId == null ? "" : String(card.windowId);

  if (card.favIconUrl) {
    const img = document.createElement("img");
    img.className = "tab-card-favicon";
    img.src = card.favIconUrl;
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.addEventListener("error", () => {
      // Replace with the fallback so a broken favicon doesn't render
      // a busted-image icon at 20×20.
      const fb = document.createElement("span");
      fb.className = "tab-card-favicon-fallback";
      fb.textContent = "•";
      img.replaceWith(fb);
    });
    btn.appendChild(img);
  } else {
    const fb = document.createElement("span");
    fb.className = "tab-card-favicon-fallback";
    fb.textContent = "•";
    btn.appendChild(fb);
  }

  const body = document.createElement("div");
  body.className = "tab-card-body";
  const title = document.createElement("div");
  title.className = "tab-card-title";
  title.textContent = _truncate(card.title || card.url, TITLE_MAX);
  const host = document.createElement("div");
  host.className = "tab-card-host";
  host.textContent = card.hostname || _hostnameOf(card.url);
  body.append(title, host);
  btn.appendChild(body);

  if (card.matched_goal) {
    const tag = document.createElement("span");
    tag.className = "tab-card-goal";
    tag.textContent = card.matched_goal;
    tag.title = card.matched_goal;
    btn.appendChild(tag);
  }

  if (typeof onClick === "function") {
    btn.addEventListener("click", () => onClick(card));
  }
  return btn;
}

// Pure decision helper, exported for tests. Tells the renderer what
// each chunk's visibility should be and which footer button should be
// the primary action — the spec calls for promoting "Open my goals"
// when there are no productive tabs to switch to.
export function decideTabSectionsVisibility(grouped) {
  const productive = (grouped && grouped.productive) || [];
  const neutral = (grouped && grouped.neutral) || [];
  return {
    showProductive: productive.length > 0,
    showNeutral: neutral.length > 0,
    showEmptyMessage: productive.length === 0,
    primaryAction: productive.length > 0 ? "back" : "goalsLink",
  };
}

// Exported for tests. Idempotent — clears the grids before rendering
// so re-calls during refresh don't double-up cards.
export function renderTabsSections(root, grouped, { onCardClick } = {}) {
  const productiveSection = root.querySelector("#productive-section");
  const neutralSection = root.querySelector("#neutral-section");
  const productiveGrid = root.querySelector("#productive-grid");
  const neutralGrid = root.querySelector("#neutral-grid");
  const noProductive = root.querySelector("#no-productive");
  const actions = root.querySelector(".actions");

  productiveGrid.innerHTML = "";
  neutralGrid.innerHTML = "";

  const decision = decideTabSectionsVisibility(grouped);
  const productive = (grouped && grouped.productive) || [];
  const neutral = (grouped && grouped.neutral) || [];

  for (const c of productive) {
    productiveGrid.appendChild(renderTabCard(c, { onClick: onCardClick }));
  }
  productiveSection.hidden = !decision.showProductive;
  if (noProductive) noProductive.hidden = !decision.showEmptyMessage;
  if (actions) {
    // Promote the goals button to primary when there's nothing useful
    // to switch to — class lookup mirrors decision.primaryAction.
    if (decision.primaryAction === "goalsLink") {
      actions.classList.add("no-productive");
    } else {
      actions.classList.remove("no-productive");
    }
  }

  for (const c of neutral) {
    neutralGrid.appendChild(renderTabCard(c, { onClick: onCardClick }));
  }
  neutralSection.hidden = !decision.showNeutral;
}

function _renderGoals(goals) {
  const ul = document.getElementById("goals");
  const empty = document.getElementById("goals-empty");
  ul.innerHTML = "";
  if (!goals || goals.length === 0) {
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  for (const g of goals) {
    const li = document.createElement("li");
    if (g.workingUrl) {
      const a = document.createElement("a");
      a.href = g.workingUrl;
      a.textContent = g.text;
      a.rel = "noopener noreferrer";
      li.appendChild(a);
      const small = document.createElement("span");
      small.className = "muted small";
      small.textContent = ` ${g.workingUrl}`;
      li.appendChild(small);
    } else {
      li.textContent = g.text;
    }
    ul.appendChild(li);
  }
}

async function _onBack(storage, settings) {
  const target = _returnUrl();
  if (!target) return;
  const domain = _hostnameOf(target);
  if (!domain) {
    window.location.href = target;
    return;
  }
  const cooldownMs = Number(settings.strictModeCooldownMs) || 5 * 60 * 1000;
  await storage.set(`${COOLDOWN_PREFIX}${domain}`, Date.now() + cooldownMs);
  window.location.href = target;
}

function _onGoalsLink() {
  const url = chrome.runtime.getURL("options/options.html?tab=goals");
  chrome.tabs.create({ url });
}

// Bridge to the service worker — content-script-style sendMessage.
function _sendMessage(msg) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(msg, (r) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(r);
      });
    } catch (err) {
      reject(err);
    }
  });
}

async function _fetchClassifiedTabs() {
  const r = await _sendMessage({ type: "GET_OPEN_TABS_CLASSIFIED" });
  if (!r || !r.ok) {
    return { productive: [], neutral: [] };
  }
  return { productive: r.productive || [], neutral: r.neutral || [] };
}

async function _onCardClick(card) {
  if (!card || typeof card.tabId !== "number") return;
  try {
    await _sendMessage({
      type: "SWITCH_TO_TAB",
      tabId: card.tabId,
      windowId: card.windowId,
    });
  } catch (err) {
    console.warn("[herding-cats strict] switch failed", err);
  }
}

async function main() {
  const storage = new Storage();
  const [goals, settings, grouped] = await Promise.all([
    storage.getActiveGoals(),
    storage.getSettings(),
    _fetchClassifiedTabs(),
  ]);

  _renderGoals(goals);
  renderTabsSections(document, grouped, { onCardClick: _onCardClick });

  document
    .getElementById("back")
    .addEventListener("click", () => _onBack(storage, settings));
  document
    .getElementById("goalsLink")
    .addEventListener("click", _onGoalsLink);
}

// Guard `main()` to a real chrome context so vitest can import the
// pure helpers (renderTabCard, renderTabsSections) without needing a
// chrome.runtime.sendMessage stub.
if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
  main().catch((err) => console.error("[herding-cats strict]", err));
}
