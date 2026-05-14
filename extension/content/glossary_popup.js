// In-page glossary content script.
//
// Three concerns, one file (the content-script bridge is per-page and
// keeping them together avoids the multi-script-include dance):
//
//  1. Editable popup UI — receives {type:"hc_glossary", cmd:"ADD"|"LOOKUP"}
//     messages from the service worker (which is what the context-menu
//     onClicked handler emits). Shows a small floating card with Term,
//     Definition, Example, source line, and Save / Generate with AI /
//     Cancel actions. The "Generate with AI" button is gated on the
//     daily AI quota tracked in chrome.storage.local.
//
//  2. Inline highlighting — on document_idle, fetches the user's saved
//     glossary, walks visible text nodes (skipping inputs / contenteditable
//     / script / style / code), and wraps whole-word matches with a
//     <hc-term> custom element styled via the injected CSS.
//
//  3. Hover tooltip — pointer enters a <hc-term>, 300 ms delay, small
//     tooltip below the word with the saved definition + "Open card"
//     button that reopens the editable popup pre-populated.
//
// All UI lives inside a single Shadow-DOM-less host node with the
// `#hc-glossary-host` id so it can't conflict with the host page.
// Styles are injected by Chrome via manifest.content_scripts[0].css
// (not a runtime <link> append) — that route uses the extension's
// isolated style world and survives strict page CSP. The CSS file is
// also kept under web_accessible_resources for any downstream tooling
// that still expects a fetchable URL.

