import {
  HerdingCatsAPI,
  QuotaExceededError,
  ServiceDegradedError,
} from "../lib/api.js";
import {
  AUTO_SUMMARY_DEFAULT_TIME,
  DEFAULT_BACKEND_URL,
  NUDGE_DELIVERY_DEFAULT,
  SUMMARY_QUOTA_PER_DAY,
} from "../lib/config.js";
import { GOAL_PREFILL_KEY, speakNudge } from "../lib/nudge.js";
import {
  getLastNDaysCategoryMinutes,
  getTodayCategoryMinutes,
  shouldShowPeriodEmpty,
  shouldShowTodayEmpty,
  totalMinutes,
} from "../lib/stats.js";
import { Storage, newGoal } from "../lib/storage.js";
import {
  MAX_SCHEDULES_FREE,
  _deriveScheduleName,
  _currentStateFromSchedules,
  addSchedule,
  deleteSchedule,
  getSchedules,
  recordManualOverride,
  toggleSchedule,
  updateSchedule,
} from "../lib/strict-schedule.js";

// Module-level chart references so re-renders update in place rather
// than allocating a new Chart on every refresh (Chart.js leaks the
// previous instance otherwise).
const charts = { today: null, period: null };

// In-memory UI state. Both are ephemeral on purpose — the show-completed
// toggle is a per-session preference, and the bar period defaults to
// the spec's "5 days" on every reload so the user lands on a sensible
// view even if they last picked "today" weeks ago.
const ui = { showCompleted: false, periodDays: 5 };

// Brand-aligned palette for the four categories. Kept in this file
// rather than brand.css because Chart.js needs JS strings, not CSS
// variables. If the brand palette changes, update both.
const CATEGORY_COLORS = {
  productive: "#7A9B7A",   // sage — "good"
  neutral: "#A8B5D1",      // brand-text-muted — neutral grey-blue
  unproductive: "#C68B4F", // clay — warm warning, not red
  essential: "#5B7FB8",    // muted blue — "necessary"
};
const CATEGORY_LABELS = {
  productive: "Productive",
  neutral: "Neutral",
  unproductive: "Off-track",
  essential: "Essential",
};
const CATEGORIES = ["productive", "neutral", "unproductive", "essential"];

// ---------------------------------------------------------------------------
// Goals (main column)
// ---------------------------------------------------------------------------

