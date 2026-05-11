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
import { Storage, newGoal } from "../lib/storage.js";

// In-memory UI state — not persisted across page reloads on purpose.
// Most users won't toggle this often; keeping it ephemeral avoids
// adding another storage key.
const ui = { showCompleted: false };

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
  const list = document.getElementById("goalList");
  const empty = document.getElementById("goalListEmpty");
  list.innerHTML = "";

  const visible = ui.showCompleted ? goals : goals.filter((g) => !g.completedAt);
  if (visible.length === 0) {
    // Show the empty state only when there's nothing on screen — the
    // "show completed" toggle being off while completed goals exist
    // shouldn't read as "you have no goals."
    empty.hidden = goals.length > 0;
    if (goals.length > 0) {
      empty.hidden = false;
      empty.textContent = "No active goals — toggle 'Show completed' to see the others.";
    } else {
      empty.hidden = false;
      empty.textContent = "Add your first goal above to start being classified.";
    }
  } else {
    empty.hidden = true;
  }

  for (const g of visible) {
    list.appendChild(_renderGoalRow(storage, g));
  }

  await consumeGoalPrefill(storage);
}

// Build one <li> for a goal. Inline-editable text + date pickers;
// completion checkbox on the left; delete on the right.
function _renderGoalRow(storage, goal) {
  const li = document.createElement("li");
  li.className = "goal-item" + (goal.completedAt ? " goal-completed" : "");
  li.dataset.goalId = goal.id;

  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.className = "goal-cb";
  cb.checked = Boolean(goal.completedAt);
  cb.title = goal.completedAt ? "Mark active" : "Mark completed";
  cb.addEventListener("change", async () => {
    if (cb.checked) await storage.markGoalCompleted(goal.id);
    else await storage.markGoalActive(goal.id);
    await renderGoals(storage);
  });

  // Click-to-edit text. Swap the span for an <input> on click; persist
  // on blur or Enter; revert on Escape.
  const text = document.createElement("span");
  text.className = "goal-text";
  text.textContent = goal.text;
  text.title = "Click to edit";
  text.addEventListener("click", () => _startTextEdit(storage, li, goal, text));

  const dates = document.createElement("div");
  dates.className = "goal-dates";

  const startInput = document.createElement("input");
  startInput.type = "date";
  startInput.className = "goal-date";
  startInput.value = goal.startDate || "";
  startInput.title = "Start date (optional)";
  startInput.addEventListener("change", async () => {
    if (!_validDateRange(startInput.value, endInput.value)) {
      _flashRowError(li, "End date must be on or after start date.");
      startInput.value = goal.startDate || "";
      return;
    }
    await storage.updateGoal(goal.id, { startDate: startInput.value || null });
    await renderGoals(storage);
  });

  const endInput = document.createElement("input");
  endInput.type = "date";
  endInput.className = "goal-date";
  endInput.value = goal.endDate || "";
  endInput.title = "End date (optional)";
  endInput.addEventListener("change", async () => {
    if (!_validDateRange(startInput.value, endInput.value)) {
      _flashRowError(li, "End date must be on or after start date.");
      endInput.value = goal.endDate || "";
      return;
    }
    await storage.updateGoal(goal.id, { endDate: endInput.value || null });
    await renderGoals(storage);
  });

  dates.append(startInput, endInput);

  const del = document.createElement("button");
  del.className = "goal-delete";
  del.textContent = "×";
  del.title = "Delete goal";
  del.addEventListener("click", async () => {
    if (!confirm(`Delete goal "${goal.text}"?`)) return;
    await storage.deleteGoal(goal.id);
    await renderGoals(storage);
  });

  // Optional working URL — strict mode shows this as "go here instead"
  // when it redirects. Lives on its own line under the main row to
  // keep the primary fields scannable; spans the full grid via
  // grid-column: 1 / -1 in the CSS.
  const working = document.createElement("input");
  working.type = "url";
  working.className = "goal-working-url";
  working.value = goal.workingUrl || "";
  working.placeholder = "Optional working URL (suggested when strict mode redirects)";
  working.addEventListener("change", async () => {
    const v = working.value.trim();
    await storage.updateGoal(goal.id, { workingUrl: v || null });
  });

  li.append(cb, text, dates, del, working);
  return li;
}

function _startTextEdit(storage, li, goal, span) {
  const input = document.createElement("input");
  input.type = "text";
  input.value = goal.text;
  input.maxLength = 200;
  input.className = "goal-text-edit";
  span.replaceWith(input);
  input.focus();
  input.select();
  let cancelled = false;
  const finish = async () => {
    const v = input.value.trim();
    if (cancelled || v === goal.text || v.length === 0) {
      // Restore without persisting — empty / unchanged / Escape paths.
      await renderGoals(storage);
      return;
    }
    await storage.updateGoal(goal.id, { text: v });
    await renderGoals(storage);
  };
  input.addEventListener("blur", finish);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") input.blur();
    if (e.key === "Escape") {
      cancelled = true;
      input.blur();
    }
  });
}

