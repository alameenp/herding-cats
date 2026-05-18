// PR 21 Phase D — History page.
//
// Reads sanitized events from chrome.storage.local via Storage.getEvents()
// and renders a filterable, paginated list. Mode toggle in the topbar
// mirrors options.js / popup.js (Phase A invariant — `mode` + the legacy
// `strictModeEnabled` boolean stay in sync so the strict-schedule alarm
// code keeps working unchanged).

import { Storage } from "../lib/storage.js";

const PAGE_SIZE = 50;
const VALID_MODES = ["off", "normal", "strict"];
const SEARCH_DEBOUNCE_MS = 200;

// ---------------- Pure helpers (exported for tests) -------------------

// Range cutoff in epoch-ms. "today" = local midnight; "5d"/"2w" = sliding
// windows. Anything else returns 0 (i.e. show everything).
export function rangeToCutoffMs(range, now = Date.now()) {
  if (range === "today") {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  if (range === "5d") return now - 5 * 24 * 60 * 60 * 1000;
  if (range === "2w") return now - 14 * 24 * 60 * 60 * 1000;
  return 0;
}

export function hostnameOf(url) {
  if (!url || typeof url !== "string") return "";
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

// Apply range + classification + search filters in one pass. Events are
// assumed already sanitized by storage.getEvents().
export function applyFilters(events, opts, now = Date.now()) {
  const { range = "today", classification = "ALL", search = "" } = opts || {};
  const cutoff = rangeToCutoffMs(range, now);
  const needle = (search || "").trim().toLowerCase();
  return events.filter((e) => {
    const ts = new Date(e.timestamp).getTime();
    if (!Number.isFinite(ts) || ts < cutoff) return false;
    if (classification !== "ALL" && e.classification !== classification) return false;
    if (needle) {
      const title = (e.page_title || "").toLowerCase();
      const host = hostnameOf(e.url).toLowerCase();
      if (!title.includes(needle) && !host.includes(needle)) return false;
    }
    return true;
  });
}

// "10:42 AM" for events <24h old, "May 15, 10:42 AM" for older ones.
// Falls back to the raw ISO string if Date parsing fails (defensive —
// _sanitizeStoredEvent should have caught these).
export function formatRowTime(isoTimestamp, now = Date.now()) {
  if (!isoTimestamp) return "";
  const d = new Date(isoTimestamp);
  const ms = d.getTime();
  if (!Number.isFinite(ms)) return String(isoTimestamp);
  const sameDay = ms >= rangeToCutoffMs("today", now);
  if (sameDay) {
    return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  return (
    d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) +
    ", " +
    d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
  );
}

// ---------------- Mode toggle (mirrors popup.js Phase A) --------------

function _renderModeToggle(mode) {
  for (const btn of document.querySelectorAll("#modeToggle .mode-cat")) {
    const isActive = btn.dataset.mode === mode;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-checked", String(isActive));
  }
}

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

// ---------------- DOM rendering --------------------------------------

const _state = {
  all: [],
  filtered: [],
  rendered: 0,
  range: "today",
  classification: "ALL",
  search: "",
};

function _favicon(url) {
  const host = hostnameOf(url);
  if (!host) return null;
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`;
}

function _formatConfidence(c) {
  if (c == null) return "—";
  const n = Number(c);
  if (!Number.isFinite(n)) return "—";
  return n.toFixed(2);
}

function _renderRow(event) {
  const li = document.createElement("li");
  li.className = "history-row";
  li.dataset.cls = event.classification;

  const time = document.createElement("span");
  time.className = "row-time";
  time.textContent = formatRowTime(event.timestamp);

  // Favicon via Google's s2 service; swap to an emoji on load error
  // because broken hostnames + tracker-blocking extensions can NXDOMAIN
  // the request and leave a chrome-broken-image placeholder.
  const faviconUrl = _favicon(event.url);
  let icon;
  if (faviconUrl) {
    icon = document.createElement("img");
    icon.className = "row-favicon";
    icon.alt = "";
    icon.width = 16;
    icon.height = 16;
    icon.src = faviconUrl;
    icon.addEventListener(
      "error",
      () => {
        const fallback = document.createElement("span");
        fallback.className = "row-favicon-fallback";
        fallback.setAttribute("aria-hidden", "true");
        fallback.textContent = "📄";
        icon.replaceWith(fallback);
      },
      { once: true },
    );
  } else {
    icon = document.createElement("span");
    icon.className = "row-favicon-fallback";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "📄";
  }

  const page = document.createElement("div");
  page.className = "row-page";
  const title = document.createElement("div");
  title.className = "row-title";
  title.textContent = event.page_title || hostnameOf(event.url) || event.url || "(untitled)";
  title.title = event.page_title || event.url || "";
  const host = document.createElement("div");
  host.className = "row-host";
  host.textContent = hostnameOf(event.url) || "";
  page.appendChild(title);
  page.appendChild(host);

  const badge = document.createElement("span");
  badge.className = "row-badge";
  badge.dataset.cls = event.classification;
  badge.textContent = event.classification === "UNPRODUCTIVE" ? "OFF-TRACK" : event.classification;

  const goal = document.createElement("span");
  goal.className = "row-goal";
  goal.textContent = event.matched_goal || "—";
  goal.title = event.matched_goal || "";

  const conf = document.createElement("span");
  conf.className = "row-confidence";
  conf.textContent = _formatConfidence(event.confidence);

  li.appendChild(time);
  li.appendChild(icon);
  li.appendChild(page);
  li.appendChild(badge);
  li.appendChild(goal);
  li.appendChild(conf);
  return li;
}

function _renderInitial() {
  const list = document.getElementById("historyList");
  const empty = document.getElementById("historyEmpty");
  if (!list) return;
  list.replaceChildren();
  _state.rendered = 0;

  if (_state.filtered.length === 0) {
    if (empty) empty.removeAttribute("hidden");
    _updatePagination();
    return;
  }
  if (empty) empty.setAttribute("hidden", "");
  _appendNextPage();
}

function _appendNextPage() {
  const list = document.getElementById("historyList");
  if (!list) return;
  const end = Math.min(_state.rendered + PAGE_SIZE, _state.filtered.length);
  const frag = document.createDocumentFragment();
  for (let i = _state.rendered; i < end; i++) {
    frag.appendChild(_renderRow(_state.filtered[i]));
  }
  list.appendChild(frag);
  _state.rendered = end;
  _updatePagination();
}

function _updatePagination() {
  const showMore = document.getElementById("showMore");
  const counter = document.getElementById("paginationCounter");
  const total = _state.filtered.length;
  if (showMore) {
    if (_state.rendered < total) showMore.removeAttribute("hidden");
    else showMore.setAttribute("hidden", "");
  }
  if (counter) {
    if (total === 0) counter.textContent = "";
    else counter.textContent = `Showing ${_state.rendered} of ${total}`;
  }
}

function _refilterAndRender() {
  _state.filtered = applyFilters(_state.all, {
    range: _state.range,
    classification: _state.classification,
    search: _state.search,
  });
  _renderInitial();
}

function _wireFilters() {
  for (const tab of document.querySelectorAll(".range-tab")) {
    tab.addEventListener("click", () => {
      const next = tab.dataset.range;
      if (!next || next === _state.range) return;
      _state.range = next;
      for (const t of document.querySelectorAll(".range-tab")) {
        const isActive = t.dataset.range === next;
        t.classList.toggle("active", isActive);
        t.setAttribute("aria-selected", String(isActive));
      }
      _refilterAndRender();
    });
  }

  const classFilter = document.getElementById("classFilter");
  classFilter?.addEventListener("change", () => {
    _state.classification = classFilter.value;
    _refilterAndRender();
  });

  const search = document.getElementById("searchInput");
  let searchTimer = null;
  search?.addEventListener("input", () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      _state.search = search.value || "";
      _refilterAndRender();
    }, SEARCH_DEBOUNCE_MS);
  });

  const showMore = document.getElementById("showMore");
  showMore?.addEventListener("click", () => _appendNextPage());
}

function _wireProfileButton() {
  // Profile modal lives on the dashboard; clicking here navigates there.
  const btn = document.getElementById("profileButton");
  btn?.addEventListener("click", () => {
    window.location.href = "../options/options.html";
  });
}

async function main() {
  const storage = new Storage();
  const events = await storage.getEvents();
  // Newest first — list renders top-down so most recent classification
  // is the first visible row.
  events.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  _state.all = events;
  _refilterAndRender();
  _wireFilters();
  _wireProfileButton();
  _initModeToggle(storage).catch((err) => {
    console.error("[herding-cats][history] mode toggle init failed", err);
  });
}

// Guard the DOM bootstrap so vitest can import pure helpers from this
// module (rangeToCutoffMs, applyFilters, formatRowTime) in the node env
// without triggering `new Storage()` or DOM queries at import time.
// Same pattern as popup.js.
if (typeof window !== "undefined" && window.document && window.document.getElementById) {
  main().catch((err) => {
    console.error("[herding-cats][history] init failed", err);
  });
}
