// Glossary review page — alphabetically-indexed, searchable, card-based.
//
// Data flows: load → listEntries → group by first letter → render section
// per letter → cards in a horizontally-scrolling row. Search collapses
// the alphabetical view to a single "Results" row.
//
// Pure helpers (groupByLetter, filterEntries, formatRelativeDate) are
// exported so they can be unit-tested without a DOM.

import { GlossaryStore } from "../lib/glossary.js";
import { Storage } from "../lib/storage.js";

const SEARCH_DEBOUNCE_MS = 150;
const DEFINITION_PREVIEW_CHARS = 180;
const VALID_MODES = ["off", "normal", "strict"];

// Lazy-init: pure-helper imports (tests, design preview via file://)
// must not trigger a chrome.storage.local resolution. `main()` builds
// it after the document is confirmed ready.
let store = null;

// In-memory cache of the last loaded entries — search filters against
// this rather than re-reading chrome.storage on every keystroke.
const state = {
  entries: [],
  query: "",
  modalEntryKey: null, // lowercased term key, or null when modal is closed
  modalMode: "view", // "view" | "edit"
  modalReturnFocus: null, // element that opened the modal
};

// =============================================================================
// Pure helpers
// =============================================================================

// "FIR" → "F"; "100GbE" → "#"; "" / null → "#" (defensive). Used to
// build the alphabetical section letters.
export function letterBucket(term) {
  const t = String(term || "").trim();
  if (!t) return "#";
  const first = t[0];
  return /[a-zA-Z]/.test(first) ? first.toUpperCase() : "#";
}

// Group entries into a sorted list of `{ letter, entries }`. "#"
// (non-letter) sorts last so the alphabet reads left-to-right and the
// catch-all bucket is below.
export function groupByLetter(entries) {
  const buckets = new Map();
  for (const e of entries || []) {
    if (!e || !e.term) continue;
    const k = letterBucket(e.term);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(e);
  }
  const out = [];
  for (const [letter, list] of buckets) {
    list.sort((a, b) =>
      String(a.term).toLowerCase().localeCompare(String(b.term).toLowerCase()),
    );
    out.push({ letter, entries: list });
  }
  out.sort((a, b) => {
    if (a.letter === "#") return 1;
    if (b.letter === "#") return -1;
    return a.letter.localeCompare(b.letter);
  });
  return out;
}

// Case-insensitive substring filter across term + definition + example.
// Empty query returns the input untouched.
export function filterEntries(entries, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return entries || [];
  return (entries || []).filter((e) => {
    if (!e) return false;
    const t = String(e.term || "").toLowerCase();
    const d = String(e.definition || "").toLowerCase();
    const ex = String(e.example || "").toLowerCase();
    return t.includes(q) || d.includes(q) || ex.includes(q);
  });
}

// Compact relative date — "2 minutes ago" / "3 days ago" / "May 11, 2026".
// Falls back to the original ISO string if parsing fails.
export function formatRelativeDate(isoString, nowMs = Date.now()) {
  if (!isoString) return "";
  const t = Date.parse(isoString);
  if (!Number.isFinite(t)) return String(isoString);
  const diff = nowMs - t;
  const min = 60 * 1000;
  const hr = 60 * min;
  const day = 24 * hr;
  if (diff < min) return "just now";
  if (diff < hr) {
    const n = Math.floor(diff / min);
    return `${n} minute${n === 1 ? "" : "s"} ago`;
  }
  if (diff < day) {
    const n = Math.floor(diff / hr);
    return `${n} hour${n === 1 ? "" : "s"} ago`;
  }
  if (diff < 7 * day) {
    const n = Math.floor(diff / day);
    return `${n} day${n === 1 ? "" : "s"} ago`;
  }
  // Older than a week — show absolute date so the user can orient.
  const d = new Date(t);
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

// Small util shared with the card body — keeps the preview a fixed
// length so cards stay the same visual weight on the row.
export function truncate(s, max) {
  const str = String(s || "");
  return str.length > max ? `${str.slice(0, max - 1).trimEnd()}…` : str;
}

// =============================================================================
// DOM render
// =============================================================================

function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function makeCard(entry) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "glossary-card";
  btn.dataset.term = entry.term.toLowerCase();
  btn.dataset.source = entry.source === "ai" ? "ai" : "manual";
  btn.setAttribute("aria-label", `${entry.term}. Open detail`);

  const term = document.createElement("div");
  term.className = "glossary-card-term";
  term.textContent = entry.term;

  const def = document.createElement("div");
  def.className = "glossary-card-def";
  def.textContent = truncate(entry.definition, DEFINITION_PREVIEW_CHARS);

  const source = document.createElement("div");
  source.className = "glossary-card-source";
  const host = hostnameOf(entry.source_url);
  source.textContent = host ? `from ${host}` : "";

  btn.append(term, def, source);
  btn.addEventListener("click", () => openModal(entry.term, btn));
  return btn;
}

