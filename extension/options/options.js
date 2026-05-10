import {
  HerdingCatsAPI,
  QuotaExceededError,
  ServiceDegradedError,
} from "../lib/api.js";
import {
  DEFAULT_BACKEND_URL,
  NUDGE_DELIVERY_DEFAULT,
  NUDGE_DELIVERY_OPTIONS,
} from "../lib/config.js";
import { GOAL_PREFILL_KEY, speakNudge } from "../lib/nudge.js";
import { Storage } from "../lib/storage.js";

const TABS = ["goals", "settings", "stats"];

function selectTab(tab) {
  if (!TABS.includes(tab)) tab = "goals";
  for (const t of TABS) {
    document.getElementById(`tab-${t}`).hidden = t !== tab;
    const btn = document.querySelector(`.tab[data-tab="${t}"]`);
    if (btn) btn.setAttribute("aria-selected", String(t === tab));
  }
}

function initialTab() {
  const params = new URLSearchParams(location.search);
  return params.get("tab") || "goals";
}

async function renderGoals(storage) {
  const goals = await storage.getGoals();
  document.getElementById("goals").value = (goals || []).join("\n");
  await consumeGoalPrefill(storage);
}

// If a notification's "Add to goals" button wrote a prefill, append it
// to the goals textarea (don't auto-save — user reviews and clicks Save).
// Single-shot: clear the storage key after consumption so reopening the
// page doesn't re-paste the same suggestion.
async function consumeGoalPrefill(storage) {
  const prefill = await storage.get(GOAL_PREFILL_KEY);
  if (!prefill || typeof prefill !== "string" || prefill.trim().length === 0) {
    return;
  }
  const ta = document.getElementById("goals");
  const current = ta.value.trimEnd();
  ta.value = current ? `${current}\n${prefill.trim()}` : prefill.trim();
  await storage.set(GOAL_PREFILL_KEY, "");
  status(
    "goalsStatus",
    `Added suggestion: "${prefill.trim()}". Hit Save to keep it.`,
    "good",
  );
  // Make sure the user is looking at the goals tab when this happens —
  // we got here because they clicked "Add to goals" in a notification.
  selectTab("goals");
}

async function renderSettings(storage) {
  const s = await storage.getSettings();
  document.getElementById("backendUrl").value = s.backendUrl || "";
  document.getElementById("backendUrl").placeholder = DEFAULT_BACKEND_URL;
  document.getElementById("userApiKey").value = s.userApiKey || "";

  // Tick the saved delivery option, defaulting to NUDGE_DELIVERY_DEFAULT
  // when nothing is stored or the stored value is unknown.
  const stored = NUDGE_DELIVERY_OPTIONS.includes(s.nudgeDelivery)
    ? s.nudgeDelivery
    : NUDGE_DELIVERY_DEFAULT;
  for (const r of document.querySelectorAll('#nudgeDelivery input[name="delivery"]')) {
    r.checked = r.value === stored;
  }

  document.getElementById("nudgeAudioEnabled").checked = Boolean(
    s.nudgeAudioEnabled,
  );

  const profile = await storage.getProfile();
  document.getElementById("profileName").value = profile.name || "";
  // Tick the matching tone radio. Falls through to the first input if the
  // stored value is unknown (shouldn't happen — storage.setProfile
  // normalises — but defensive).
  const toneInputs = document.querySelectorAll(
    '#profileTone input[name="tone"]',
  );
  let matched = false;
  for (const r of toneInputs) {
    r.checked = r.value === profile.tone;
    if (r.checked) matched = true;
  }
  if (!matched && toneInputs.length > 0) toneInputs[0].checked = true;
}

function _selectedTone() {
  const checked = document.querySelector(
    '#profileTone input[name="tone"]:checked',
  );
  return checked ? checked.value : "gentle";
}

