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

// Brand-aligned palette for the four categories. Source of truth lives
// in extension/styles/brand.css — these hexes mirror --sage / --mist /
// --clay / --azure as a Node-test fallback when getComputedStyle is
// unavailable. The runtime reads from CSS via chartPalette() below so
// changing brand.css updates the charts without touching this file.
const CATEGORY_COLORS = {
  productive: "#93B5A8",   // --sage
  neutral: "#B5A8B8",      // --mist
  unproductive: "#C5708B", // --clay (replaces orange-drift #C68B4F)
  essential: "#8FA5C8",    // --azure
};
const CATEGORY_LABELS = {
  productive: "Productive",
  neutral: "Neutral",
  unproductive: "Off-track",
  essential: "Essential",
};
const CATEGORIES = ["productive", "neutral", "unproductive", "essential"];

// Resolve the four chart colors from brand.css custom properties at
// runtime. Source of truth: --sage / --mist / --clay / --azure. Falls
// back to CATEGORY_COLORS literals when getComputedStyle is unavailable
// or returns empty strings (Node tests, very early page lifecycle).
export function chartPalette() {
  let cs = null;
  try {
    if (typeof document !== "undefined" && document.documentElement) {
      cs = getComputedStyle(document.documentElement);
    }
  } catch {
    cs = null;
  }
  const read = (token, fallback) => {
    if (!cs) return fallback;
    const v = (cs.getPropertyValue(token) || "").trim();
    return v || fallback;
  };
  return {
    sage: read("--sage", CATEGORY_COLORS.productive),
    mist: read("--mist", CATEGORY_COLORS.neutral),
    clay: read("--clay", CATEGORY_COLORS.unproductive),
    azure: read("--azure", CATEGORY_COLORS.essential),
  };
}

// Map category key → chart color via chartPalette() so updates to
// brand.css propagate to the donut and bar charts without a code edit.
function _categoryChartColor(c) {
  const p = chartPalette();
  switch (c) {
    case "productive": return p.sage;
    case "neutral": return p.mist;
    case "unproductive": return p.clay;
    case "essential": return p.azure;
    default: return CATEGORY_COLORS[c];
  }
}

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

  refreshGoalCapReminder(goals);

  await consumeGoalPrefill(storage);
}

// Toggle the ≥5-active-goal banner. Pure DOM helper — exported for
// tests so we can drive it with synthetic goal arrays + a stub element.
export function refreshGoalCapReminder(goals) {
  const activeCount = goals.filter((g) => !g.completedAt).length;
  const banner = document.getElementById("goalCapReminder");
  if (banner) banner.hidden = activeCount < 5;
}