function makeRow(entries, ariaLabel) {
  const row = document.createElement("div");
  row.className = "glossary-row";
  row.setAttribute("role", "list");
  if (ariaLabel) row.setAttribute("aria-label", ariaLabel);
  for (const e of entries) {
    const card = makeCard(e);
    card.setAttribute("role", "listitem");
    row.appendChild(card);
  }
  // Used to attach a wheel-to-scrollLeft handler so the row could be
  // horizontally scrolled with a vertical wheel. The row is now a
  // wrapping CSS grid (see glossary.css `.glossary-row`) and there's
  // no horizontal overflow to scroll — the handler became a no-op
  // that also blocked normal page scrolling via preventDefault, so it
  // was removed.
  row.tabIndex = -1;
  return row;
}

function renderGrouped(grid, entries) {
  const groups = groupByLetter(entries);
  for (const { letter, entries: list } of groups) {
    const section = document.createElement("section");
    section.className = "glossary-section";
    section.setAttribute("aria-label", `Terms starting with ${letter}`);

    const letterEl = document.createElement("div");
    letterEl.className = "glossary-letter";
    letterEl.textContent = letter;

    section.appendChild(letterEl);
    section.appendChild(makeRow(list, `Terms starting with ${letter}`));
    grid.appendChild(section);
  }
}

function renderResults(grid, entries) {
  const section = document.createElement("section");
  section.className = "glossary-section";
  section.setAttribute("aria-label", "Search results");

  const label = document.createElement("div");
  label.className = "glossary-letter";
  label.textContent = "Results";
  label.style.fontSize = "1.25rem";
  label.style.letterSpacing = "0.04em";
  label.style.textTransform = "uppercase";
  label.style.opacity = "0.7";

  section.appendChild(label);
  section.appendChild(makeRow(entries, "Search results"));
  grid.appendChild(section);
}

async function render() {
  const grid = document.getElementById("grid");
  const empty = document.getElementById("empty-state");
  const noResults = document.getElementById("no-results");
  const countTag = document.getElementById("countTag");

  grid.innerHTML = "";

  const all = state.entries;
  countTag.textContent = all.length
    ? `${all.length} term${all.length === 1 ? "" : "s"} saved`
    : "";

  if (all.length === 0) {
    empty.hidden = false;
    noResults.hidden = true;
    return;
  }
  empty.hidden = true;

  if (state.query) {
    const visible = filterEntries(all, state.query);
    if (visible.length === 0) {
      noResults.hidden = false;
      document.getElementById("no-results-query").textContent = state.query;
      return;
    }
    noResults.hidden = true;
    renderResults(grid, visible);
  } else {
    noResults.hidden = true;
    renderGrouped(grid, all);
  }
}

async function loadAndRender() {
  state.entries = await store.listEntries();
  await render();
}

// =============================================================================
// Search
// =============================================================================

function _debounce(fn, ms) {
  let t = null;
  return (...args) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => {
      t = null;
      fn(...args);
    }, ms);
  };
}

function wireSearch() {
  const input = document.getElementById("search");
  const clear = document.getElementById("searchClear");
  const apply = _debounce((value) => {
    state.query = value.trim();
    clear.hidden = state.query.length === 0;
    render();
  }, SEARCH_DEBOUNCE_MS);
  input.addEventListener("input", (e) => apply(e.target.value));
  clear.addEventListener("click", () => {
    input.value = "";
    state.query = "";
    clear.hidden = true;
    render();
    input.focus();
  });
}

// =============================================================================
// Modal — detail / edit / delete
// =============================================================================