function _todayKey(now = new Date()) {
  // Mirror of focus-tracker.todayKey — duplicated rather than imported so
  // this module doesn't pull in the focus-tracker state machine just for
  // a date format. If you change one, change the other (8 lines, low risk).
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

async function renderDailySummary(storage) {
  const last = await storage.get("last_summary");
  const empty = document.getElementById("daily-summary-empty");
  const content = document.getElementById("daily-summary-content");
  // Stale (yesterday's) summaries don't render — the user should see
  // "appear after 8 PM" today, not yesterday's review.
  if (!last || !last.date || last.date !== _todayKey()) {
    empty.removeAttribute("hidden");
    content.setAttribute("hidden", "");
    return;
  }
  empty.setAttribute("hidden", "");
  content.removeAttribute("hidden");

  document.getElementById("daily-summary-text").textContent = last.summary || "";

  const wins = document.getElementById("daily-summary-wins");
  wins.innerHTML = "";
  for (const w of last.wins || []) {
    const li = document.createElement("li");
    li.textContent = w;
    wins.appendChild(li);
  }

  const gaps = document.getElementById("daily-summary-gaps");
  gaps.innerHTML = "";
  for (const g of last.gaps || []) {
    const li = document.createElement("li");
    li.textContent = g;
    gaps.appendChild(li);
  }

  const tomorrow = document.getElementById("daily-summary-tomorrow");
  if (last.tomorrow_suggestion) {
    tomorrow.textContent = last.tomorrow_suggestion;
    tomorrow.removeAttribute("hidden");
  } else {
    tomorrow.setAttribute("hidden", "");
  }
}

async function renderStats(storage) {
  await renderDailySummary(storage);
  const events = (await storage.getEvents()) || [];
  const ul = document.getElementById("events");
  ul.innerHTML = "";
  if (events.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No activity yet.";
    li.classList.add("muted");
    ul.appendChild(li);
    return;
  }
  for (const e of events.slice().reverse()) {
    const li = document.createElement("li");
    const cls = document.createElement("span");
    cls.className = "cls";
    cls.dataset.cls = e.classification;
    cls.textContent = e.classification;
    const title = document.createElement("span");
    title.textContent = e.page_title || e.url;
    const url = document.createElement("div");
    url.className = "url small";
    url.textContent = e.url;
    li.append(cls, title, url);
    ul.appendChild(li);
  }
}

function status(id, text, kind = "") {
  const el = document.getElementById(id);
  el.textContent = text;
  el.className = `status ${kind}`.trim();
}

function _renderSuggestions(goals) {
  const wrap = document.getElementById("extract-suggestions");
  const list = document.getElementById("extract-list");
  list.innerHTML = "";
  if (goals.length === 0) {
    wrap.hidden = true;
    return;
  }
  for (const goal of goals) {
    const li = document.createElement("li");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = true;
    cb.className = "extract-cb";
    const input = document.createElement("input");
    input.type = "text";
    input.value = goal;
    input.className = "extract-text";
    input.maxLength = 200;
    li.append(cb, input);
    list.appendChild(li);
  }
  wrap.hidden = false;
}

async function extractGoals(storage) {
  const text = document.getElementById("extract-input").value.trim();
  if (text.length < 10) {
    status("extract-status", "Need at least 10 characters of text.", "bad");
    return;
  }
  status("extract-status", "Extracting...");
  // Hide previous suggestions while a new run is in flight so the user
  // doesn't accidentally tick a stale list.
  document.getElementById("extract-suggestions").hidden = true;

  const settings = await storage.getSettings();
  const api = new HerdingCatsAPI(settings.backendUrl || DEFAULT_BACKEND_URL, {
    userApiKey: settings.userApiKey || null,
  });
  try {
    const { goals } = await api.extractGoals(text);
    if (!goals || goals.length === 0) {
      status("extract-status", "No actionable items found in the text.", "bad");
      return;
    }
    _renderSuggestions(goals);
    status("extract-status", `Found ${goals.length} candidate(s).`, "good");
  } catch (err) {
    if (err instanceof QuotaExceededError) {
      status(
        "extract-status",
        "✗ Daily quota reached. Add your own API key in Settings.",
        "bad",
      );
    } else if (err instanceof ServiceDegradedError) {
      status(
        "extract-status",
        "✗ Service paused — daily budget reached. Try again tomorrow.",
        "bad",
      );
    } else {
      status("extract-status", `✗ ${err.message || "Extraction failed."}`, "bad");
    }
  }
}

async function addSelectedExtracted(storage) {
  const list = document.getElementById("extract-list");
  const items = list.querySelectorAll("li");
  const picked = [];
  for (const li of items) {
    const cb = li.querySelector(".extract-cb");
    const input = li.querySelector(".extract-text");
    if (cb.checked) {
      const text = input.value.trim();
      if (text.length >= 5 && text.length <= 200) picked.push(text);
    }
  }
  if (picked.length === 0) {
    status("extract-status", "Nothing selected to add.", "bad");
    return;
  }

  // Append (don't overwrite). Dedupe case-insensitively against existing
  // goals so re-extracting the same text doesn't bloat the list.
  const existing = await storage.getGoals();
  const seen = new Set(existing.map((g) => g.toLowerCase()));
  const merged = [...existing];
  let added = 0;
  for (const g of picked) {
    if (!seen.has(g.toLowerCase())) {
      seen.add(g.toLowerCase());
      merged.push(g);
      added += 1;
    }
  }
  await storage.setGoals(merged);

  // Reflect the change in the textarea, clear the suggestions panel and
  // the input so the user can paste another batch.
  document.getElementById("goals").value = merged.join("\n");
  document.getElementById("extract-input").value = "";
  document.getElementById("extract-suggestions").hidden = true;
  status(
    "extract-status",
    added > 0
      ? `Added ${added} new goal(s).`
      : "Already on your list — nothing new added.",
    "good",
  );
}

async function main() {
  const storage = new Storage();

  for (const t of TABS) {
    document
      .querySelector(`.tab[data-tab="${t}"]`)
      .addEventListener("click", () => selectTab(t));
  }

  document.getElementById("saveGoals").addEventListener("click", async () => {
    const lines = document
      .getElementById("goals")
      .value.split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    await storage.setGoals(lines);
    status("goalsStatus", `Saved ${lines.length} goal(s).`, "good");
  });

  document
    .getElementById("saveSettings")
    .addEventListener("click", async () => {
      const delivery = document.querySelector(
        '#nudgeDelivery input[name="delivery"]:checked',
      );
      await storage.setSettings({
        backendUrl: document.getElementById("backendUrl").value.trim(),
        userApiKey: document.getElementById("userApiKey").value.trim(),
        nudgeDelivery: delivery ? delivery.value : NUDGE_DELIVERY_DEFAULT,
        nudgeAudioEnabled: document.getElementById("nudgeAudioEnabled")
          .checked,
      });
      await storage.setProfile({
        name: document.getElementById("profileName").value,
        tone: _selectedTone(),
      });
      status("connStatus", "Saved.", "good");
    });

  document
    .getElementById("testConnection")
    .addEventListener("click", async () => {
      status("connStatus", "Checking...");
      const url =
        document.getElementById("backendUrl").value.trim() ||
        DEFAULT_BACKEND_URL;
      const api = new HerdingCatsAPI(url);
      const body = await api.health();
      if (body == null) {
        status("connStatus", "✗ Service offline.", "bad");
        return;
      }
      const provider = body.llm_provider || "unknown";
      const model = body.llm_model || "unknown";
      if (body.llm_connected) {
        status(
          "connStatus",
          `✓ Connected to ${provider} (${model})`,
          "good",
        );
      } else {
        // 503 from /health — backend reachable but LLM probe failed.
        status(
          "connStatus",
          `✗ Reached backend but ${provider} (${model}) is down`,
          "bad",
        );
      }
    });

  // Test voice — uses the *currently selected* tone radio so the user can
  // preview voice changes before hitting Save. Always opt-in (button click);
  // never auto-fires.
  document.getElementById("testVoice").addEventListener("click", async () => {
    const tone = _selectedTone();
    const ok = await speakNudge(
      "This is how I'll sound when I nudge you.",
      tone,
    );
    status(
      "testVoiceStatus",
      ok ? `Spoke sample (${tone}).` : "✗ TTS not available.",
      ok ? "good" : "bad",
    );
  });

  document.getElementById("clearEvents").addEventListener("click", async () => {
    await storage.set("events", []);
    await renderStats(storage);
  });

  document
    .getElementById("extract-btn")
    .addEventListener("click", () => extractGoals(storage));
  document
    .getElementById("extract-add")
    .addEventListener("click", () => addSelectedExtracted(storage));

  selectTab(initialTab());
  await Promise.all([
    renderGoals(storage),
    renderSettings(storage),
    renderStats(storage),
  ]);
}

main().catch((err) => console.error("[herding-cats options]", err));
