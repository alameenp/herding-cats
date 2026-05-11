// Strict-mode "Stay on task" redirect page.
//
// Loaded via chrome.tabs.update from the service worker when strict mode
// is on AND the page was UNPRODUCTIVE + not essential. The page reads:
//   ?return=<encoded URL>   — where to bounce back if the user opts out
//
// Renders the user's active goals (each with optional workingUrl link)
// and exposes two buttons:
//   * Take me back for 5 min  → set strict_cooldown_<domain> = now + 5min
//                               then window.location = the return URL
//   * Open my goals page       → open options.html?tab=goals in a new tab

import { Storage } from "../lib/storage.js";

const COOLDOWN_PREFIX = "strict_cooldown_";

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
  // Persist the cooldown BEFORE navigating so a tabs.onUpdated event on
  // the bounced-back URL sees the cooldown and doesn't re-redirect.
  const cooldownMs = Number(settings.strictModeCooldownMs) || 5 * 60 * 1000;
  await storage.set(`${COOLDOWN_PREFIX}${domain}`, Date.now() + cooldownMs);
  window.location.href = target;
}

function _onGoalsLink() {
  const url = chrome.runtime.getURL("options/options.html?tab=goals");
  chrome.tabs.create({ url });
}

async function main() {
  const storage = new Storage();
  const [goals, settings] = await Promise.all([
    storage.getActiveGoals(),
    storage.getSettings(),
  ]);
  _renderGoals(goals);

  document
    .getElementById("back")
    .addEventListener("click", () => _onBack(storage, settings));
  document
    .getElementById("goalsLink")
    .addEventListener("click", _onGoalsLink);
}

main().catch((err) => console.error("[herding-cats strict]", err));