function _focusableInsideModal() {
  const modal = document.getElementById("modal");
  return Array.from(
    modal.querySelectorAll(
      'button:not([hidden]), input:not([hidden]), textarea:not([hidden]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => !el.hasAttribute("hidden") && !el.disabled);
}

function _trapFocus(e) {
  if (e.key !== "Tab") return;
  const focusables = _focusableInsideModal();
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    last.focus();
    e.preventDefault();
  } else if (!e.shiftKey && document.activeElement === last) {
    first.focus();
    e.preventDefault();
  }
}

function _onModalKeydown(e) {
  if (e.key === "Escape") {
    closeModal();
    return;
  }
  _trapFocus(e);
}

function openModal(term, returnFocusEl) {
  // Explicit null/undefined guard. Without this, page-init code that
  // accidentally passes nothing would silently render an empty modal
  // when the entries-find returned undefined-coerced match.
  if (term == null) return;
  const entry = state.entries.find(
    (e) => e.term.toLowerCase() === String(term).toLowerCase(),
  );
  if (!entry) return;

  state.modalEntryKey = entry.term.toLowerCase();
  state.modalMode = "view";
  state.modalReturnFocus = returnFocusEl || null;

  // Always open in view mode — clear any leftover .is-editing from a
  // previous open that closed mid-edit.
  switchToViewMode(entry);
  _showModal();
}

function _showModal() {
  const backdrop = document.getElementById("modal-backdrop");
  const modal = document.getElementById("modal");
  backdrop.hidden = false;
  backdrop.setAttribute("aria-hidden", "false");
  modal.hidden = false;
  document.addEventListener("keydown", _onModalKeydown);
  backdrop.addEventListener("click", closeModal, { once: true });

  // Default focus on close button — non-destructive, keyboard-reachable.
  setTimeout(() => {
    document.getElementById("modal-close").focus();
  }, 0);
}

function closeModal() {
  const backdrop = document.getElementById("modal-backdrop");
  const modal = document.getElementById("modal");
  backdrop.hidden = true;
  backdrop.setAttribute("aria-hidden", "true");
  modal.hidden = true;
  // Reset the mode toggle so the next open starts in view mode even
  // if the user closed mid-edit (via Esc, X, or backdrop click).
  modal.classList.remove("is-editing");
  document.removeEventListener("keydown", _onModalKeydown);

  const ret = state.modalReturnFocus;
  state.modalEntryKey = null;
  state.modalMode = "view";
  state.modalReturnFocus = null;

  if (ret && typeof ret.focus === "function") {
    try {
      ret.focus();
    } catch {
      /* element gone — swallow */
    }
  }
}

// View/edit visibility is driven by an `.is-editing` class on the
// modal root — CSS hides the inactive panel + its action buttons.
// Populate functions only write field values; they don't toggle.

function _populateView(entry) {
  document.getElementById("modal-term").textContent = entry.term;
  const badge = document.getElementById("modal-source-badge");
  badge.textContent = entry.source === "ai" ? "AI" : "Manual";
  badge.dataset.source = entry.source === "ai" ? "ai" : "manual";

  document.getElementById("modal-def").textContent = entry.definition || "";
  const ex = document.getElementById("modal-example");
  if (entry.example) {
    ex.textContent = `"${entry.example}"`;
    ex.hidden = false;
  } else {
    ex.hidden = true;
  }

  const synsEl = document.getElementById("modal-synonyms");
  synsEl.innerHTML = "";
  if (Array.isArray(entry.synonyms) && entry.synonyms.length > 0) {
    for (const s of entry.synonyms) {
      const li = document.createElement("li");
      li.textContent = s;
      synsEl.appendChild(li);
    }
    synsEl.hidden = false;
  } else {
    synsEl.hidden = true;
  }

  const source = document.getElementById("modal-source");
  if (entry.source_url) {
    const label = escapeHtml(entry.source_title || hostnameOf(entry.source_url));
    source.innerHTML = `From: <a href="${escapeHtml(entry.source_url)}" target="_blank" rel="noreferrer">${label}</a>`;
  } else {
    source.textContent = "";
  }
  document.getElementById("modal-captured").textContent = entry.captured_at
    ? `Captured ${formatRelativeDate(entry.captured_at)}`
    : "";
}

function _populateEdit(entry) {
  document.getElementById("edit-term").value = entry.term;
  document.getElementById("edit-def").value = entry.definition || "";
  document.getElementById("edit-example").value = entry.example || "";
}

// Public-ish mode switchers. The CSS `.glossary-modal.is-editing` rule
// flips which body + action group renders; these helpers also refresh
// the relevant fields and move focus to the right input/button so the
// transition feels instantaneous.
function switchToEditMode(entry) {
  _populateEdit(entry);
  document.getElementById("modal").classList.add("is-editing");
  state.modalMode = "edit";
  setTimeout(() => document.getElementById("edit-term").focus(), 0);
}

function switchToViewMode(entry) {
  _populateView(entry);
  document.getElementById("modal").classList.remove("is-editing");
  state.modalMode = "view";
}

function wireModal() {
  document.getElementById("modal-close").addEventListener("click", closeModal);
  document.getElementById("modal-edit-btn").addEventListener("click", () => {
    if (!state.modalEntryKey) return;
    const entry = state.entries.find(
      (e) => e.term.toLowerCase() === state.modalEntryKey,
    );
    if (!entry) return;
    switchToEditMode(entry);
  });
  document.getElementById("modal-cancel-btn").addEventListener("click", () => {
    if (!state.modalEntryKey) return;
    const entry = state.entries.find(
      (e) => e.term.toLowerCase() === state.modalEntryKey,
    );
    if (!entry) return;
    switchToViewMode(entry);
  });
  document.getElementById("modal-save-btn").addEventListener("click", async () => {
    if (!state.modalEntryKey) return;
    const existing = state.entries.find(
      (e) => e.term.toLowerCase() === state.modalEntryKey,
    );
    if (!existing) return;
    const newTerm = document.getElementById("edit-term").value.trim();
    const newDef = document.getElementById("edit-def").value.trim();
    const newEx = document.getElementById("edit-example").value.trim();
    if (!newTerm || !newDef) return; // silent no-op on incomplete save
    const oldKey = state.modalEntryKey;
    if (newTerm.toLowerCase() !== oldKey) {
      // Rename: delete old, save new under the new key.
      await store.deleteEntry(existing.term);
      await store.saveEntry({
        ...existing,
        term: newTerm,
        definition: newDef,
        example: newEx || null,
        manually_edited: true,
      });
    } else {
      await store.updateEntry(existing.term, {
        term: newTerm,
        definition: newDef,
        example: newEx || null,
        manually_edited: true,
      });
    }
    await loadAndRender();
    // Re-anchor the modal to the (possibly renamed) entry.
    state.modalEntryKey = newTerm.toLowerCase();
    const updated = state.entries.find(
      (e) => e.term.toLowerCase() === state.modalEntryKey,
    );
    if (updated) switchToViewMode(updated);
  });
  document.getElementById("modal-delete-btn").addEventListener("click", async () => {
    if (!state.modalEntryKey) return;
    const entry = state.entries.find(
      (e) => e.term.toLowerCase() === state.modalEntryKey,
    );
    if (!entry) return;
    if (!confirm(`Delete "${entry.term}" from your glossary?`)) return;
    await store.deleteEntry(entry.term);
    closeModal();
    await loadAndRender();
  });
}

// =============================================================================
// Topbar — mode toggle + profile button
// =============================================================================
//
// Mirrors history.js / popup.js / options.js so all four surfaces read
// and write the same settings.mode field. Kept inline (rather than
// extracted) until the topbar partial is hoisted (PR 21 follow-up).

function _renderModeToggle(mode) {
  for (const btn of document.querySelectorAll("#modeToggle .mode-cat")) {
    const isActive = btn.dataset.mode === mode;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-checked", String(isActive));
  }
}

async function _resolveAndPersistMode(storage) {
  const raw = (await storage.get("settings", {})) || {};
  if (VALID_MODES.includes(raw.mode)) return raw.mode;
  const derived = raw.strictModeEnabled ? "strict" : "normal";
  await storage.setSettings({
    mode: derived,
    strictModeEnabled: derived === "strict",
  });
  return derived;
}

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

function _wireProfileButton() {
  // Profile modal lives on the dashboard; clicking here navigates there.
  const btn = document.getElementById("profileButton");
  btn?.addEventListener("click", () => {
    window.location.href = "../options/options.html";
  });
}

// =============================================================================
// Bootstrap
// =============================================================================

async function main() {
  store = new GlossaryStore();
  wireSearch();
  wireModal();
  await loadAndRender();

  const storage = new Storage();
  _wireProfileButton();
  _initModeToggle(storage).catch((err) => {
    console.error("[herding-cats][glossary] mode toggle init failed", err);
  });

  // Cross-tab sync — saving in another tab updates this one without a reload.
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (!changes || !changes.glossary_entries) return;
      loadAndRender();
    });
  } catch {
    /* swallow — vitest / file:// preview won't have chrome.storage */
  }
}

// Guard `main()` to a real chrome context so vitest can import the pure
// helpers (letterBucket, groupByLetter, filterEntries, formatRelativeDate,
// truncate) without booting the DOM render path.
if (typeof window !== "undefined" && window.document && window.document.getElementById) {
  main().catch((err) => console.error("[herding-cats glossary]", err));
}