async function renderGoals(storage) {
  const goals = await storage.getGoals();
  const list = document.getElementById("goalList");
  const empty = document.getElementById("goalListEmpty");
  list.innerHTML = "";

  const visible = ui.showCompleted ? goals : goals.filter((g) => !g.completedAt);
  if (visible.length === 0) {
    if (goals.length > 0) {
      empty.hidden = false;
      empty.textContent =
        "No active goals — toggle 'Show completed' to see the others.";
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

  // `workingUrl` used to render here as a per-goal URL input. Removed
  // alongside the Strict-Mode redesign that shows the user's open
  // productive tabs instead — the field stays in storage as a
  // tombstone (see lib/storage.js) but no UI reads or writes it.
  li.append(cb, text, dates, del);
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
  let err = li.querySelector(".goal-row-error");
  if (!err) {
    err = document.createElement("div");
    err.className = "goal-row-error small";
    li.appendChild(err);
  }
  err.textContent = message;
  setTimeout(() => err.remove(), 3000);
}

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
  if (input) input.focus();
}

// ---------------------------------------------------------------------------
// Settings (left column)
// ---------------------------------------------------------------------------

async function renderSettings(storage) {
  const s = await storage.getSettings();
  document.getElementById("backendUrl").value = s.backendUrl || "";
  document.getElementById("backendUrl").placeholder = DEFAULT_BACKEND_URL;
  document.getElementById("userApiKey").value = s.userApiKey || "";

  document.getElementById("nudgeAudioEnabled").checked = Boolean(s.nudgeAudioEnabled);
  document.getElementById("userAliases").value = (s.userAliases || []).join(", ");
  document.getElementById("strictModeEnabled").checked = Boolean(s.strictModeEnabled);
  document.getElementById("autoSummaryTime").value =
    (s.autoSummaryTime && /^\d{2}:\d{2}$/.test(s.autoSummaryTime))
      ? s.autoSummaryTime
      : AUTO_SUMMARY_DEFAULT_TIME;

  const profile = await storage.getProfile();
  document.getElementById("profileName").value = profile.name || "";
  const toneInputs = document.querySelectorAll('#profileTone input[name="tone"]');
  let matched = false;
  for (const r of toneInputs) {
    r.checked = r.value === profile.tone;
    if (r.checked) matched = true;
  }
  if (!matched && toneInputs.length > 0) toneInputs[0].checked = true;
}

function _selectedTone() {
  const checked = document.querySelector('#profileTone input[name="tone"]:checked');
  return checked ? checked.value : "gentle";
}

// ---------------------------------------------------------------------------
// Strict-mode schedules — list, presets, edit modal.
// ---------------------------------------------------------------------------

const SCHEDULE_PRESETS = {
  workweek: {
    name: "Work hours",
    days: [1, 2, 3, 4, 5],
    startMinutes: 9 * 60,
    endMinutes: 17 * 60,
  },
  morning: {
    name: "Morning focus",
    days: [1, 2, 3, 4, 5],
    startMinutes: 8 * 60,
    endMinutes: 12 * 60,
  },
  afternoon: {
    name: "Afternoon deep work",
    days: [1, 2, 3, 4, 5],
    startMinutes: 14 * 60,
    endMinutes: 17 * 60,
  },
};

// Module-level handle on the schedule currently being edited. `null`
// when the editor is open in "add new" mode; an id when editing an
// existing record. Reset to undefined when the editor closes.
let _editingScheduleId = null;

function _minutesToHHMM(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function _hhmmToMinutes(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm || "");
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

async function renderSchedules(storage) {
  const list = document.getElementById("strict-schedule-list");
  if (!list) return;
  const settings = await storage.getSettings();
  const schedules = await getSchedules(storage);
  list.innerHTML = "";

  if (schedules.length === 0) {
    const empty = document.createElement("li");
    empty.className = "schedule-empty muted small";
    empty.textContent = "No schedules yet — pick a preset or add your own.";
    list.appendChild(empty);
  } else {
    for (const s of schedules) {
      list.appendChild(_renderScheduleRow(storage, s));
    }
  }

  // Upgrade-hint visibility: free users see it once they've used their
  // single allotted schedule. Paid users never see it.
  const hint = document.getElementById("scheduleUpgradeHint");
  if (hint) {
    if (!settings.isPaid && schedules.length >= MAX_SCHEDULES_FREE) {
      hint.removeAttribute("hidden");
    } else {
      hint.setAttribute("hidden", "");
    }
  }
  // Disable the "+ Add schedule" button when a free user is at cap.
  const addBtn = document.getElementById("addScheduleBtn");
  if (addBtn) {
    addBtn.disabled = !settings.isPaid && schedules.length >= MAX_SCHEDULES_FREE;
  }
}

function _renderScheduleRow(storage, schedule) {
  const li = document.createElement("li");
  li.className = "schedule-row";
  li.dataset.id = schedule.id;
  if (!schedule.enabled) li.classList.add("schedule-row--disabled");

  const main = document.createElement("div");
  main.className = "schedule-row-main";

  const title = document.createElement("div");
  title.className = "schedule-row-title";
  title.textContent = schedule.name || _deriveScheduleName(schedule);

  const subtitle = document.createElement("div");
  subtitle.className = "schedule-row-subtitle muted small";
  // If the user named the schedule, surface the derived "Mon-Fri 9-5"
  // form underneath so they don't have to remember what they set.
  subtitle.textContent = schedule.name ? _deriveScheduleName(schedule) : "";

  main.appendChild(title);
  if (subtitle.textContent) main.appendChild(subtitle);

  const actions = document.createElement("div");
  actions.className = "schedule-row-actions";

  const toggle = document.createElement("input");
  toggle.type = "checkbox";
  toggle.checked = Boolean(schedule.enabled);
  toggle.title = schedule.enabled ? "Disable schedule" : "Enable schedule";
  toggle.addEventListener("change", async () => {
    await toggleSchedule(schedule.id, toggle.checked, storage);
    await renderSchedules(storage);
  });

  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = "schedule-edit-btn";
  editBtn.textContent = "Edit";
  editBtn.addEventListener("click", () => _openScheduleEditor(storage, schedule));

  const deleteBtn = document.createElement("button");
  deleteBtn.type = "button";
  deleteBtn.className = "schedule-delete-btn";
  deleteBtn.textContent = "Delete";
  deleteBtn.addEventListener("click", async () => {
    await deleteSchedule(schedule.id, storage);
    await renderSchedules(storage);
  });

  actions.appendChild(toggle);
  actions.appendChild(editBtn);
  actions.appendChild(deleteBtn);

  li.appendChild(main);
  li.appendChild(actions);
  return li;
}

function _openScheduleEditor(storage, schedule) {
  _editingScheduleId = schedule ? schedule.id : null;

  const editor = document.getElementById("scheduleEditor");
  const titleEl = document.getElementById("scheduleEditorTitle");
  const nameEl = document.getElementById("scheduleName");
  const startEl = document.getElementById("scheduleStart");
  const endEl = document.getElementById("scheduleEnd");
  const enabledEl = document.getElementById("scheduleEnabled");
  const error = document.getElementById("scheduleEditorError");

  titleEl.textContent = schedule ? "Edit schedule" : "New schedule";
  nameEl.value = schedule ? schedule.name || "" : "";
  startEl.value = schedule ? _minutesToHHMM(schedule.startMinutes) : "09:00";
  endEl.value = schedule ? _minutesToHHMM(schedule.endMinutes) : "17:00";
  enabledEl.checked = schedule ? Boolean(schedule.enabled) : true;
  error.setAttribute("hidden", "");
  error.textContent = "";

  for (const cb of editor.querySelectorAll('input[data-day]')) {
    const d = Number(cb.dataset.day);
    cb.checked = schedule
      ? (schedule.days || []).includes(d)
      : [1, 2, 3, 4, 5].includes(d);
  }
  _updateOvernightHint();
  editor.removeAttribute("hidden");
  nameEl.focus();
}

function _closeScheduleEditor() {
  _editingScheduleId = undefined;
  const editor = document.getElementById("scheduleEditor");
  if (editor) editor.setAttribute("hidden", "");
}

function _updateOvernightHint() {
  const startEl = document.getElementById("scheduleStart");
  const endEl = document.getElementById("scheduleEnd");
  const hint = document.getElementById("scheduleOvernightHint");
  if (!startEl || !endEl || !hint) return;
  const start = _hhmmToMinutes(startEl.value);
  const end = _hhmmToMinutes(endEl.value);
  if (start != null && end != null && end <= start) {
    hint.removeAttribute("hidden");
  } else {
    hint.setAttribute("hidden", "");
  }
}

async function _saveScheduleEditor(storage) {
  const error = document.getElementById("scheduleEditorError");
  const name = document.getElementById("scheduleName").value.trim();
  const startMinutes = _hhmmToMinutes(
    document.getElementById("scheduleStart").value,
  );
  const endMinutes = _hhmmToMinutes(document.getElementById("scheduleEnd").value);
  const enabled = document.getElementById("scheduleEnabled").checked;
  const days = Array.from(
    document.querySelectorAll('#scheduleEditor input[data-day]:checked'),
  ).map((cb) => Number(cb.dataset.day));

  if (startMinutes == null || endMinutes == null) {
    error.textContent = "Pick a start and end time.";
    error.removeAttribute("hidden");
    return;
  }
  if (days.length === 0) {
    error.textContent = "Pick at least one day.";
    error.removeAttribute("hidden");
    return;
  }
  if (startMinutes === endMinutes) {
    error.textContent = "Start and end can't be the same.";
    error.removeAttribute("hidden");
    return;
  }

  const settings = await storage.getSettings();
  if (_editingScheduleId === null) {
    // Adding a new schedule — enforce the free-tier cap.
    const existing = await getSchedules(storage);
    if (!settings.isPaid && existing.length >= MAX_SCHEDULES_FREE) {
      error.textContent = "Free tier allows 1 schedule. Upgrade for unlimited.";
      error.removeAttribute("hidden");
      return;
    }
    await addSchedule(
      {
        id: crypto.randomUUID(),
        name,
        days,
        startMinutes,
        endMinutes,
        enabled,
      },
      storage,
    );
  } else {
    await updateSchedule(
      _editingScheduleId,
      { name, days, startMinutes, endMinutes, enabled },
      storage,
    );
  }

  _closeScheduleEditor();
  await renderSchedules(storage);
}

async function _addPresetSchedule(storage, presetKey) {
  const preset = SCHEDULE_PRESETS[presetKey];
  if (!preset) return;
  const settings = await storage.getSettings();
  const existing = await getSchedules(storage);
  if (!settings.isPaid && existing.length >= MAX_SCHEDULES_FREE) {
    // Surface the limit in the hint rather than the modal — the user
    // hasn't opened the modal yet, so flashing the hint is the
    // friendlier signal.
    await renderSchedules(storage);
    return;
  }
  await addSchedule(
    {
      id: crypto.randomUUID(),
      name: preset.name,
      days: preset.days.slice(),
      startMinutes: preset.startMinutes,
      endMinutes: preset.endMinutes,
      enabled: true,
    },
    storage,
  );
  await renderSchedules(storage);
}

function _wireScheduleHandlers(storage) {
  const addBtn = document.getElementById("addScheduleBtn");
  if (addBtn) {
    addBtn.addEventListener("click", () => _openScheduleEditor(storage, null));
  }

  for (const btn of document.querySelectorAll(".schedule-preset")) {
    btn.addEventListener("click", () =>
      _addPresetSchedule(storage, btn.dataset.preset),
    );
  }

  const saveBtn = document.getElementById("scheduleSave");
  if (saveBtn) {
    saveBtn.addEventListener("click", () => _saveScheduleEditor(storage));
  }
  const cancelBtn = document.getElementById("scheduleCancel");
  if (cancelBtn) {
    cancelBtn.addEventListener("click", _closeScheduleEditor);
  }
  const startEl = document.getElementById("scheduleStart");
  const endEl = document.getElementById("scheduleEnd");
  if (startEl) startEl.addEventListener("input", _updateOvernightHint);
  if (endEl) endEl.addEventListener("input", _updateOvernightHint);

  // Re-render on cross-tab changes — if the user has the popup or
  // another options-page tab open and toggles a schedule there, we
  // pick it up here.
  if (
    typeof chrome !== "undefined" &&
    chrome.storage &&
    chrome.storage.onChanged
  ) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.strict_schedules) {
        renderSchedules(storage).catch(() => {});
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Stats (right column) — pie + bar charts + summary
// ---------------------------------------------------------------------------

function _todayKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function _fmtMinutes(min) {
  // Pretty-print rounded total — < 1 min collapses to "0 min" rather
  // than "0.4 min" because the user doesn't care about sub-minute noise.
  const m = Math.round(Number(min) || 0);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem === 0 ? `${h}h` : `${h}h ${rem}m`;
}

async function renderTodayPie(storage) {
  const bucket = await getTodayCategoryMinutes(storage);
  const isEmpty = shouldShowTodayEmpty(bucket);
  const empty = document.getElementById("todayPieEmpty");
  const totalEl = document.getElementById("todayPieTotal");

  // Toggle the overlay text + subtitle from the same predicate so they
  // can never disagree (subtitle visible while "no data" overlay shows
  // would be the obvious bug). Both are gated on isEmpty rather than
  // conditional render so the chart canvas itself stays in the DOM.
  empty.hidden = !isEmpty;
  if (isEmpty) {
    totalEl.textContent = "";
    if (charts.today) {
      charts.today.destroy();
      charts.today = null;
    }
    return;
  }
  totalEl.textContent = `${_fmtMinutes(totalMinutes(bucket))} tracked today`;

  const data = {
    labels: CATEGORIES.map((c) => CATEGORY_LABELS[c]),
    datasets: [
      {
        data: CATEGORIES.map((c) => Number(bucket[c] || 0)),
        backgroundColor: CATEGORIES.map((c) => CATEGORY_COLORS[c]),
        borderColor: "#0A1F44",
        borderWidth: 1,
      },
    ],
  };

  if (charts.today) {
    charts.today.data = data;
    charts.today.update();
    return;
  }

  const ctx = document.getElementById("todayPie");
  charts.today = new Chart(ctx, {
    type: "doughnut",
    data,
    options: {
      maintainAspectRatio: false,
      cutout: "60%",
      plugins: {
        legend: {
          display: true,
          position: "bottom",
          labels: { color: "#A8B5D1", font: { size: 11 }, boxWidth: 10 },
        },
        tooltip: {
          callbacks: {
            label: (ctx) => `${ctx.label}: ${_fmtMinutes(ctx.parsed)}`,
          },
        },
      },
    },
  });
}

async function renderPeriodBar(storage) {
  const days = ui.periodDays;
  const buckets = await getLastNDaysCategoryMinutes(storage, days);
  const empty = document.getElementById("periodBarEmpty");
  const isEmpty = shouldShowPeriodEmpty(buckets);

  empty.hidden = !isEmpty;
  if (isEmpty) {
    if (charts.period) {
      charts.period.destroy();
      charts.period = null;
    }
    return;
  }

  const labels = buckets.map((b) => _shortLabel(b.date, days));
  const datasets = CATEGORIES.map((c) => ({
    label: CATEGORY_LABELS[c],
    data: buckets.map((b) => Number(b[c] || 0)),
    backgroundColor: CATEGORY_COLORS[c],
    borderWidth: 0,
  }));

  const data = { labels, datasets };

  if (charts.period) {
    charts.period.data = data;
    charts.period.update();
    return;
  }

  const ctx = document.getElementById("periodBar");
  charts.period = new Chart(ctx, {
    type: "bar",
    data,
    options: {
      maintainAspectRatio: false,
      scales: {
        x: {
          stacked: true,
          ticks: { color: "#A8B5D1", font: { size: 10 } },
          grid: { color: "rgba(168, 181, 209, 0.08)" },
        },
        y: {
          stacked: true,
          ticks: {
            color: "#A8B5D1",
            font: { size: 10 },
            // Round y-axis to whole minutes so we don't show "12.4".
            callback: (v) => `${Math.round(v)}m`,
          },
          grid: { color: "rgba(168, 181, 209, 0.08)" },
        },
      },
      plugins: {
        legend: {
          display: true,
          position: "bottom",
          labels: { color: "#A8B5D1", font: { size: 10 }, boxWidth: 10 },
        },
        tooltip: {
          callbacks: {
            label: (ctx) => `${ctx.dataset.label}: ${_fmtMinutes(ctx.parsed.y)}`,
          },
        },
      },
    },
  });
}

// "Today" period (1 day) and "5 days" use weekday labels (Mon, Tue);
// 14 days uses MM-DD because three letters per bar gets unreadable past
// a week and a half.
function _shortLabel(dateStr, totalDays) {
  const d = new Date(`${dateStr}T00:00:00`);
  if (totalDays > 7) {
    return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  if (totalDays === 1) return "Today";
  return d.toLocaleDateString(undefined, { weekday: "short" });
}

async function renderDailySummary(storage) {
  const last = await storage.get("last_summary");
  const empty = document.getElementById("daily-summary-empty");
  const content = document.getElementById("daily-summary-content");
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

async function renderQuotaState(storage) {
  const q = await storage.getSummaryQuota();
  const remaining = Math.max(0, SUMMARY_QUOTA_PER_DAY - q.manual);
  const btn = document.getElementById("summarizeBtn");
  const caption = document.getElementById("summarizeQuota");
  btn.disabled = remaining === 0;
  caption.textContent =
    remaining === 0
      ? `0 / ${SUMMARY_QUOTA_PER_DAY} remaining — try again tomorrow`
      : `${remaining} / ${SUMMARY_QUOTA_PER_DAY} remaining today`;
}

// Build today's events filter mirror of runDailySummary in the service
// worker. Duplicated here because options.js can't import the worker
// (different module context) and a shared helper would need a third
// module. ~10 lines, low risk of drift.
function _todaysEvents(events, today) {
  return (events || []).filter((e) => {
    if (!e || !e.timestamp) return false;
    return String(e.timestamp).startsWith(today);
  });
}

async function runManualSummary(storage) {
  if (!(await storage.canManuallySummarize())) {
    status("summarizeStatus", "Daily limit reached.", "bad");
    return;
  }
  const today = _todayKey();
  const events = await storage.getEvents();
  const todays = _todaysEvents(events, today);
  if (todays.length === 0) {
    status(
      "summarizeStatus",
      "No browsing tracked yet today — nothing to summarize.",
      "bad",
    );
    return;
  }

  const btn = document.getElementById("summarizeBtn");
  btn.disabled = true;
  status("summarizeStatus", "Summarizing...");

  try {
    const settings = await storage.getSettings();
    const profile = await storage.getProfile();
    const api = new HerdingCatsAPI(settings.backendUrl || DEFAULT_BACKEND_URL, {
      userApiKey: settings.userApiKey || null,
    });
    // Read the focus log the same way the worker does — by importing
    // would pull in service_worker.js side-effects, so we read the key
    // directly. Mirror of getTodaysFocus.
    const focusLog = (await storage.get(`focus_log_${today}`)) || {};
    const activeGoals = await storage.getActiveGoals();

    const resp = await api.summary({
      events: todays,
      focus_log: focusLog,
      active_goals: activeGoals.map((g) => g.text),
      user_profile: profile,
    });
    await storage.set("last_summary", { date: today, ...resp });
    await storage.incrementSummaryQuota("manual");
    await Promise.all([renderDailySummary(storage), renderQuotaState(storage)]);
    status("summarizeStatus", "Done.", "good");
  } catch (err) {
    if (err instanceof QuotaExceededError) {
      status("summarizeStatus", "✗ Backend quota — add your API key.", "bad");
    } else if (err instanceof ServiceDegradedError) {
      status("summarizeStatus", "✗ Service paused — try later.", "bad");
    } else {
      status("summarizeStatus", `✗ ${err.message || "Failed."}`, "bad");
    }
    // Don't increment the quota on failure — the user shouldn't lose a
    // slot to a server-side error. Re-enable the button.
    await renderQuotaState(storage);
  }
}

async function renderRecentActivity(storage) {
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
  for (const e of events.slice().reverse().slice(0, 50)) {
    // Only the most recent 50 in the dashboard view — full history is
    // still in storage; the user just doesn't usually need to scroll
    // through 200 rows in this corner of the page.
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

async function renderStats(storage) {
  await Promise.all([
    renderTodayPie(storage),
    renderPeriodBar(storage),
    renderDailySummary(storage),
    renderQuotaState(storage),
    renderRecentActivity(storage),
  ]);
}

// ---------------------------------------------------------------------------
// Extract from notes — unchanged from prior iteration, lifted as-is.
// ---------------------------------------------------------------------------

function _renderSuggestionRow(item, { preChecked, showAssignee }) {
  const li = document.createElement("li");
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

  if (showAssignee) {
    const meta = document.createElement("span");
    meta.className = "extract-meta muted small";
    const parts = [];
    if (item.assignee) parts.push(item.assignee);
    if (item.due_date) parts.push(`due ${item.due_date}`);
    if (parts.length > 0) meta.textContent = parts.join(" · ");
    li.appendChild(meta);
  } else if (item.due_date) {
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
    yoursList.appendChild(_renderSuggestionRow(it, { preChecked: true, showAssignee: false }));
  }
  for (const it of others) {
    othersList.appendChild(_renderSuggestionRow(it, { preChecked: false, showAssignee: true }));
  }

  document.getElementById("extract-yours-count").textContent = String(yours.length);
  document.getElementById("extract-others-count").textContent = String(others.length);
  document.getElementById("extract-yours-details").open = yours.length > 0;
  document.getElementById("extract-others-details").open =
    yours.length === 0 && others.length > 0;

  wrap.hidden = false;
}

async function extractGoals(storage) {
  const text = document.getElementById("extract-input").value.trim();
  if (text.length < 10) {
    status("extract-status", "Need at least 10 characters of text.", "bad");
    return;
  }
  status("extract-status", "Extracting...");
  document.getElementById("extract-suggestions").hidden = true;

  const settings = await storage.getSettings();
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
    const mode = allItems.length > 0 ? "v2 (multi-person)" : "v1 (no name set)";
    status("extract-status", `Found ${totalCandidates} candidate(s) — ${mode}.`, "good");
  } catch (err) {
    if (err instanceof QuotaExceededError) {
      status("extract-status", "✗ Daily quota reached. Add your own API key in Settings.", "bad");
    } else if (err instanceof ServiceDegradedError) {
      status("extract-status", "✗ Service paused — daily budget reached. Try again tomorrow.", "bad");
    } else {
      status("extract-status", `✗ ${err.message || "Extraction failed."}`, "bad");
    }
  }
}

async function addSelectedExtracted(storage) {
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
      picked.push({ text, endDate: li.dataset.dueDate || null });
    }
  }
  if (picked.length === 0) {
    status("extract-status", "Nothing selected to add.", "bad");
    return;
  }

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

  await renderGoals(storage);
  document.getElementById("extract-input").value = "";
  document.getElementById("extract-suggestions").hidden = true;
  status(
    "extract-status",
    added > 0 ? `Added ${added} new goal(s).` : "Already on your list — nothing new added.",
    "good",
  );
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

function status(id, text, kind = "") {
  const el = document.getElementById(id);
  el.textContent = text;
  el.className = `status ${kind}`.trim();
}

// Send a "settings changed" message to the service worker so it can
// reschedule the auto-summary alarm against the new time. Best-effort:
// if the worker isn't around (rare — the runtime spins one up on
// demand), the change still takes effect on the next browser restart.
function _notifyWorker(type) {
  try {
    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
      chrome.runtime.sendMessage({ type }).catch(() => {});
    }
  } catch {
    /* swallow — worker eviction or no chrome runtime in test */
  }
}

// "Open glossary" → opens the searchable, alphabetically-indexed
// glossary review page in a new tab. Falls back to window.open if
// chrome.tabs isn't available (e.g. someone loaded options.html via
// file:// for layout review).
function _openGlossaryPage() {
  const url =
    typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL
      ? chrome.runtime.getURL("glossary/glossary.html")
      : "../glossary/glossary.html";
  try {
    if (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.create) {
      chrome.tabs.create({ url });
    } else {
      window.open(url, "_blank");
    }
  } catch {
    window.open(url, "_blank");
  }
}

// ---------------------------------------------------------------------------
// Autosave — pure helpers exported for vitest
// ---------------------------------------------------------------------------

// URL field validator. Empty is OK (the API client falls back to
// DEFAULT_BACKEND_URL); non-empty must parse as a URL with a real
// scheme + host. Exported for tests.
export function validateBackendUrl(raw) {
  const value = String(raw || "").trim();
  if (value === "") return { ok: true, value };
  try {
    const u = new URL(value);
    if (!u.protocol || (u.protocol !== "http:" && u.protocol !== "https:")) {
      return { ok: false, error: "URL must start with http:// or https://" };
    }
    if (!u.hostname) {
      return { ok: false, error: "URL is missing a host" };
    }
    return { ok: true, value };
  } catch {
    return { ok: false, error: "Not a valid URL" };
  }
}

// Tiny debouncer — exported as a factory so tests can drive its
// scheduling via vi.useFakeTimers without mocking the module.
//
// Returns `{ schedule(), flush(), cancel() }`. `schedule` resets the
// timer; `flush` cancels the timer and runs immediately (used by the
// "immediate" path for radio/checkbox/time inputs); `cancel` drops a
// pending call without running.
export function makeDebouncedSaver(fn, delayMs = 500) {
  let timer = null;
  return {
    schedule(...args) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fn(...args);
      }, delayMs);
    },
    flush(...args) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      fn(...args);
    },
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

// State-machine driver for the autosave indicator. Exported as a
// factory rather than a singleton so vitest can drive it against an
// in-memory element. `el` is the indicator node; the caller injects
// it so jsdom isn't required.
//
//   const indicator = makeAutosaveIndicator(el);
//   indicator.set("saving");   → "Saving…"
//   indicator.set("saved");    → "Saved ✓" then fades back to idle
//                                after IDLE_AFTER_SAVED_MS
//   indicator.set("error", "Couldn't save (invalid URL)")
//   indicator.set("idle")      → "All changes saved"
export const IDLE_AFTER_SAVED_MS = 1500;
export const IDLE_LABEL = "All changes saved";

export function makeAutosaveIndicator(el, { now = Date.now, setTimeoutFn, clearTimeoutFn } = {}) {
  const _setTimeout = setTimeoutFn || setTimeout;
  const _clearTimeout = clearTimeoutFn || clearTimeout;
  let fadeTimer = null;
  let state = "idle";

  function _clearFade() {
    if (fadeTimer) {
      _clearTimeout(fadeTimer);
      fadeTimer = null;
    }
  }

  function _paint(next, message) {
    state = next;
    if (!el) return;
    el.classList.remove("saving", "saved", "error");
    if (next === "saving") {
      el.classList.add("saving");
      el.textContent = message || "Saving…";
    } else if (next === "saved") {
      el.classList.add("saved");
      el.textContent = message || "Saved ✓";
    } else if (next === "error") {
      el.classList.add("error");
      el.textContent = message || "Couldn't save changes";
    } else {
      // idle
      el.textContent = message || IDLE_LABEL;
    }
  }

  return {
    set(next, message) {
      _clearFade();
      _paint(next, message);
      if (next === "saved") {
        // Fade back to idle after the brief flash so the indicator
        // doesn't sit on "Saved ✓" forever.
        fadeTimer = _setTimeout(() => {
          fadeTimer = null;
          _paint("idle");
        }, IDLE_AFTER_SAVED_MS);
      }
    },
    state() {
      return state;
    },
    // Exposed for tests that want to assert nothing's left scheduled.
    _hasPendingFade() {
      return fadeTimer !== null;
    },
    // Test-only — drop any pending fade so a fresh test starts clean.
    _resetForTests() {
      _clearFade();
      state = "idle";
    },
    _stateStringForTests() {
      return state;
    },
    // Latest computed timestamp — exposed mainly so callers that want
    // to ignore "old" responses (out-of-order saves) can compare.
    _now: now,
  };
}

// Field-level inline error display. Inserts (or clears) a .field-error
// sibling immediately after the input. Pure-ish — touches the DOM only.
function _setFieldError(inputEl, message) {
  if (!inputEl) return;
  const existing = inputEl.parentElement
    ? inputEl.parentElement.querySelector(`[data-error-for="${inputEl.id}"]`)
    : null;
  if (message) {
    if (existing) {
      existing.textContent = message;
    } else {
      const el = document.createElement("p");
      el.className = "field-error";
      el.dataset.errorFor = inputEl.id;
      el.textContent = message;
      inputEl.insertAdjacentElement("afterend", el);
    }
  } else if (existing) {
    existing.remove();
  }
}

async function main() {
  const storage = new Storage();

  // Header version chip — best-effort. The manifest read can throw when
  // the options page is opened outside the extension context (e.g. via
  // file:// for design review), so swallow.
  try {
    const tag = document.getElementById("versionTag");
    if (tag && typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest) {
      tag.textContent = `v${chrome.runtime.getManifest().version}`;
    }
  } catch {
    /* swallow */
  }

  // ---- Goals ---------------------------------------------------------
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

  document.getElementById("showCompleted").addEventListener("change", async (e) => {
    ui.showCompleted = e.target.checked;
    await renderGoals(storage);
  });

  document.getElementById("extract-btn").addEventListener("click", () => extractGoals(storage));
  document.getElementById("extract-add").addEventListener("click", () => addSelectedExtracted(storage));

  // ---- Settings autosave --------------------------------------------
  // The Save button is gone. Every relevant input writes to storage
  // on change/input via persistAllSettings. The status indicator at
  // the top of the sidebar flashes Saving → Saved ✓ → idle.

  const indicator = makeAutosaveIndicator(
    document.getElementById("autosaveStatus"),
  );

  // Read all fields, validate, write to storage. Returns
  // { ok: true } on success, { ok: false, message } on validation
  // failure. Worker reschedule message fires only when the
  // auto-summary time actually changed (saves cycles on text typing).
  async function persistAllSettings() {
    const urlInput = document.getElementById("backendUrl");
    const v = validateBackendUrl(urlInput.value);
    if (!v.ok) {
      _setFieldError(urlInput, v.error);
      return { ok: false, message: `Couldn't save (${v.error})` };
    }
    _setFieldError(urlInput, "");

    const aliasInput = document.getElementById("userAliases").value;
    const aliases = aliasInput
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .slice(0, 10);

    const beforeSettings = await storage.getSettings();
    const beforeTime = beforeSettings.autoSummaryTime;
    const newTime = document.getElementById("autoSummaryTime").value || "";
    const newStrict = document.getElementById("strictModeEnabled").checked;

    await storage.setSettings({
      backendUrl: v.value,
      userApiKey: document.getElementById("userApiKey").value.trim(),
      // OS notifications were retired from the UI — every nudge fires
      // as an in-page banner. The code path still honors hand-edited
      // "both"/"os" values for power users who flip them in storage.
      nudgeDelivery: NUDGE_DELIVERY_DEFAULT,
      nudgeAudioEnabled: document.getElementById("nudgeAudioEnabled").checked,
      userAliases: aliases,
      autoSummaryTime: newTime,
    });
    // Strict-mode toggle goes through recordManualOverride so a manual
    // flip against an active schedule sets the override timestamp.
    // Only invoked when the value actually changed — saving the form
    // with the same strict-mode value preserves any existing override
    // rather than clearing it back to 0.
    if (Boolean(beforeSettings.strictModeEnabled) !== newStrict) {
      await recordManualOverride(newStrict, storage);
    }
    await storage.setProfile({
      name: document.getElementById("profileName").value,
      tone: _selectedTone(),
    });
    if (newTime !== beforeTime) {
      _notifyWorker("reschedule_daily_summary");
    }
    return { ok: true };
  }

  // Single save engine — paints the indicator and runs the write.
  // Both the debounced (typing) and immediate (radio/checkbox/time)
  // paths funnel through here so every save goes through the same
  // saving → saved/error transition.
  async function runAutosave() {
    indicator.set("saving");
    let result;
    try {
      result = await persistAllSettings();
    } catch (err) {
      console.warn("[herding-cats options] autosave failed", err);
      indicator.set("error", `Couldn't save (${err && err.message ? err.message : "unknown error"})`);
      return;
    }
    if (result.ok) {
      indicator.set("saved");
    } else {
      indicator.set("error", result.message);
    }
  }

  const debouncedSaver = makeDebouncedSaver(runAutosave, 500);

  function scheduleAutosave({ immediate = false } = {}) {
    if (immediate) debouncedSaver.flush();
    else debouncedSaver.schedule();
  }

  // Wire change listeners. Scope is the whole left sidebar (which
  // catches the dev-settings <details> too) plus the lone time input
  // in the right-sidebar summary block. Buttons are excluded by
  // querying input/textarea only — keeps Test / Test voice / Open
  // glossary out of the autosave loop.
  const settingsInputs = document.querySelectorAll(
    '.sidebar-left input, .sidebar-left textarea, ' +
    '.summary-schedule input[type="time"]',
  );
  for (const el of settingsInputs) {
    if (el.dataset.autosaveSkip === "true") continue;
    const t = el.type;
    if (t === "checkbox" || t === "radio" || t === "time") {
      el.addEventListener("change", () =>
        scheduleAutosave({ immediate: true }),
      );
    } else {
      // Text-ish inputs (text, password, url, search, email…) use the
      // `input` event so we save while the user is still focused. The
      // debounce keeps us from hammering storage on every keystroke.
      el.addEventListener("input", () => scheduleAutosave());
    }
  }

  document.getElementById("testConnection").addEventListener("click", async () => {
    status("connStatus", "Checking...");
    const url = document.getElementById("backendUrl").value.trim() || DEFAULT_BACKEND_URL;
    const api = new HerdingCatsAPI(url);
    const body = await api.health();
    if (body == null) {
      status("connStatus", "✗ Service offline.", "bad");
      return;
    }
    const provider = body.llm_provider || "unknown";
    const model = body.llm_model || "unknown";
    if (body.llm_connected) {
      status("connStatus", `✓ ${provider} (${model})`, "good");
    } else {
      status("connStatus", `✗ ${provider} (${model}) down`, "bad");
    }
  });

  document.getElementById("testVoice").addEventListener("click", async () => {
    const tone = _selectedTone();
    const ok = await speakNudge("This is how I'll sound when I nudge you.", tone);
    status(
      "testVoiceStatus",
      ok ? `Spoke sample (${tone}).` : "✗ TTS not available.",
      ok ? "good" : "bad",
    );
  });

  // ---- Stats column --------------------------------------------------
  document.getElementById("clearEvents").addEventListener("click", async () => {
    await storage.set("events", []);
    await renderRecentActivity(storage);
  });

  document.getElementById("summarizeBtn").addEventListener("click", () => runManualSummary(storage));

  // ---- Open glossary --------------------------------------------------
  document
    .getElementById("openGlossary")
    .addEventListener("click", () => _openGlossaryPage());

  for (const btn of document.querySelectorAll(".period-btn")) {
    btn.addEventListener("click", async () => {
      const days = Number(btn.dataset.period);
      if (!Number.isInteger(days) || days < 1) return;
      ui.periodDays = days;
      for (const b of document.querySelectorAll(".period-btn")) {
        b.setAttribute("aria-selected", String(b === btn));
      }
      await renderPeriodBar(storage);
    });
  }

  _wireScheduleHandlers(storage);

  await Promise.all([
    renderGoals(storage),
    renderSettings(storage),
    renderStats(storage),
    renderSchedules(storage),
  ]);
}

// Guard the DOM bootstrap so vitest can import pure helpers from this
// module (validateBackendUrl, makeDebouncedSaver, makeAutosaveIndicator)
// in node env without triggering `new Storage()` or DOM queries.
if (typeof window !== "undefined" && window.document && window.document.getElementById) {
  main().catch((err) => console.error("[herding-cats options]", err));
}