function _renderGoalRow(storage, goal) {
  const li = document.createElement("li");
  li.className = "goal-item" + (goal.completedAt ? " goal-completed" : "");
  li.dataset.goalId = goal.id;

  // Round mauve-rose checkbox: spec lifts .goal-toggle styling from
  // Pastel v7. The <label> wrapper is required for the rules to apply.
  const cbLabel = document.createElement("label");
  cbLabel.className = "goal-toggle";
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
  cbLabel.appendChild(cb);

  const text = document.createElement("span");
  text.className = "goal-text";
  text.textContent = goal.text;
  text.title = "Click to edit";
  text.addEventListener("click", () => _startTextEdit(storage, li, goal, text));

  // Chevron toggles the per-row details (dates + delete). Collapsed by
  // default per the mockup — keeps the row to checkbox + title + chevron,
  // so the 1fr title cell has room to breathe in the 360px column.
  const chevron = document.createElement("button");
  chevron.type = "button";
  chevron.className = "goal-chevron";
  chevron.setAttribute("aria-label", "Show details");
  chevron.setAttribute("aria-expanded", "false");
  chevron.textContent = "▾";
  chevron.addEventListener("click", () => {
    const expanded = li.dataset.expanded === "true";
    if (expanded) {
      delete li.dataset.expanded;
      chevron.setAttribute("aria-expanded", "false");
      chevron.setAttribute("aria-label", "Show details");
    } else {
      li.dataset.expanded = "true";
      chevron.setAttribute("aria-expanded", "true");
      chevron.setAttribute("aria-label", "Hide details");
    }
  });

  const details = document.createElement("div");
  details.className = "goal-details";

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

  details.append(dates, del);

  // `workingUrl` used to render here as a per-goal URL input. Removed
  // alongside the Strict-Mode redesign that shows the user's open
  // productive tabs instead — the field stays in storage as a
  // tombstone (see lib/storage.js) but no UI reads or writes it.
  li.append(cbLabel, text, chevron, details);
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

// Valid values for the tri-state mode toggle. Anything else in storage
// is treated as "normal" so a hand-edited junk value doesn't lock the
// user out of the UI.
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
// field yet. Persists the derived value so the next read is clean and
// the popup / other surfaces see the same shape.
//
// We inspect the *raw* stored settings (not the DEFAULT_SETTINGS-merged
// view) so a returning user who only has `strictModeEnabled: true` in
// storage still triggers the derivation — the merged view would always
// report `mode: "normal"` because that's the default.
//
// Exported so the migration logic can be exercised by a unit test
// without standing up the full DOM.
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
// Strict-mode schedules — sidebar list + Todoist-style modal.
//
// The sidebar shows the heading, a one-line explainer, the "+ Add
// schedule" button, and a list of compact rows (one per schedule).
// Clicking the row's label opens the modal in edit mode; the modal
// is the ONLY place day/time editing happens. Cancel / Esc / backdrop
// close paths all dismiss without persisting.
// ---------------------------------------------------------------------------

const SCHEDULE_PRESETS = {
  weekdays: { days: [1, 2, 3, 4, 5], startMinutes: 9 * 60, endMinutes: 17 * 60 },
  mornings: { days: [1, 2, 3, 4, 5], startMinutes: 8 * 60, endMinutes: 12 * 60 },
  afternoons: { days: [1, 2, 3, 4, 5], startMinutes: 14 * 60, endMinutes: 17 * 60 },
};

// Module-level handle on the editing target. `null` while the modal
// is open in create mode; an id string while editing; `undefined`
// when the modal is closed.
let _editingScheduleId;
// In-memory day selection while the modal is open. Read by the
// validation + save paths; written by the day-pill click handlers
// and the preset buttons. Sourced from the day-pill DOM classes on
// each open so it can't drift across opens.
let _modalSelectedDays = new Set();
// Document-level Esc-key listener — attached only while the modal
// is open so it doesn't intercept Esc keys elsewhere on the page.
let _modalEscHandler = null;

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

// Compact day-range label for the sidebar list row. The redesign
// spec drops per-schedule custom names — every row is rendered from
// days+times, full stop.
function _formatScheduleLabel(schedule) {
  const days = (schedule.days || []).slice().sort((a, b) => a - b);
  return `${_formatDayRange(days)} ${_formatHour(schedule.startMinutes)} – ${_formatHour(schedule.endMinutes)}`;
}

const _DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function _formatDayRange(days) {
  if (days.length === 0) return "(no days)";
  // Special-case [0,6] = Sat-Sun: numerically not consecutive but
  // visually wraps the week. Per the spec.
  if (days.length === 2 && days[0] === 0 && days[1] === 6) return "Sat–Sun";
  if (_isConsecutive(days) && days.length >= 3) {
    return `${_DAY_NAMES[days[0]]}–${_DAY_NAMES[days[days.length - 1]]}`;
  }
  return days.map((d) => _DAY_NAMES[d]).join(", ");
}

function _isConsecutive(days) {
  for (let i = 1; i < days.length; i++) {
    if (days[i] !== days[i - 1] + 1) return false;
  }
  return true;
}

function _formatHour(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const period = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${h12} ${period}` : `${h12}:${String(m).padStart(2, "0")} ${period}`;
}

// -------- Sidebar list --------------------------------------------------

async function renderScheduleList(storage) {
  const list = document.getElementById("scheduleList");
  if (!list) return;
  const schedules = await getSchedules(storage);

  list.innerHTML = "";
  for (const s of schedules) {
    list.appendChild(_renderScheduleListRow(storage, s));
  }

  // ---- PRO-TIER GATE: temporarily disabled ---------------------------
  // The free-tier cap (1 schedule) is on hold while we figure out the
  // pricing story — every user gets unlimited schedules for now.
  // To restore the cap, swap this block back to its previous form:
  //
  //   const settings = await storage.getSettings();
  //   const hint = document.getElementById("scheduleUpgradeHint");
  //   if (hint) {
  //     if (!settings.isPaid && schedules.length >= MAX_SCHEDULES_FREE) {
  //       hint.removeAttribute("hidden");
  //     } else {
  //       hint.setAttribute("hidden", "");
  //     }
  //   }
  //   const addBtn = document.getElementById("addScheduleBtn");
  //   if (addBtn) {
  //     addBtn.disabled = !settings.isPaid && schedules.length >= MAX_SCHEDULES_FREE;
  //   }
  //
  // Until then: always hide the upgrade hint and never disable the
  // Add button.
  const hint = document.getElementById("scheduleUpgradeHint");
  if (hint) hint.setAttribute("hidden", "");
  const addBtn = document.getElementById("addScheduleBtn");
  if (addBtn) addBtn.disabled = false;
}

function _renderScheduleListRow(storage, schedule) {
  const li = document.createElement("li");
  li.className = "schedule-list-row";
  if (!schedule.enabled) li.classList.add("is-disabled");
  li.dataset.id = schedule.id;

  const label = document.createElement("button");
  label.type = "button";
  label.className = "schedule-list-label";
  label.textContent = _formatScheduleLabel(schedule);
  label.title = "Edit schedule";
  label.addEventListener("click", () => openScheduleModal(storage, schedule.id));

  const actions = document.createElement("div");
  actions.className = "schedule-list-actions";

  const toggleWrap = document.createElement("label");
  toggleWrap.className = "schedule-toggle";
  toggleWrap.title = schedule.enabled ? "Disable schedule" : "Enable schedule";
  const toggle = document.createElement("input");
  toggle.type = "checkbox";
  toggle.checked = Boolean(schedule.enabled);
  // Clicks on the toggle area shouldn't bubble up and trigger the row
  // label's onClick. The label is the only click affordance for
  // opening the editor; the toggle is a sibling control.
  toggleWrap.addEventListener("click", (ev) => ev.stopPropagation());
  toggle.addEventListener("change", async () => {
    await toggleSchedule(schedule.id, toggle.checked, storage);
    await renderScheduleList(storage);
  });
  const slider = document.createElement("span");
  slider.className = "schedule-toggle-slider";
  toggleWrap.appendChild(toggle);
  toggleWrap.appendChild(slider);

  const del = document.createElement("button");
  del.type = "button";
  del.className = "schedule-row-delete";
  del.setAttribute("aria-label", "Delete schedule");
  del.textContent = "×";
  del.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    await deleteSchedule(schedule.id, storage);
    await renderScheduleList(storage);
  });

  actions.appendChild(toggleWrap);
  actions.appendChild(del);
  li.appendChild(label);
  li.appendChild(actions);
  return li;
}

// -------- Modal: open / close ------------------------------------------

async function openScheduleModal(storage, scheduleId) {
  // Look up the existing schedule (if any) before flipping any DOM.
  // Avoids a flash of stale fields if the lookup is slow.
  let existing = null;
  if (scheduleId) {
    const all = await getSchedules(storage);
    existing = all.find((s) => s.id === scheduleId) || null;
    if (!existing) return; // schedule deleted under us — bail.
  }
  _editingScheduleId = existing ? existing.id : null;

  const backdrop = document.getElementById("scheduleModalBackdrop");
  const title = document.getElementById("scheduleModalTitle");
  const startEl = document.getElementById("schedStart");
  const endEl = document.getElementById("schedEnd");
  const deleteBtn = document.getElementById("scheduleDeleteBtn");

  title.textContent = existing ? "Edit schedule" : "Schedule strict mode";

  // Default values: create mode prefills weekdays 9–5 (single-click
  // common case); edit mode mirrors the saved record.
  const initialDays = existing
    ? new Set(existing.days || [])
    : new Set([1, 2, 3, 4, 5]);
  startEl.value = existing ? _minutesToHHMM(existing.startMinutes) : "09:00";
  endEl.value = existing ? _minutesToHHMM(existing.endMinutes) : "17:00";

  _modalSelectedDays = initialDays;
  _setDayPills(initialDays);
  _clearScheduleError();

  // Delete button is the bottom-left affordance — only shown when an
  // existing schedule is being edited.
  if (existing) {
    deleteBtn.removeAttribute("hidden");
    deleteBtn.onclick = async () => {
      if (!confirm("Delete this schedule?")) return;
      await deleteSchedule(existing.id, storage);
      _closeScheduleModal();
      await renderScheduleList(storage);
    };
  } else {
    deleteBtn.setAttribute("hidden", "");
    deleteBtn.onclick = null;
  }

  // Esc-key handler — mounted only while the modal is open so it
  // doesn't intercept Esc keys elsewhere on the page.
  _modalEscHandler = (ev) => {
    if (ev.key === "Escape") _closeScheduleModal();
  };
  document.addEventListener("keydown", _modalEscHandler);

  backdrop.removeAttribute("hidden");
}

function _closeScheduleModal() {
  const backdrop = document.getElementById("scheduleModalBackdrop");
  if (backdrop) backdrop.setAttribute("hidden", "");
  _editingScheduleId = undefined;
  _modalSelectedDays = new Set();
  _clearScheduleError();
  if (_modalEscHandler) {
    document.removeEventListener("keydown", _modalEscHandler);
    _modalEscHandler = null;
  }
}

function _setDayPills(daySet) {
  for (const pill of document.querySelectorAll(".day-pill")) {
    const d = Number(pill.dataset.day);
    if (daySet.has(d)) pill.classList.add("is-selected");
    else pill.classList.remove("is-selected");
  }
}

function _showScheduleError(msg) {
  const el = document.getElementById("scheduleError");
  if (!el) return;
  el.textContent = msg;
  el.removeAttribute("hidden");
}

function _clearScheduleError() {
  const el = document.getElementById("scheduleError");
  if (!el) return;
  el.textContent = "";
  el.setAttribute("hidden", "");
  for (const inp of document.querySelectorAll(".time-field input[type='time']")) {
    inp.classList.remove("is-invalid");
  }
}

// -------- Modal: save / validate ---------------------------------------

async function _saveScheduleFromModal(storage) {
  const startEl = document.getElementById("schedStart");
  const endEl = document.getElementById("schedEnd");
  const days = Array.from(_modalSelectedDays).sort((a, b) => a - b);
  const start = _hhmmToMinutes(startEl.value);
  const end = _hhmmToMinutes(endEl.value);

  _clearScheduleError();

  if (days.length === 0) {
    _showScheduleError("Pick at least one day.");
    return;
  }
  if (start == null || end == null) {
    _showScheduleError("Set a start and end time.");
    if (start == null) startEl.classList.add("is-invalid");
    if (end == null) endEl.classList.add("is-invalid");
    return;
  }
  if (start === end) {
    _showScheduleError("Start and end can't be the same.");
    startEl.classList.add("is-invalid");
    endEl.classList.add("is-invalid");
    return;
  }
  // start > end is allowed — treated as overnight by the underlying
  // schedule engine (e.g. Fri 22:00 → Sat 02:00).

  // ---- PRO-TIER GATE: temporarily disabled ---------------------------
  // To restore the free-tier cap on save, reinstate:
  //
  //   const settings = await storage.getSettings();
  //   if (_editingScheduleId === null) {
  //     const existing = await getSchedules(storage);
  //     if (!settings.isPaid && existing.length >= MAX_SCHEDULES_FREE) {
  //       _showScheduleError("Free tier allows 1 schedule. Upgrade for unlimited.");
  //       return;
  //     }
  //     ...
  //   }

  if (_editingScheduleId === null) {
    await addSchedule(
      {
        id: crypto.randomUUID(),
        name: "",
        days,
        startMinutes: start,
        endMinutes: end,
        enabled: true,
      },
      storage,
    );
  } else {
    await updateSchedule(
      _editingScheduleId,
      { days, startMinutes: start, endMinutes: end },
      storage,
    );
  }

  _closeScheduleModal();
  await renderScheduleList(storage);
}

// -------- Wire-up — invoked once from main() --------------------------

function _wireScheduleModal(storage) {
  const addBtn = document.getElementById("addScheduleBtn");
  if (addBtn) {
    addBtn.addEventListener("click", () => openScheduleModal(storage, null));
  }

  // Day pills toggle on click via delegation — the pills live in the
  // modal markup so they exist at page load.
  const pillsContainer = document.getElementById("dayPills");
  if (pillsContainer) {
    pillsContainer.addEventListener("click", (ev) => {
      const pill = ev.target.closest(".day-pill");
      if (!pill) return;
      const d = Number(pill.dataset.day);
      if (_modalSelectedDays.has(d)) {
        _modalSelectedDays.delete(d);
        pill.classList.remove("is-selected");
      } else {
        _modalSelectedDays.add(d);
        pill.classList.add("is-selected");
      }
    });
  }

  // Quick presets — fill day pills + time inputs, do NOT save.
  for (const btn of document.querySelectorAll(".preset-btn")) {
    btn.addEventListener("click", () => {
      const preset = SCHEDULE_PRESETS[btn.dataset.preset];
      if (!preset) return;
      _modalSelectedDays = new Set(preset.days);
      _setDayPills(_modalSelectedDays);
      document.getElementById("schedStart").value = _minutesToHHMM(preset.startMinutes);
      document.getElementById("schedEnd").value = _minutesToHHMM(preset.endMinutes);
      _clearScheduleError();
    });
  }

  // Save / Cancel / X / backdrop / Esc are all close paths.
  const saveBtn = document.getElementById("scheduleSaveBtn");
  if (saveBtn) saveBtn.addEventListener("click", () => _saveScheduleFromModal(storage));
  const cancelBtn = document.getElementById("scheduleCancelBtn");
  if (cancelBtn) cancelBtn.addEventListener("click", _closeScheduleModal);
  const closeBtn = document.getElementById("scheduleModalClose");
  if (closeBtn) closeBtn.addEventListener("click", _closeScheduleModal);

  const backdrop = document.getElementById("scheduleModalBackdrop");
  if (backdrop) {
    backdrop.addEventListener("click", (ev) => {
      // Only close on direct backdrop click — not when a click bubbles
      // up from inside the card.
      if (ev.target === backdrop) _closeScheduleModal();
    });
  }

  // Cross-tab re-render. Another options-page tab or the popup may
  // mutate the list; pick those changes up here without a reload.
  if (
    typeof chrome !== "undefined" &&
    chrome.storage &&
    chrome.storage.onChanged
  ) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes.strict_schedules) {
        renderScheduleList(storage).catch(() => {});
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

// Format minutes for the per-segment legend on the donut. Compact form
// matches the Pastel v7 spec (`4m`, `1h 12m`, `0m`) — keep the donut
// legend short so the four rows stay tidy.
function _fmtMinutesShort(min) {
  const m = Math.round(Number(min) || 0);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem === 0 ? `${h}h` : `${h}h ${rem}m`;
}

async function renderTodayPie(storage) {
  const bucket = await getTodayCategoryMinutes(storage);
  const isEmpty = shouldShowTodayEmpty(bucket);
  const empty = document.getElementById("todayPieEmpty");
  const totalEl = document.getElementById("todayPieTotal");
  const donutCenter = document.getElementById("donutCenter");
  const donutBig = document.getElementById("donutBig");

  // Toggle the overlay text + subtitle from the same predicate so they
  // can never disagree (subtitle visible while "no data" overlay shows
  // would be the obvious bug). Both are gated on isEmpty rather than
  // conditional render so the chart canvas itself stays in the DOM.
  empty.hidden = !isEmpty;
  // Update the legend every render. Hidden via CSS' --soft text when
  // empty; the value just reads "0m" which is honest for that state.
  for (const c of CATEGORIES) {
    const el = document.querySelector(`[data-legend="${c}"]`);
    if (el) el.textContent = _fmtMinutesShort(Number(bucket[c] || 0));
  }
  if (isEmpty) {
    totalEl.textContent = "";
    if (donutCenter) donutCenter.hidden = true;
    if (charts.today) {
      charts.today.destroy();
      charts.today = null;
    }
    return;
  }
  const total = totalMinutes(bucket);
  totalEl.textContent = `${_fmtMinutes(total)} tracked today`;
  // Populate the donut center overlay. Lives over the canvas (CSS
  // position:absolute) so it sits in the doughnut's hole — Chart.js
  // doesn't natively render a center label.
  if (donutCenter && donutBig) {
    donutBig.textContent = _fmtMinutesShort(total);
    donutCenter.hidden = false;
  }

  const data = {
    labels: CATEGORIES.map((c) => CATEGORY_LABELS[c]),
    datasets: [
      {
        data: CATEGORIES.map((c) => Number(bucket[c] || 0)),
        backgroundColor: CATEGORIES.map((c) => _categoryChartColor(c)),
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
        // Built-in legend off — we own the legend markup in HTML so the
        // typography matches the Pastel v7 spec (mono values, --ink).
        legend: { display: false },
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
    backgroundColor: _categoryChartColor(c),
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

  // Soft cap: encourage discipline at 5 active goals via a one-line
  // warning + an explicit "Add anyway" link. The user retains agency.
  // The PredictRequest schema's max_length=20 is the only hard ceiling;
  // this cap is purely UX.
  const SOFT_ACTIVE_GOAL_CAP = 5;

  // Persist the inputs into a new goal row. Shared between the default
  // Add button path and the warning's "Add anyway" path so the two
  // can't drift on validation, status copy, or storage mechanics.
  async function _finalizeGoalAdd() {
    const textInput = document.getElementById("newGoalText");
    const startInput = document.getElementById("newGoalStart");
    const endInput = document.getElementById("newGoalEnd");
    const text = textInput.value.trim();
    if (text.length === 0) {
      status("addGoalStatus", "Goal text is required.", "bad");
      return false;
    }
    if (!_validDateRange(startInput.value, endInput.value)) {
      status("addGoalStatus", "End date must be on or after start date.", "bad");
      return false;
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
    // Always tear the warning down after a successful add — the next
    // attempt re-evaluates the active count from scratch.
    document.getElementById("goalCapWarning").setAttribute("hidden", "");
    await renderGoals(storage);
    return true;
  }

  document.getElementById("addGoalBtn").addEventListener("click", async () => {
    // Count CURRENT active goals before the add. If we're already at
    // (or past — defensive) the soft cap, render the warning and let
    // the user decide. The warning's "Add anyway" button finalises
    // the add via the shared helper.
    const activeNow = await storage.getActiveGoals();
    const warning = document.getElementById("goalCapWarning");
    if (activeNow.length >= SOFT_ACTIVE_GOAL_CAP) {
      warning.removeAttribute("hidden");
      return;
    }
    warning.setAttribute("hidden", "");
    await _finalizeGoalAdd();
  });

  document.getElementById("goalCapAddAnyway").addEventListener("click", async () => {
    await _finalizeGoalAdd();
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

  // Wire change listeners. Scope is the profile modal — all settings
  // live there since the PR 3+4 reshape removed the sidebar. Buttons
  // are excluded by querying input/textarea only — keeps Test
  // connection / Test voice / Open glossary out of the autosave loop.
  // The summary-schedule input lives inside the modal too now, so the
  // single `.profile-modal` selector covers everything.
  const settingsInputs = document.querySelectorAll(
    '.profile-modal input, .profile-modal textarea',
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
  // The original sidebar "Open glossary" button (#openGlossary) was
  // removed in the PR 3+4 grid reshape. The modal version uses a new
  // ID so a future PR can re-introduce a dashboard entry-point without
  // ID collisions. Optional chaining for safety in case markup drifts.
  document
    .getElementById("openGlossaryFromModal")
    ?.addEventListener("click", () => _openGlossaryPage());

  // ---- Topbar navigation ---------------------------------------------
  // Brand + active "Dashboard" link are href="#" so they need
  // preventDefault to avoid a jump-scroll. Glossary mirrors the
  // existing sidebar handler; History opens the stub page until the
  // real History view ships in a later PR.
  document.getElementById("brandHome")?.addEventListener("click", (e) => {
    e.preventDefault();
  });
  document.getElementById("navDashboard")?.addEventListener("click", (e) => {
    e.preventDefault();
  });
  document.getElementById("navGlossary")?.addEventListener("click", (e) => {
    e.preventDefault();
    _openGlossaryPage();
  });
  document.getElementById("navHistory")?.addEventListener("click", (e) => {
    e.preventDefault();
    const url =
      typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL
        ? chrome.runtime.getURL("history/history.html")
        : "../history/history.html";
    try {
      if (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.create) {
        chrome.tabs.create({ url });
      } else {
        window.open(url, "_blank");
      }
    } catch {
      window.open(url, "_blank");
    }
  });
  // ---- Profile modal -------------------------------------------------
  // The modal houses all settings that used to live in the left
  // sidebar. Open/close via the topbar profile button, the X, ESC,
  // or a click on the backdrop itself. Focus returns to the trigger
  // on close. Focus-trap (cycling Tab inside the modal) is left for
  // a follow-up — the modal is small and screen-reader users can
  // navigate it linearly without it.
  const _profileBtn = document.getElementById("profileButton");
  const _profileBackdrop = document.getElementById("profileModalBackdrop");
  const _profileClose = document.getElementById("profileModalClose");

  const _profileWelcome = document.getElementById("profileModalWelcome");

  function _openProfileModal() {
    if (!_profileBackdrop) return;
    // Manual opens never show the welcome banner — that's first-run only.
    if (_profileWelcome) _profileWelcome.hidden = true;
    _profileBackdrop.removeAttribute("hidden");
    const first = _profileBackdrop.querySelector(
      "input, button, select, textarea, [tabindex]:not([tabindex='-1'])",
    );
    if (first && typeof first.focus === "function") first.focus();
  }
  function _closeProfileModal() {
    if (!_profileBackdrop) return;
    _profileBackdrop.setAttribute("hidden", "");
    if (_profileWelcome) _profileWelcome.hidden = true;
    if (_profileBtn && typeof _profileBtn.focus === "function") {
      _profileBtn.focus();
    }
    // First-time onboarding: any close path flips the flag so the modal
    // never auto-opens again. Fire-and-forget; the storage write doesn't
    // block the UX of dismissing the modal.
    storage.getSettings().then((s) => {
      if (s.onboarded !== true) storage.setSettings({ onboarded: true });
    });
  }

  // First-run auto-open. If `settings.onboarded` is not yet `true`,
  // open the modal with the welcome banner visible.
  async function _maybeAutoOpenForOnboarding() {
    try {
      const s = await storage.getSettings();
      if (s.onboarded === true) return;
      if (_profileWelcome) _profileWelcome.hidden = false;
      _openProfileModal();
      // _openProfileModal would have hidden the welcome banner; undo
      // because this is the first-run path. Re-show after open() runs.
      if (_profileWelcome) _profileWelcome.hidden = false;
    } catch (err) {
      console.warn("[herding-cats] onboarding auto-open failed", err);
    }
  }

  _profileBtn?.addEventListener("click", _openProfileModal);
  _profileClose?.addEventListener("click", _closeProfileModal);
  // Fire first-run detection (await-less; failures don't block init).
  _maybeAutoOpenForOnboarding();

  // ---- Mode toggle (topbar) ------------------------------------------
  // Source of truth for `settings.mode`. On first dashboard load for a
  // returning user we derive the value from the legacy
  // `strictModeEnabled` boolean and persist it; clicks here update
  // both `mode` and `strictModeEnabled` together so consumers like
  // strict-schedule.js alarms keep working without refactor.
  const _initialMode = await _resolveAndPersistMode(storage);
  _renderModeToggle(_initialMode);
  // Keep the hidden strict-mode checkbox in the Profile modal in sync
  // so persistAllSettings reads the right value on the next autosave.
  const _strictCb = document.getElementById("strictModeEnabled");
  if (_strictCb) _strictCb.checked = _initialMode === "strict";

  for (const btn of document.querySelectorAll("#modeToggle .mode-cat")) {
    btn.addEventListener("click", async () => {
      const next = btn.dataset.mode;
      if (!VALID_MODES.includes(next)) return;
      const before = await storage.getSettings();
      const wasStrict = Boolean(before.strictModeEnabled);
      const willStrict = next === "strict";
      await storage.setSettings({
        mode: next,
        strictModeEnabled: willStrict,
      });
      // Mirror the change into the modal's hidden checkbox so the
      // autosave loop doesn't undo us on the next persist.
      if (_strictCb) _strictCb.checked = willStrict;
      // If strict-mode actually flipped, run through recordManualOverride
      // so a click against an active schedule registers the override
      // window — same semantics the legacy checkbox had.
      if (wasStrict !== willStrict) {
        try {
          await recordManualOverride(willStrict, storage);
        } catch (err) {
          console.warn("[herding-cats options] recordManualOverride failed", err);
        }
      }
      _renderModeToggle(next);
    });
  }

  _profileBackdrop?.addEventListener("click", (e) => {
    if (e.target === _profileBackdrop) _closeProfileModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!_profileBackdrop || _profileBackdrop.hasAttribute("hidden")) return;
    _closeProfileModal();
  });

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

  // Chart-type toggle (bar / pie). Both charts render independently on
  // load — this handler flips the `hidden` attribute so a single canvas
  // is visible at a time, then nudges Chart.js to resize. The pie
  // wrapper starts `hidden`, so the first reveal needs a resize() to
  // pick up its real width — without it Chart.js keeps the 0x0 layout
  // it computed during the initial off-screen render.
  for (const btn of document.querySelectorAll(".chart-toggle-btn")) {
    btn.addEventListener("click", () => {
      const target = btn.dataset.chart;
      if (!target) return;
      for (const b of document.querySelectorAll(".chart-toggle-btn")) {
        b.setAttribute("aria-pressed", String(b.dataset.chart === target));
      }
      for (const c of document.querySelectorAll("[data-chart-id]")) {
        if (c.dataset.chartId === target) c.removeAttribute("hidden");
        else c.setAttribute("hidden", "");
      }
      if (target === "pie" && charts.today) charts.today.resize();
      if (target === "bar" && charts.period) charts.period.resize();
    });
  }

  _wireScheduleModal(storage);

  await Promise.all([
    renderGoals(storage),
    renderSettings(storage),
    renderStats(storage),
    renderScheduleList(storage),
  ]);
}

// Guard the DOM bootstrap so vitest can import pure helpers from this
// module (validateBackendUrl, makeDebouncedSaver, makeAutosaveIndicator)
// in node env without triggering `new Storage()` or DOM queries.
if (typeof window !== "undefined" && window.document && window.document.getElementById) {
  main().catch((err) => console.error("[herding-cats options]", err));
}
