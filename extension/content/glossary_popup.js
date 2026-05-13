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

  // Diagnostic logging for the Claude.ai tooltip regression. Flip to
  // `false` once the SPA-specific cases are confirmed working in the
  // wild — kept on by default for now so we can see exactly which
  // step bails out on a strict-CSP SPA. TODO remove before the next
  // public release.
  const HC_DEBUG = true;
  function _dbg(...args) {
    if (HC_DEBUG && typeof console !== "undefined") {
      try {
        console.log("[hc-glossary]", ...args);
      } catch {
        /* swallow — some sandboxes proxy console oddly */
      }
    }
  }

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
      definition: root.querySelector('[data-field="definition"]'),
      example: root.querySelector('[data-field="example"]'),
      status: root.querySelector('[data-field="status"]'),
      quota: root.querySelector('[data-field="quota"]'),
    };
    inputs.term.value = term || "";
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
        const context = _collectContext(t);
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

  function _buildTermRegex(terms) {
    if (!terms || terms.size === 0) return null;
    // Escape regex special chars in each term, sort by length desc so
    // "FIR filter" wins over "FIR" when both are saved.
    const sorted = Array.from(terms)
      .filter((t) => t && t.length > 0)
      .sort((a, b) => b.length - a.length);
    if (sorted.length === 0) return null;
    const escaped = sorted.map((t) =>
      t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
    // Word boundaries on both sides — avoids matching "FIR" inside
    // "FIRMWARE". `i` flag for case-insensitive matching.
    return new RegExp(`\\b(${escaped.join("|")})\\b`, "gi");
  }

  function _wrapMatchesInTextNode(node, regex) {
    const text = node.nodeValue;
    if (!text || text.length < 2) return false;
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
      const el = document.createElement(HIGHLIGHT_TAG);
      el.dataset.term = m[1].toLowerCase();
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

  let activeRegex = null;
  let highlightObserver = null;

  function _highlightRoot(root, regex) {
    if (!regex || !root) return;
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
        _wrapMatchesInTextNode(node, regex);
      } catch {
        /* a host page mutating during our walk is fine; skip */
      }
    }
  }

  async function _rebuildHighlights() {
    const set = await (async () => {
      const all = await readEntries();
      return new Set(Object.keys(all));
    })();
    activeRegex = _buildTermRegex(set);
    // Strip prior highlights so a deleted term unhighlights.
    for (const old of document.querySelectorAll(HIGHLIGHT_TAG.toLowerCase())) {
      const txt = document.createTextNode(old.textContent || "");
      if (old.parentNode) old.parentNode.replaceChild(txt, old);
    }
    if (!activeRegex) return;
    if (!document.body) return;
    _highlightRoot(document.body, activeRegex);
  }

  function _wireMutationObserver() {
    if (highlightObserver) return;
    highlightObserver = new MutationObserver((muts) => {
      if (!activeRegex) return;
      for (const m of muts) {
        for (const node of m.addedNodes) {
          if (!node) continue;
          if (node.nodeType === 1) {
            if (_shouldSkipNode(node)) continue;
            _highlightRoot(node, activeRegex);
          } else if (node.nodeType === 3) {
            if (_shouldSkipNode(node.parentNode)) continue;
            try {
              _wrapMatchesInTextNode(node, activeRegex);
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

  function _hideTooltip(reason) {
    if (activeTooltip) {
      _dbg("hideTooltip", "reason=" + (reason || "unspecified"));
      activeTooltip.remove();
      activeTooltip = null;
    }
  }

  async function _showTooltipFor(termEl) {
    const term = termEl.dataset.term;
    _dbg("showTooltipFor", "term=" + term);
    if (!term) return;
    const entry = await getEntry(term);
    _dbg(
      "showTooltipFor:lookup",
      "found=" + Boolean(entry),
      entry ? "def=" + String(entry.definition || "").slice(0, 40) : "",
    );
    if (!entry) return;
    // ensureHost still runs so the popup overlay path (which DOES
    // need a host) has a node to live in. The tooltip itself attaches
    // to documentElement to escape any transformed ancestors — see
    // the appendChild below.
    ensureHost();
    _hideTooltip("re-open");
    const tip = document.createElement("div");
    tip.id = TOOLTIP_ID;
    tip.className = "hc-glossary-tooltip";
    // Programmatic DOM construction — pages that enforce Trusted Types
    // (claude.ai, github.com, etc.) reject `innerHTML = template`
    // writes even from a content script's isolated world. createElement
    // + textContent is universally safe and produces the exact same
    // rendered output.
    const termEl_ = document.createElement("div");
    termEl_.className = "hc-glossary-tooltip-term";
    termEl_.textContent = entry.term;
    tip.appendChild(termEl_);

    const defEl = document.createElement("div");
    defEl.className = "hc-glossary-tooltip-def";
    defEl.textContent = entry.definition || "";
    tip.appendChild(defEl);

    if (entry.source_url) {
      const srcEl = document.createElement("div");
      srcEl.className = "hc-glossary-tooltip-source";
      srcEl.appendChild(document.createTextNode("From "));
      const anchor = document.createElement("a");
      anchor.className = "hc-glossary-tooltip-link";
      anchor.href = entry.source_url;
      anchor.target = "_blank";
      anchor.rel = "noreferrer";
      anchor.textContent =
        entry.source_title || hostnameOf(entry.source_url) || "source";
      srcEl.appendChild(anchor);
      tip.appendChild(srcEl);
    }

    const actions = document.createElement("div");
    actions.className = "hc-glossary-tooltip-actions";
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "hc-glossary-btn hc-glossary-btn-text";
    openBtn.dataset.act = "open";
    openBtn.textContent = "Open card";
    actions.appendChild(openBtn);
    tip.appendChild(actions);

    tip.style.pointerEvents = "auto";
    // Attach to documentElement, not the host overlay div. A
    // `position: fixed` element becomes positioned relative to the
    // nearest *transformed* ancestor (containing-block rules), not
    // the viewport. The host div sits at `document.documentElement`
    // already, BUT some SPAs (Claude.ai is one) include CSS
    // transforms on intermediate wrappers that affect the host's
    // own positioning, and any tooltip that lives inside the host
    // inherits the same containing-block. Going straight to
    // documentElement bypasses every such ancestor.
    document.documentElement.appendChild(tip);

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
    _dbg("showTooltipFor:positioned", tip.getBoundingClientRect());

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

  // Walk up at most 3 levels to find an enclosing <hc-term>. Some
  // SPAs (Claude.ai, parts of GitHub) wrap text in extra spans for
  // syntax highlighting or selection handling, so the raw e.target
  // can be a nested span inside our highlight wrapper rather than
  // the wrapper itself. Returns null if no match in the ancestor
  // chain.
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

  // Synthesise mouseenter / mouseleave semantics on top of the
  // bubbling mouseover / mouseout pair. The ancestor walk above made
  // these handlers fire on every child inside <hc-term> — on pages
  // like Claude.ai whose text is wrapped in nested spans for syntax
  // highlighting, micro-movements between sibling spans would
  // otherwise constantly cancel and reset the 300 ms open timer so
  // it never fires. relatedTarget is the element the mouse is coming
  // FROM (mouseover) / going TO (mouseout); if it's inside the same
  // hc-term, this is an internal cross, not a real enter/leave.

  function _onPageMouseover(e) {
    const raw = e.target;
    const t = _findHighlightAncestor(raw);
    if (!t) return;
    // Internal cross between two children of the same hc-term — ignore.
    if (e.relatedTarget && t.contains(e.relatedTarget)) {
      _dbg("mouseover:internal-skip", "term=" + t.dataset.term);
      return;
    }
    _dbg(
      "mouseover",
      "rawTag=" + (raw && raw.tagName),
      "matched=true",
      "term=" + t.dataset.term,
    );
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
    // Internal cross to another child of the same hc-term — not really
    // leaving, ignore.
    if (e.relatedTarget && t.contains(e.relatedTarget)) return;
    // Moving from the term INTO the open tooltip — keep it open so the
    // "Open card" button is reachable.
    if (
      e.relatedTarget &&
      activeTooltip &&
      activeTooltip.contains(e.relatedTarget)
    ) {
      return;
    }
    _dbg("mouseout", "term=" + t.dataset.term);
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