(() => {
  const HOST_ID = "hc-glossary-host";
  const POPUP_ID = "hc-glossary-popup";
  const TOOLTIP_ID = "hc-glossary-tooltip";
  const HIGHLIGHT_TAG = "HC-TERM";
  const STORAGE_KEY_ENTRIES = "glossary_entries";
  const STORAGE_KEY_SETTINGS = "settings";
  const STORAGE_KEY_GOALS = "goals";
  const AI_USAGE_PREFIX = "ai_glossary_usage_";
  const DEFAULT_AI_QUOTA = 5;
  const HOVER_OPEN_MS = 300;
  const HOVER_CLOSE_MS = 200;


  if (typeof window === "undefined" || !window.document) return;
  // Guard against double-injection — Chrome will sometimes inject the
  // content script twice during quick reloads.
  if (window.__hcGlossaryInjected) return;
  window.__hcGlossaryInjected = true;

  // -------------------------------------------------------------------------
  // chrome.storage helpers (no import in a content script — minimal inline)
  // -------------------------------------------------------------------------

  function todayKey(now = Date.now()) {
    const d = new Date(now);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  async function storageGet(key, def = null) {
    return new Promise((res) => {
      try {
        chrome.storage.local.get(key, (obj) => {
          res(key in obj && obj[key] !== undefined ? obj[key] : def);
        });
      } catch {
        res(def);
      }
    });
  }
  async function storageSet(key, value) {
    return new Promise((res) => {
      try {
        chrome.storage.local.set({ [key]: value }, () => res());
      } catch {
        res();
      }
    });
  }

  async function readEntries() {
    const raw = await storageGet(STORAGE_KEY_ENTRIES, {});
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }

  async function readSettings() {
    const s = await storageGet(STORAGE_KEY_SETTINGS, {});
    return s && typeof s === "object" ? s : {};
  }

  async function readActiveGoalTexts() {
    const goals = await storageGet(STORAGE_KEY_GOALS, []);
    if (!Array.isArray(goals)) return [];
    const today = new Date().toISOString().slice(0, 10);
    return goals
      .filter(
        (g) =>
          g &&
          typeof g === "object" &&
          !g.completedAt &&
          (!g.startDate || today >= g.startDate) &&
          (!g.endDate || today <= g.endDate),
      )
      .map((g) => String(g.text || "").trim())
      .filter(Boolean)
      .slice(0, 20);
  }

  function normTerm(t) {
    return String(t || "").trim().toLowerCase();
  }

  async function getEntry(term) {
    const all = await readEntries();
    return all[normTerm(term)] || null;
  }

  async function saveEntry(entry) {
    const all = await readEntries();
    const key = normTerm(entry.term);
    if (!key || !entry.definition) return null;
    const normalized = {
      term: String(entry.term).trim(),
      definition: String(entry.definition).trim(),
      example: entry.example ? String(entry.example).trim() || null : null,
      synonyms: Array.isArray(entry.synonyms)
        ? entry.synonyms.filter((x) => typeof x === "string").slice(0, 3)
        : [],
      source_url: String(entry.source_url || "").slice(0, 2000),
      source_title: String(entry.source_title || "").slice(0, 300),
      captured_at: entry.captured_at || new Date().toISOString(),
      source: entry.source === "ai" ? "ai" : "manual",
      manually_edited: Boolean(entry.manually_edited),
    };
    all[key] = normalized;
    await storageSet(STORAGE_KEY_ENTRIES, all);
    return normalized;
  }

  // AI quota tracked client-side. Backend has its own per-IP quota; this
  // is the user-facing "you've used 3/5 today" counter.
  async function getAiQuotaState() {
    const settings = await readSettings();
    if (settings.isPaid) {
      return { used: 0, limit: null, remaining: null, isPaid: true };
    }
    const limit =
      Number(settings.glossaryAiQuotaPerDay) > 0
        ? Math.floor(Number(settings.glossaryAiQuotaPerDay))
        : DEFAULT_AI_QUOTA;
    const used = Number(
      (await storageGet(`${AI_USAGE_PREFIX}${todayKey()}`, 0)) || 0,
    );
    return {
      used,
      limit,
      remaining: Math.max(0, limit - used),
      isPaid: false,
    };
  }

  async function bumpAiUsage() {
    const k = `${AI_USAGE_PREFIX}${todayKey()}`;
    const cur = Number((await storageGet(k, 0)) || 0);
    await storageSet(k, cur + 1);
  }

  // -------------------------------------------------------------------------
  // DOM host + CSS
  // -------------------------------------------------------------------------

  function ensureHost() {
    let host = document.getElementById(HOST_ID);
    if (host) return host;
    host = document.createElement("div");
    host.id = HOST_ID;
    host.style.position = "fixed";
    host.style.top = "0";
    host.style.left = "0";
    host.style.zIndex = "2147483646";
    host.style.pointerEvents = "none";
    document.documentElement.appendChild(host);
    // CSS is injected via manifest content_scripts.css — Chrome routes
    // it through the extension's isolated style world, which bypasses
    // the page CSP. The earlier <link rel="stylesheet"> trick failed
    // on strict-CSP sites (claude.ai, github.com) where style-src
    // 'self' blocks chrome-extension:// stylesheet loads.
    return host;
  }

  // -------------------------------------------------------------------------
  // Editable popup
  // -------------------------------------------------------------------------

  // Single instance — open the same popup again replaces the previous.
  // Tiny element builder. Pages that enforce Trusted Types reject
  // `el.innerHTML = template` writes (even from a content script's
  // isolated world), so every constructed node uses this helper or
  // direct createElement/textContent calls.
  function _el(tag, opts = {}, ...children) {
    const node = document.createElement(tag);
    if (opts.className) node.className = opts.className;
    if (opts.id) node.id = opts.id;
    if (opts.type) node.type = opts.type;
    if (opts.text != null) node.textContent = opts.text;
    if (opts.attrs) {
      for (const [k, v] of Object.entries(opts.attrs)) {
        node.setAttribute(k, v);
      }
    }
    if (opts.data) {
      for (const [k, v] of Object.entries(opts.data)) {
        node.dataset[k] = v;
      }
    }
    if (opts.hidden) node.hidden = true;
    for (const c of children) {
      if (c == null) continue;
      node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return node;
  }

  // Build the editable-popup DOM tree programmatically. Mirrors the
  // shape of the old innerHTML template exactly so the data-field
  // queries in openPopup keep working.
  function _buildPopupSkeleton(root, { sourceTitle, sourceUrl }) {
    const header = _el("div", { className: "hc-glossary-header" },
      _el("span", { className: "hc-glossary-title", text: "Glossary" }),
      _el("div", { className: "hc-glossary-header-actions" },
        _el("button", {
          type: "button",
          className: "hc-glossary-icon",
          text: "⤢",
          attrs: { title: "Expand" },
          data: { act: "expand" },
        }),
        _el("button", {
          type: "button",
          className: "hc-glossary-icon",
          text: "×",
          attrs: { title: "Close" },
          data: { act: "close" },
        }),
      ),
    );

    const termLabel = _el("label", { className: "hc-glossary-label", text: "Term" });
    const termInput = _el("input", {
      type: "text",
      className: "hc-glossary-input",
      attrs: { maxlength: "100" },
      data: { field: "term" },
    });
    termLabel.appendChild(termInput);

    // Context — sits between Term and Definition. The user sees it
    // before deciding whether to type manually or call AI; if they
    // go manual, they ignore it (we don't persist this field). If
    // they hit Generate, the value gets sent to /glossary/generate
    // as the disambiguation signal so terms like "FIR" can produce
    // the right definition for the user's domain (signal processing
    // vs. legal vs. medical).
    const ctxLabel = _el("label", { className: "hc-glossary-label" });
    ctxLabel.appendChild(document.createTextNode("Context "));
    ctxLabel.appendChild(
      _el("span", { className: "hc-glossary-optional", text: "(used by AI)" }),
    );
    const ctxTextarea = _el("textarea", {
      className: "hc-glossary-textarea hc-glossary-textarea-context",
      attrs: {
        placeholder:
          "Add a hint if the term has multiple meanings (e.g. 'signal processing', 'law', 'medical')",
        rows: "2",
        maxlength: "1000",
      },
      data: { field: "context" },
    });
    ctxLabel.appendChild(ctxTextarea);

    const defLabel = _el("label", { className: "hc-glossary-label", text: "Definition" });
    const defTextarea = _el("textarea", {
      className: "hc-glossary-textarea",
      attrs: {
        placeholder:
          "Type the definition, paste from the page, or click 'Generate with AI'",
        rows: "5",
        maxlength: "1500",
      },
      data: { field: "definition" },
    });
    defLabel.appendChild(defTextarea);

    const exLabel = _el("label", { className: "hc-glossary-label" });
    exLabel.appendChild(document.createTextNode("Example "));
    exLabel.appendChild(
      _el("span", { className: "hc-glossary-optional", text: "(optional)" }),
    );
    const exInput = _el("input", {
      type: "text",
      className: "hc-glossary-input",
      attrs: { maxlength: "400" },
      data: { field: "example" },
    });
    exLabel.appendChild(exInput);

    const sourceLine = _el("div", {
      className: "hc-glossary-source",
      data: { field: "source" },
      text: `From: ${sourceTitle || ""} (${hostnameOf(sourceUrl)})`,
    });
    const statusLine = _el("div", {
      className: "hc-glossary-status",
      data: { field: "status" },
    });

    const body = _el(
      "div",
      { className: "hc-glossary-body" },
      termLabel,
      ctxLabel,
      defLabel,
      exLabel,
      sourceLine,
      statusLine,
    );

    const aiBtn = _el("button", {
      type: "button",
      className: "hc-glossary-btn hc-glossary-btn-ai",
      data: { act: "ai" },
    });
    aiBtn.appendChild(
      _el("span", { className: "hc-glossary-spinner", hidden: true }),
    );
    aiBtn.appendChild(
      _el("span", { className: "hc-glossary-ai-label", text: "Generate with AI" }),
    );

    const footer = _el(
      "div",
      { className: "hc-glossary-footer" },
      aiBtn,
      _el("span", { className: "hc-glossary-quota", data: { field: "quota" } }),
      _el("div", { className: "hc-glossary-footer-spacer" }),
      _el("button", {
        type: "button",
        className: "hc-glossary-btn hc-glossary-btn-text",
        text: "Cancel",
        data: { act: "cancel" },
      }),
      _el("button", {
        type: "button",
        className: "hc-glossary-btn hc-glossary-btn-primary",
        text: "Save",
        data: { act: "save" },
      }),
    );

    root.appendChild(header);
    root.appendChild(body);
    root.appendChild(footer);
  }

  let popupState = null;

  function closePopup() {
    if (!popupState) return;
    const { root, onKeydown, onDocClick } = popupState;
    document.removeEventListener("keydown", onKeydown, true);
    document.removeEventListener("mousedown", onDocClick, true);
    root.remove();
    popupState = null;
  }

  function showToast(message) {
    const host = ensureHost();
    const toast = document.createElement("div");
    toast.className = "hc-glossary-toast";
    toast.textContent = message;
    host.appendChild(toast);
    setTimeout(() => toast.classList.add("hc-glossary-toast-show"), 10);
    setTimeout(() => {
      toast.classList.remove("hc-glossary-toast-show");
      setTimeout(() => toast.remove(), 250);
    }, 1800);
  }

  // Anchor near the current selection if we have one; otherwise center.
  function _anchorRect() {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const r = sel.getRangeAt(0).getBoundingClientRect();
      if (r && (r.width > 0 || r.height > 0)) return r;
    }
    return null;
  }

  function _positionPopup(panel) {
    const rect = _anchorRect();
    const margin = 8;
    const width = panel.offsetWidth || 320;
    const height = panel.offsetHeight || 280;
    let top, left;
    if (rect) {
      top = rect.bottom + margin;
      left = rect.left;
    } else {
      top = window.innerHeight / 2 - height / 2;
      left = window.innerWidth / 2 - width / 2;
    }
    if (top + height > window.innerHeight - 8) {
      top = Math.max(8, window.innerHeight - height - 8);
    }
    if (left + width > window.innerWidth - 8) {
      left = Math.max(8, window.innerWidth - width - 8);
    }
    panel.style.top = `${Math.max(8, top)}px`;
    panel.style.left = `${Math.max(8, left)}px`;
  }

  async function openPopup({ term, prefill, sourceUrl, sourceTitle }) {
    closePopup();
    const host = ensureHost();
    const root = document.createElement("div");
    root.id = POPUP_ID;
    root.className = "hc-glossary-popup";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-label", "Glossary entry");
    // Built programmatically rather than via `innerHTML = template`
    // because Trusted-Types-enforcing pages (claude.ai, github.com)
    // reject the innerHTML assignment even from the isolated world.
    // createElement + textContent + appendChild is universally safe.
    _buildPopupSkeleton(root, { sourceTitle, sourceUrl });
    root.style.pointerEvents = "auto";
    host.appendChild(root);

    const inputs = {
      term: root.querySelector('[data-field="term"]'),
      context: root.querySelector('[data-field="context"]'),
      definition: root.querySelector('[data-field="definition"]'),
      example: root.querySelector('[data-field="example"]'),
      status: root.querySelector('[data-field="status"]'),
      quota: root.querySelector('[data-field="quota"]'),
    };
    inputs.term.value = term || "";
    // Pre-fill the context with the surrounding-text snippet captured
    // from the page (or the page title as a fallback). Editable until
    // the user clicks Generate; never persisted with the saved entry.
    inputs.context.value = _collectContext(term || "");
    inputs.definition.value = (prefill && prefill.definition) || "";
    inputs.example.value = (prefill && prefill.example) || "";
    // Snapshot the prefill text so we can detect manual edits after an
    // AI generation (manually_edited flag).
    let lastAiSnapshot = null;

    // Quota — refresh on every open since usage advances elsewhere.
    const quota = await getAiQuotaState();
    const aiBtn = root.querySelector('[data-act="ai"]');
    const aiLabel = root.querySelector(".hc-glossary-ai-label");
    function paintQuota() {
      if (quota.isPaid) {
        inputs.quota.textContent = "Unlimited AI";
      } else {
        inputs.quota.textContent = `${quota.used}/${quota.limit} AI today`;
      }
      if (!quota.isPaid && quota.remaining <= 0) {
        aiBtn.disabled = true;
        aiBtn.title = `${quota.limit}/${quota.limit} AI definitions used today — upgrade for unlimited`;
        aiLabel.textContent = "Upgrade for more AI definitions";
      }
    }
    paintQuota();

    _positionPopup(root);

    // Esc + click-outside close. Click-outside ignores clicks on the
    // host itself so internal interactions don't dismiss the popup.
    function onKeydown(e) {
      if (e.key === "Escape") {
        closePopup();
      }
    }
    function onDocClick(e) {
      if (root.contains(e.target)) return;
      // Don't dismiss when the user is mid-selection in the source page.
      const sel = window.getSelection();
      if (sel && String(sel).trim()) return;
      closePopup();
    }
    document.addEventListener("keydown", onKeydown, true);
    document.addEventListener("mousedown", onDocClick, true);

    // Expand toggle — switches to fullscreen-ish wider layout.
    root.querySelector('[data-act="expand"]').addEventListener("click", () => {
      root.classList.toggle("hc-glossary-expanded");
      _positionPopup(root);
    });
    root.querySelector('[data-act="close"]').addEventListener("click", closePopup);
    root.querySelector('[data-act="cancel"]').addEventListener("click", closePopup);

    root.querySelector('[data-act="save"]').addEventListener("click", async () => {
      const t = inputs.term.value.trim();
      const def = inputs.definition.value.trim();
      if (!t) {
        inputs.status.textContent = "Term is required.";
        inputs.status.className = "hc-glossary-status bad";
        return;
      }
      if (!def) {
        inputs.status.textContent = "Definition is required.";
        inputs.status.className = "hc-glossary-status bad";
        return;
      }
      // If we have an AI snapshot, the entry counts as edited only when
      // the user mutated one of the AI-filled fields. Pure-manual entries
      // get source="manual" regardless.
      let source = "manual";
      let manuallyEdited = false;
      if (lastAiSnapshot) {
        source = "ai";
        manuallyEdited =
          lastAiSnapshot.definition !== def ||
          (lastAiSnapshot.example || "") !== inputs.example.value.trim();
      }
      try {
        await saveEntry({
          term: t,
          definition: def,
          example: inputs.example.value.trim() || null,
          source_url: sourceUrl || "",
          source_title: sourceTitle || "",
          source,
          manually_edited: manuallyEdited,
        });
        closePopup();
        showToast("Saved ✓");
        // Best-effort: ask the highlighter to refresh on this page so
        // the just-saved term is underlined without a reload.
        try {
          window.dispatchEvent(new CustomEvent("hc-glossary-refresh"));
        } catch {
          /* swallow */
        }
      } catch (err) {
        inputs.status.textContent = `Save failed: ${err.message}`;
        inputs.status.className = "hc-glossary-status bad";
      }
    });

    aiBtn.addEventListener("click", async () => {
      const t = inputs.term.value.trim();
      if (!t) return;
      // Re-check quota at click time — another tab may have used a slot.
      const liveQuota = await getAiQuotaState();
      if (!liveQuota.isPaid && liveQuota.remaining <= 0) {
        inputs.status.textContent = `${liveQuota.limit}/${liveQuota.limit} AI used today — upgrade for unlimited.`;
        inputs.status.className = "hc-glossary-status bad";
        aiBtn.disabled = true;
        return;
      }
      const spinner = aiBtn.querySelector(".hc-glossary-spinner");
      spinner.hidden = false;
      aiBtn.disabled = true;
      inputs.status.textContent = "";
      try {
        // The user can edit the auto-populated context before clicking
        // Generate; that edited value is the disambiguation signal we
        // send to the LLM. Trim trailing whitespace but otherwise pass
        // through verbatim — the prompt treats "" as "fall back to the
        // most common meaning".
        const context = inputs.context.value.trim();
        const goals = await readActiveGoalTexts();
        const resp = await _callGenerate({
          term: t,
          context,
          url: sourceUrl || "",
          page_title: sourceTitle || "",
          goals,
        });
        // Backend may have returned an empty definition (couldn't define
        // it) — surface that and don't burn a quota slot. We can't undo
        // backend-side bookkeeping but client-side accounting is what
        // gates the button so the user gets to try again.
        if (!resp || !resp.definition) {
          inputs.status.textContent =
            "Couldn't generate — please type one manually.";
          inputs.status.className = "hc-glossary-status bad";
        } else {
          inputs.definition.value = resp.definition;
          if (resp.example) inputs.example.value = resp.example;
          inputs.status.textContent = "AI definition filled — edit before saving.";
          inputs.status.className = "hc-glossary-status good";
          lastAiSnapshot = {
            definition: resp.definition,
            example: resp.example || "",
          };
          await bumpAiUsage();
          quota.used += 1;
          quota.remaining = Math.max(0, (quota.limit ?? 0) - quota.used);
          paintQuota();
        }
      } catch (err) {
        inputs.status.textContent = err && err.message ? err.message : "AI request failed.";
        inputs.status.className = "hc-glossary-status bad";
      } finally {
        spinner.hidden = true;
        aiBtn.disabled = !(quota.isPaid || quota.remaining > 0);
      }
    });

    popupState = { root, onKeydown, onDocClick };
    inputs.term.focus();
    inputs.term.select();
  }

  // Pulls up to ~600 chars of surrounding text near the user's selection
  // so the LLM has the disambiguating context. Falls back to the page
  // title when no selection is active (e.g. Lookup hit on an empty
  // page).
  function _collectContext(term) {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && String(sel).trim()) {
      const range = sel.getRangeAt(0);
      let node = range.commonAncestorContainer;
      while (node && node.nodeType !== 1) node = node.parentNode;
      if (node) {
        const text = (node.textContent || "").replace(/\s+/g, " ").trim();
        if (text) return text.slice(0, 1000);
      }
    }
    const title = document.title || "";
    return `${term}: ${title}`.slice(0, 1000);
  }

  async function _callGenerate(body) {
    // Forward through the service worker so the API client (and its
    // BYO-key header logic) stays in one place. Falls back to a direct
    // fetch if the worker doesn't respond.
    try {
      const resp = await new Promise((res, rej) => {
        chrome.runtime.sendMessage(
          { type: "hc_glossary_generate", body },
          (r) => {
            if (chrome.runtime.lastError) {
              rej(new Error(chrome.runtime.lastError.message));
              return;
            }
            if (r && r.ok) res(r.data);
            else rej(new Error((r && r.error) || "background failed"));
          },
        );
      });
      return resp;
    } catch (err) {
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Inline highlighting
  // -------------------------------------------------------------------------

  const SKIP_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "CODE",
    "PRE",
    "TEXTAREA",
    "INPUT",
    "BUTTON",
    "SELECT",
    "OPTION",
    "TITLE",
    "META",
    "LINK",
    "HEAD",
    "IFRAME",
    HIGHLIGHT_TAG,
  ]);

  function _shouldSkipNode(node) {
    if (!node) return true;
    let cur = node;
    while (cur && cur !== document.body) {
      if (cur.nodeType === 1) {
        if (SKIP_TAGS.has(cur.tagName)) return true;
        if (cur.isContentEditable) return true;
        if (cur.id === HOST_ID) return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  // ── Tooltip descriptor ──────────────────────────────────────────────
  // Inline mirror of `tooltipDescriptor` from lib/glossary.js. Same
  // sync-by-hand contract as _buildMatcher below — tests cover the
  // lib copy. Pure transform from a stored entry to a structured
  // description of what the hover tooltip should render. Splitting
  // shape decisions from DOM build keeps conditional rules
  // (badge visibility, source pill, label fallback) unit-testable
  // without a jsdom dependency.
  function _tooltipDescriptor(entry) {
    const e = entry && typeof entry === "object" ? entry : {};
    const term = String(e.term || "").trim();
    const definition = String(e.definition || "").trim();
    const isAi = e.source === "ai";
    const sourceUrl = String(e.source_url || "").trim();
    const sourceTitle = String(e.source_title || "").trim();
    return {
      term,
      badge: { visible: isAi, label: isAi ? "AI" : null },
      definition,
      source: sourceUrl
        ? {
            href: sourceUrl,
            label: sourceTitle || hostnameOf(sourceUrl) || "source",
          }
        : null,
      openLabel: "Open card →",
    };
  }

  // ── Matcher ─────────────────────────────────────────────────────────
  // Inline mirror of `buildMatcher` from lib/glossary.js. Content
  // scripts can't statically import ES modules in MV3, and this needs
  // to run synchronously on the bootstrap path. Keep IDENTICAL to the
  // lib copy — tests cover the lib version; drift between the two
  // shows up as inline highlights silently disagreeing with the
  // glossary review page.
  //
  // Returns `{ regex, lookup, variantCount }` or null when there's
  // nothing matchable. `regex` group 1 = lowercased stem; `m[0]` =
  // stem + optional suffix (what we display). `lookup` maps the
  // lowercased stem (term or synonym) to its canonical entry term
  // so the tooltip can resolve a synonym hit back to the saved entry.
  const _SUFFIX_GROUP = "(?:s|es|ed|ing|er|ers|'s)?";
  const _MAX_VARIANTS = 5000;

  function _buildMatcher(entries) {
    if (!entries || entries.length === 0) return null;
    const lookup = new Map();
    let stop = false;
    for (const e of entries) {
      if (stop) break;
      if (!e || typeof e.term !== "string") continue;
      const t = e.term.trim().toLowerCase();
      if (!t) continue;
      if (lookup.size >= _MAX_VARIANTS) { stop = true; break; }
      if (!lookup.has(t)) lookup.set(t, t);
    }
    for (const e of entries) {
      if (stop) break;
      if (!e || typeof e.term !== "string") continue;
      const canonical = e.term.trim().toLowerCase();
      if (!canonical) continue;
      const syns = Array.isArray(e.synonyms) ? e.synonyms : [];
      for (const s of syns) {
        if (typeof s !== "string") continue;
        const v = s.trim().toLowerCase();
        if (!v) continue;
        if (lookup.has(v)) continue;
        if (lookup.size >= _MAX_VARIANTS) { stop = true; break; }
        lookup.set(v, canonical);
      }
    }
    if (lookup.size === 0) return null;
    const variants = Array.from(lookup.keys()).sort(
      (a, b) => b.length - a.length,
    );
    const escaped = variants.map((v) =>
      v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
    const pattern = `\\b(${escaped.join("|")})${_SUFFIX_GROUP}\\b`;
    return {
      regex: new RegExp(pattern, "gi"),
      lookup,
      variantCount: lookup.size,
    };
  }

  function _wrapMatchesInTextNode(node, matcher) {
    const text = node.nodeValue;
    if (!text || text.length < 2) return false;
    const { regex, lookup } = matcher;
    regex.lastIndex = 0;
    if (!regex.test(text)) return false;
    regex.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let m;
    while ((m = regex.exec(text)) !== null) {
      if (m.index > last) {
        frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      }
      // m[1] is the stem (without the optional suffix); m[0] is the
      // full match including the suffix and is what we render so the
      // visible highlight matches the actual word on the page.
      const stem = m[1].toLowerCase();
      const canonical = lookup.get(stem) || stem;
      const el = document.createElement(HIGHLIGHT_TAG);
      el.dataset.term = canonical;
      el.textContent = m[0];
      frag.appendChild(el);
      last = m.index + m[0].length;
      // Guard against zero-width matches in pathological regexes.
      if (regex.lastIndex === m.index) regex.lastIndex += 1;
    }
    if (last < text.length) {
      frag.appendChild(document.createTextNode(text.slice(last)));
    }
    node.parentNode.replaceChild(frag, node);
    return true;
  }

  let activeMatcher = null;
  let highlightObserver = null;

  function _highlightRoot(root, matcher) {
    if (!matcher || !root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (_shouldSkipNode(n.parentNode)) return NodeFilter.FILTER_REJECT;
        if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const targets = [];
    let n;
    while ((n = walker.nextNode())) targets.push(n);
    for (const node of targets) {
      try {
        _wrapMatchesInTextNode(node, matcher);
      } catch {
        /* a host page mutating during our walk is fine; skip */
      }
    }
  }

  async function _rebuildHighlights() {
    const all = await readEntries();
    activeMatcher = _buildMatcher(Object.values(all));
    // Strip prior highlights so a deleted term unhighlights.
    for (const old of document.querySelectorAll(HIGHLIGHT_TAG.toLowerCase())) {
      const txt = document.createTextNode(old.textContent || "");
      if (old.parentNode) old.parentNode.replaceChild(txt, old);
    }
    if (!activeMatcher) return;
    if (!document.body) return;
    _highlightRoot(document.body, activeMatcher);
  }

  function _wireMutationObserver() {
    if (highlightObserver) return;
    highlightObserver = new MutationObserver((muts) => {
      if (!activeMatcher) return;
      for (const m of muts) {
        for (const node of m.addedNodes) {
          if (!node) continue;
          if (node.nodeType === 1) {
            if (_shouldSkipNode(node)) continue;
            _highlightRoot(node, activeMatcher);
          } else if (node.nodeType === 3) {
            if (_shouldSkipNode(node.parentNode)) continue;
            try {
              _wrapMatchesInTextNode(node, activeMatcher);
            } catch {
              /* swallow */
            }
          }
        }
      }
    });
    if (document.body) {
      highlightObserver.observe(document.body, { childList: true, subtree: true });
    }
  }

  // -------------------------------------------------------------------------
  // Hover tooltip
  // -------------------------------------------------------------------------

  let hoverOpenTimer = null;
  let hoverCloseTimer = null;
  let activeTooltip = null;

  function _hideTooltip() {
    if (activeTooltip) {
      activeTooltip.remove();
      activeTooltip = null;
    }
  }

  async function _showTooltipFor(termEl) {
    const term = termEl.dataset.term;
    if (!term) return;
    const entry = await getEntry(term);
    if (!entry) return;
    const host = ensureHost();
    _hideTooltip();
    // Build from a pure descriptor. The shape decisions (badge
    // visibility, source label fallback) live in tooltipDescriptor in
    // lib/glossary.js so they're unit-testable; this function only
    // renders the descriptor into DOM. Programmatic createElement +
    // textContent stays — Trusted-Types pages still reject innerHTML.
    const desc = _tooltipDescriptor(entry);

    const tip = document.createElement("div");
    tip.id = TOOLTIP_ID;
    tip.className = "hc-glossary-tooltip";
    tip.setAttribute("role", "tooltip");
    tip.setAttribute("aria-live", "polite");

    // Row 1 — term + optional AI badge.
    const termRow = document.createElement("div");
    termRow.className = "hc-glossary-tooltip-term-row";
    const termSpan = document.createElement("span");
    termSpan.className = "hc-glossary-tooltip-term";
    termSpan.textContent = desc.term;
    termRow.appendChild(termSpan);
    if (desc.badge.visible) {
      const badge = document.createElement("span");
      badge.className = "hc-glossary-tooltip-badge";
      badge.textContent = desc.badge.label;
      badge.setAttribute("aria-label", "AI-generated entry");
      termRow.appendChild(badge);
    }
    tip.appendChild(termRow);

    // Row 2 — definition.
    const defEl = document.createElement("p");
    defEl.className = "hc-glossary-tooltip-def";
    defEl.textContent = desc.definition;
    tip.appendChild(defEl);

    // Row 3 — source pill (only when we have a URL).
    if (desc.source) {
      const pill = document.createElement("a");
      pill.className = "hc-glossary-tooltip-source-pill";
      pill.href = desc.source.href;
      pill.target = "_blank";
      pill.rel = "noreferrer";
      pill.setAttribute("aria-label", "Open source in new tab");
      const label = document.createElement("span");
      label.className = "hc-glossary-tooltip-source-label";
      label.textContent = desc.source.label;
      const arrow = document.createElement("span");
      arrow.className = "hc-glossary-tooltip-source-arrow";
      arrow.setAttribute("aria-hidden", "true");
      arrow.textContent = "↗";
      pill.appendChild(label);
      pill.appendChild(arrow);
      tip.appendChild(pill);
    }

    // Row 4 — action button.
    const actions = document.createElement("div");
    actions.className = "hc-glossary-tooltip-actions";
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "hc-glossary-tooltip-action-button";
    openBtn.dataset.act = "open";
    openBtn.textContent = desc.openLabel;
    openBtn.setAttribute("aria-label", "Open editable card for this term");
    actions.appendChild(openBtn);
    tip.appendChild(actions);

    // Entry animation: append in the pre-state class, then strip it on
    // the next animation frame so the CSS transition runs once. Avoids
    // visible flicker by giving the browser one paint with the
    // pre-state before the transition target lands.
    tip.classList.add("hc-glossary-tooltip--enter");
    tip.style.pointerEvents = "auto";
    host.appendChild(tip);
    requestAnimationFrame(() => {
      // Double-rAF ensures Chromium has committed the pre-state before
      // we remove the class — single-rAF can race in some Chrome builds.
      requestAnimationFrame(() => {
        tip.classList.remove("hc-glossary-tooltip--enter");
      });
    });

    const rect = termEl.getBoundingClientRect();
    const margin = 6;
    let top = rect.bottom + margin;
    let left = rect.left;
    const width = tip.offsetWidth;
    if (left + width > window.innerWidth - 8) {
      left = Math.max(8, window.innerWidth - width - 8);
    }
    if (top + tip.offsetHeight > window.innerHeight - 8) {
      top = Math.max(8, rect.top - tip.offsetHeight - margin);
    }
    tip.style.top = `${top}px`;
    tip.style.left = `${left}px`;

    // Keep open while the pointer is over the tooltip itself.
    tip.addEventListener("mouseenter", () => {
      if (hoverCloseTimer) {
        clearTimeout(hoverCloseTimer);
        hoverCloseTimer = null;
      }
    });
    tip.addEventListener("mouseleave", () => {
      hoverCloseTimer = setTimeout(_hideTooltip, HOVER_CLOSE_MS);
    });
    tip.querySelector('[data-act="open"]').addEventListener("click", () => {
      _hideTooltip();
      openPopup({
        term: entry.term,
        prefill: { definition: entry.definition, example: entry.example },
        sourceUrl: entry.source_url || location.href,
        sourceTitle: entry.source_title || document.title,
      });
    });

    activeTooltip = tip;
  }

  // Walk up to 3 ancestors looking for an enclosing <hc-term>. Some
  // SPAs (Claude.ai, parts of GitHub) wrap term text in extra spans
  // for syntax highlighting / selection handling, so the raw
  // mouseover target is a nested element rather than the <hc-term>
  // itself. Without the walk, the strict tagName check would never
  // match those pages and the tooltip would never fire there.
  function _findHighlightAncestor(node) {
    let cur = node;
    let depth = 0;
    while (cur && depth < 4) {
      if (cur.tagName === HIGHLIGHT_TAG) return cur;
      cur = cur.parentElement;
      depth += 1;
    }
    return null;
  }

  // Synthesise mouseenter/mouseleave semantics on top of bubbling
  // mouseover/mouseout. The ancestor walk above makes these handlers
  // fire on every internal child crossing inside <hc-term> too — on
  // a plain page that's harmless (text-node-only terms produce no
  // internal events), but on a page where the term contains a
  // <strong> or a syntax-highlighter span, every micro-movement
  // would otherwise constantly cancel and reset the 300 ms open
  // timer. relatedTarget is the element the mouse is coming FROM
  // (mouseover) / going TO (mouseout); if it's still inside the
  // same hc-term, this is an internal cross — ignore it.

  function _onPageMouseover(e) {
    const t = _findHighlightAncestor(e.target);
    if (!t) return;
    // Internal cross between two children of the same hc-term.
    if (e.relatedTarget && t.contains(e.relatedTarget)) return;
    if (hoverCloseTimer) {
      clearTimeout(hoverCloseTimer);
      hoverCloseTimer = null;
    }
    if (hoverOpenTimer) clearTimeout(hoverOpenTimer);
    hoverOpenTimer = setTimeout(() => _showTooltipFor(t), HOVER_OPEN_MS);
  }

  function _onPageMouseout(e) {
    const t = _findHighlightAncestor(e.target);
    if (!t) return;
    // Internal cross — not really leaving the term.
    if (e.relatedTarget && t.contains(e.relatedTarget)) return;
    // Moving from <hc-term> INTO the open tooltip. Don't start the
    // close timer — the user is reaching for the "Open card" button.
    // The tooltip's own mouseleave will hide it once they leave.
    if (
      e.relatedTarget &&
      activeTooltip &&
      activeTooltip.contains(e.relatedTarget)
    ) {
      return;
    }
    if (hoverOpenTimer) {
      clearTimeout(hoverOpenTimer);
      hoverOpenTimer = null;
    }
    hoverCloseTimer = setTimeout(_hideTooltip, HOVER_CLOSE_MS);
  }

  // -------------------------------------------------------------------------
  // Messages from the service worker
  // -------------------------------------------------------------------------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "hc_glossary") return undefined;
    (async () => {
      try {
        if (msg.cmd === "ADD") {
          const existing = await getEntry(msg.term);
          await openPopup({
            term: msg.term,
            prefill: existing
              ? { definition: existing.definition, example: existing.example }
              : null,
            sourceUrl: msg.url || location.href,
            sourceTitle: msg.page_title || document.title,
          });
          sendResponse({ ok: true });
        } else if (msg.cmd === "LOOKUP") {
          const existing = await getEntry(msg.term);
          if (existing) {
            await openPopup({
              term: existing.term,
              prefill: { definition: existing.definition, example: existing.example },
              sourceUrl: existing.source_url || msg.url || location.href,
              sourceTitle: existing.source_title || msg.page_title || document.title,
            });
            sendResponse({ ok: true, found: true });
          } else {
            showToast(`Not in your glossary yet`);
            // Surface an "Add it" path by opening the empty popup after
            // a beat so the user sees the toast first.
            setTimeout(
              () =>
                openPopup({
                  term: msg.term,
                  prefill: null,
                  sourceUrl: msg.url || location.href,
                  sourceTitle: msg.page_title || document.title,
                }),
              1200,
            );
            sendResponse({ ok: true, found: false });
          }
        } else {
          sendResponse({ ok: false, error: "unknown cmd" });
        }
      } catch (err) {
        sendResponse({ ok: false, error: String(err && err.message) });
      }
    })();
    return true; // async response
  });

  // -------------------------------------------------------------------------
  // Bootstrap
  // -------------------------------------------------------------------------

  // Mouse listeners are attached once at the document level — cheaper
  // than one-per-<hc-term> and survives DOM mutations.
  document.addEventListener("mouseover", _onPageMouseover, true);
  document.addEventListener("mouseout", _onPageMouseout, true);

  // Refresh when the popup saves an entry (custom event we dispatch).
  window.addEventListener("hc-glossary-refresh", () => {
    _rebuildHighlights().catch(() => {});
  });

  // chrome.storage onChanged keeps multiple tabs in sync — saving in
  // tab A updates the underline in tab B without a reload.
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (!changes || !changes[STORAGE_KEY_ENTRIES]) return;
      _rebuildHighlights().catch(() => {});
    });
  } catch {
    /* swallow */
  }

  // Initial walk after document_idle. Wrapped in setTimeout(0) so we
  // don't compete with the host page's onload work.
  setTimeout(() => {
    _wireMutationObserver();
    _rebuildHighlights().catch(() => {});
  }, 0);

  // -------------------------------------------------------------------------
  // Utilities
  // -------------------------------------------------------------------------

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }
  function escapeAttr(s) {
    return escapeHtml(s);
  }
  function hostnameOf(url) {
    try {
      return new URL(url).hostname || "";
    } catch {
      return "";
    }
  }
})();