function _validDateRange(start, end) {
  if (!start || !end) return true;
  return end >= start;
}

function _flashRowError(li, message) {
  // Inline, momentary — no full status pipeline, just a one-shot
  // visual signal at the row.
  let err = li.querySelector(".goal-row-error");
  if (!err) {
    err = document.createElement("div");
    err.className = "goal-row-error small";
    li.appendChild(err);
  }
  err.textContent = message;
  setTimeout(() => err.remove(), 3000);
}

// If a notification's "Add to goals" button wrote a prefill, drop the
// suggested text into the new-goal form (instead of the old textarea
// behaviour). User still has to click Add — keeps it explicit.
async function consumeGoalPrefill(storage) {
  const prefill = await storage.get(GOAL_PREFILL_KEY);
  if (!prefill || typeof prefill !== "string" || prefill.trim().length === 0) {
    return;
  }
  const input = document.getElementById("newGoalText");
  if (input && !input.value) {
    input.value = prefill.trim();
  }
  await storage.set(GOAL_PREFILL_KEY, "");
  status(
    "addGoalStatus",
    `Suggestion ready: "${prefill.trim()}". Hit Add to keep it.`,
    "good",
  );
  selectTab("goals");
  if (input) input.focus();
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

  // Aliases are stored as a string[] but rendered as a comma-separated
  // input so the user doesn't have to think about array syntax.
  document.getElementById("userAliases").value = (s.userAliases || []).join(", ");

  document.getElementById("strictModeEnabled").checked = Boolean(s.strictModeEnabled);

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

// Build one <li> for an extracted item. The yours/others distinction
// is purely about which list it goes in and whether the checkbox is
// pre-checked — the row HTML is the same shape so addSelectedExtracted
// can read from both lists uniformly.
function _renderSuggestionRow(item, { preChecked, showAssignee }) {
  const li = document.createElement("li");
  // Stash the data we'll need at "Add selected" time directly on the
  // <li> via data-* attrs — keeps the row self-contained and avoids
  // a parallel array we'd have to keep in sync as items get unchecked.
  li.dataset.dueDate = item.due_date || "";
  li.dataset.assignee = item.assignee || "";

  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.checked = preChecked;
  cb.className = "extract-cb";

  const input = document.createElement("input");
  input.type = "text";
  input.value = item.text;
  input.className = "extract-text";
  input.maxLength = 200;

  li.append(cb, input);

  // Annotate other-people's items with "(— Sam, due May 16)" style chip
  // so the user knows what they're leaving behind if they uncheck.
  if (showAssignee) {
    const meta = document.createElement("span");
    meta.className = "extract-meta muted small";
    const parts = [];
    if (item.assignee) parts.push(item.assignee);
    if (item.due_date) parts.push(`due ${item.due_date}`);
    if (parts.length > 0) meta.textContent = parts.join(" · ");
    li.appendChild(meta);
  } else if (item.due_date) {
    // Your own items only get the due date — the assignee is you, no
    // need to spell that out.
    const meta = document.createElement("span");
    meta.className = "extract-meta muted small";
    meta.textContent = `due ${item.due_date}`;
    li.appendChild(meta);
  }

  return li;
}

function _renderSuggestions(response) {
  const wrap = document.getElementById("extract-suggestions");
  const yoursList = document.getElementById("extract-yours-list");
  const othersList = document.getElementById("extract-others-list");
  yoursList.innerHTML = "";
  othersList.innerHTML = "";

  const allItems = Array.isArray(response.all_items) ? response.all_items : [];
  // v1 fallback path: server returned goals as plain strings + an empty
  // all_items. Wrap them as fake items so the row renderer doesn't care
  // which path it's working with.
  const items =
    allItems.length > 0
      ? allItems
      : (response.goals || []).map((g) => ({
          text: g,
          assignee: null,
          is_user: true,
          due_date: null,
        }));

  if (items.length === 0) {
    wrap.hidden = true;
    return;
  }

  const yours = items.filter((it) => it.is_user);
  const others = items.filter((it) => !it.is_user);

  for (const it of yours) {
    yoursList.appendChild(
      _renderSuggestionRow(it, { preChecked: true, showAssignee: false }),
    );
  }
  for (const it of others) {
    othersList.appendChild(
      _renderSuggestionRow(it, { preChecked: false, showAssignee: true }),
    );
  }

  document.getElementById("extract-yours-count").textContent = String(yours.length);
  document.getElementById("extract-others-count").textContent = String(others.length);
  document.getElementById("extract-yours-details").open = yours.length > 0;
  document.getElementById("extract-others-details").open = yours.length === 0 && others.length > 0;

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
  // Pull the user's display name from the profile so the v2 prompt can
  // attribute items. profile.name is "" when not configured — api.js
  // omits user_name in that case and the backend falls back to v1.
  const profile = await storage.getProfile();
  const api = new HerdingCatsAPI(settings.backendUrl || DEFAULT_BACKEND_URL, {
    userApiKey: settings.userApiKey || null,
  });
  try {
    const resp = await api.extractGoals({
      text,
      user_name: profile.name || "",
      user_aliases: settings.userAliases || [],
    });
    const allItems = resp.all_items || [];
    const goals = resp.goals || [];
    const totalCandidates = allItems.length || goals.length;
    if (totalCandidates === 0) {
      status("extract-status", "No actionable items found in the text.", "bad");
      return;
    }
    _renderSuggestions(resp);
    // Wording differs by mode so the user knows whether the per-person
    // filter is active.
    const mode = allItems.length > 0 ? "v2 (multi-person)" : "v1 (no name set)";
    status(
      "extract-status",
      `Found ${totalCandidates} candidate(s) — ${mode}.`,
      "good",
    );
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
  // Read from BOTH the yours and others lists — user can opt-in to
  // any item from "Also extracted" by ticking it.
  const lists = [
    document.getElementById("extract-yours-list"),
    document.getElementById("extract-others-list"),
  ];
  const picked = [];
  for (const list of lists) {
    if (!list) continue;
    for (const li of list.querySelectorAll("li")) {
      const cb = li.querySelector(".extract-cb");
      const input = li.querySelector(".extract-text");
      if (!cb || !cb.checked) continue;
      const text = input.value.trim();
      if (text.length < 5 || text.length > 200) continue;
      picked.push({
        text,
        // dataset values are strings; "" means "no due date" → null.
        endDate: li.dataset.dueDate || null,
      });
    }
  }
  if (picked.length === 0) {
    status("extract-status", "Nothing selected to add.", "bad");
    return;
  }

  // Append (don't overwrite). Dedupe case-insensitively against existing
  // goals' text so re-extracting the same brief doesn't bloat the list.
  const existing = await storage.getGoals();
  const seen = new Set(existing.map((g) => g.text.toLowerCase()));
  const merged = [...existing];
  let added = 0;
  for (const p of picked) {
    if (!seen.has(p.text.toLowerCase())) {
      seen.add(p.text.toLowerCase());
      merged.push(newGoal(p.text, { endDate: p.endDate }));
      added += 1;
    }
  }
  await storage.setGoals(merged);

  // Refresh the goal list, clear the suggestions panel + the input.
  await renderGoals(storage);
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

  document.getElementById("addGoalBtn").addEventListener("click", async () => {
    const textInput = document.getElementById("newGoalText");
    const startInput = document.getElementById("newGoalStart");
    const endInput = document.getElementById("newGoalEnd");
    const text = textInput.value.trim();
    if (text.length === 0) {
      status("addGoalStatus", "Goal text is required.", "bad");
      return;
    }
    if (!_validDateRange(startInput.value, endInput.value)) {
      status("addGoalStatus", "End date must be on or after start date.", "bad");
      return;
    }
    const goals = await storage.getGoals();
    goals.push(
      newGoal(text, {
        startDate: startInput.value || null,
        endDate: endInput.value || null,
      }),
    );
    await storage.setGoals(goals);
    textInput.value = "";
    startInput.value = "";
    endInput.value = "";
    status("addGoalStatus", "Added.", "good");
    await renderGoals(storage);
  });

  document
    .getElementById("showCompleted")
    .addEventListener("change", async (e) => {
      ui.showCompleted = e.target.checked;
      await renderGoals(storage);
    });

  document
    .getElementById("saveSettings")
    .addEventListener("click", async () => {
      const delivery = document.querySelector(
        '#nudgeDelivery input[name="delivery"]:checked',
      );
      const aliasInput = document.getElementById("userAliases").value;
      const aliases = aliasInput
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .slice(0, 10);
      await storage.setSettings({
        backendUrl: document.getElementById("backendUrl").value.trim(),
        userApiKey: document.getElementById("userApiKey").value.trim(),
        nudgeDelivery: delivery ? delivery.value : NUDGE_DELIVERY_DEFAULT,
        nudgeAudioEnabled: document.getElementById("nudgeAudioEnabled")
          .checked,
        userAliases: aliases,
        strictModeEnabled: document.getElementById("strictModeEnabled").checked,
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
