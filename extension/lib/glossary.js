// Storage layer for the in-page Glossary feature.
//
// One entry per lowercased term. Writes overwrite by term-key — there's
// no version history; the user edits in place. Reads are case-
// insensitive. Optional LRU eviction caps the list at MAX_ENTRIES; the
// oldest entry by `captured_at` is dropped first.
//
// Daily AI-generation quota lives in this module too because it's
// tightly coupled to the same UI surface (the popup). One key per
// local-time day so rollover is implicit (no cron).
//
// Constructor takes a chrome.storage.local-like object so tests can
// pass an in-memory fake. Production code calls `new GlossaryStore()`
// and gets the real chrome.* API.

export const KEYS = {
  ENTRIES: "glossary_entries",
  AI_USAGE_PREFIX: "ai_glossary_usage_",
  SETTINGS: "settings",
};

// LRU cap. Picked to keep chrome.storage.local well under the 5 MB
// per-extension limit even if every entry is 1 KB.
export const MAX_ENTRIES = 5000;

// Free-tier per-day AI-generation cap. Override via
// settings.glossaryAiQuotaPerDay if the user upgrades or a future
// power-user wants more.
export const DEFAULT_AI_QUOTA_PER_DAY = 5;

// Common English-suffix group the highlighter regex appends to every
// stem alternative — covers plural, past tense, gerund, agentive, and
// possessive forms. Non-capturing so a match still exposes the stem
// as group 1; `\b` then closes the word boundary.
//
// Catches: LUT → LUTs; filter → filters / filtered / filtering /
// filterer / filterers / filter's. Will also match overshoots like
// fit → fitter (acceptable — tooltip shows the "fit" definition,
// which reads fine in context).
export const SUFFIX_GROUP = "(?:s|es|ed|ing|er|ers|'s)?";

// Hard ceiling on how many distinct variants the highlighter regex
// will hold. A user with thousands of entries each with several
// synonyms could otherwise build a regex large enough to slow
// compilation; 5000 keeps the alternation linear and the source
// under ~80 KB.
export const MAX_MATCHER_VARIANTS = 5000;

// Local-time YYYY-MM-DD. Mirror of lib/focus-tracker.todayKey — copied
// rather than imported so this module has no inter-feature deps.
function _todayKey(timestamp) {
  const d = new Date(timestamp == null ? Date.now() : timestamp);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function aiUsageKey(dateKey) {
  return `${KEYS.AI_USAGE_PREFIX}${dateKey}`;
}

// Normalise a term for use as a storage key. Case-insensitive lookups
// hinge on this; UI display uses the user's original casing from
// entry.term.
function _normTerm(term) {
  return String(term || "").trim().toLowerCase();
}

export class GlossaryStore {
  constructor(impl) {
    const resolved =
      impl ||
      (typeof chrome !== "undefined" &&
        chrome.storage &&
        chrome.storage.local);
    if (!resolved) {
      throw new Error("chrome.storage.local is not available");
    }
    this.impl = resolved;
  }

  async _get(key, def = null) {
    const obj = await this.impl.get(key);
    return key in obj && obj[key] !== undefined ? obj[key] : def;
  }

  async _set(key, value) {
    await this.impl.set({ [key]: value });
  }

  // ------------------------------------------------------------------ //
  // Entries
  // ------------------------------------------------------------------ //

  async _readAll() {
    const raw = await this._get(KEYS.ENTRIES, {});
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }

  async listEntries() {
    const all = await this._readAll();
    // Newest first — that's the order the review page renders in.
    return Object.values(all).sort((a, b) =>
      (b.captured_at || "").localeCompare(a.captured_at || ""),
    );
  }

  async getEntry(term) {
    const key = _normTerm(term);
    if (!key) return null;
    const all = await this._readAll();
    return all[key] || null;
  }

  // Add or overwrite by lowercase term key. Strict-ish on the shape:
  // term and definition are required; everything else is optional and
  // normalised below. Returns the persisted entry.
  async saveEntry(entry) {
    if (!entry || typeof entry !== "object") {
      throw new Error("saveEntry: entry must be an object");
    }
    const term = String(entry.term || "").trim();
    if (!term) throw new Error("saveEntry: term is required");
    const definition = String(entry.definition || "").trim();
    if (!definition) throw new Error("saveEntry: definition is required");

    const source = entry.source === "ai" ? "ai" : "manual";
    const synonyms = Array.isArray(entry.synonyms)
      ? entry.synonyms
          .filter((s) => typeof s === "string" && s.trim().length > 0)
          .slice(0, 3)
          .map((s) => s.trim())
      : [];

    const normalized = {
      term,
      definition,
      example: entry.example ? String(entry.example).trim() || null : null,
      synonyms,
      source_url: String(entry.source_url || "").slice(0, 2000),
      source_title: String(entry.source_title || "").slice(0, 300),
      captured_at: entry.captured_at || new Date().toISOString(),
      source,
      manually_edited: Boolean(entry.manually_edited),
    };

    const all = await this._readAll();
    all[_normTerm(term)] = normalized;

    const pruned = _maybeEvictLRU(all, MAX_ENTRIES);
    await this._set(KEYS.ENTRIES, pruned);
    return normalized;
  }

  async deleteEntry(term) {
    const key = _normTerm(term);
    if (!key) return;
    const all = await this._readAll();
    if (key in all) {
      delete all[key];
      await this._set(KEYS.ENTRIES, all);
    }
  }

  // Partial update — preserves the source/captured_at unless caller
  // explicitly overrides. Returns the updated entry or null if the term
  // isn't on file (no-op).
  async updateEntry(term, fields) {
    const key = _normTerm(term);
    if (!key) return null;
    const all = await this._readAll();
    const existing = all[key];
    if (!existing) return null;
    const merged = { ...existing, ...(fields || {}) };
    // Re-validate the two required fields after the merge.
    if (!String(merged.term || "").trim()) merged.term = existing.term;
    if (!String(merged.definition || "").trim()) {
      merged.definition = existing.definition;
    }
    all[key] = merged;
    await this._set(KEYS.ENTRIES, all);
    return merged;
  }

  // Set of lowercased terms — what the content-script highlighter walks
  // text nodes against. Cheap enough to call on every page load (one
  // chrome.storage.local read).
  async getAllTermsForMatching() {
    const all = await this._readAll();
    return new Set(Object.keys(all));
  }

  // ------------------------------------------------------------------ //
  // AI quota — per local-time day.
  // ------------------------------------------------------------------ //

  async _getQuotaLimit() {
    const s = (await this._get(KEYS.SETTINGS, {})) || {};
    if (s.isPaid) return Infinity;
    const override = Number(s.glossaryAiQuotaPerDay);
    if (Number.isFinite(override) && override > 0) return Math.floor(override);
    return DEFAULT_AI_QUOTA_PER_DAY;
  }

  async getAiQuotaState(deps = {}) {
    const date = _todayKey((deps.now || Date.now)());
    const used = Number((await this._get(aiUsageKey(date), 0)) || 0);
    const limit = await this._getQuotaLimit();
    const isPaid = limit === Infinity;
    return {
      used,
      limit: isPaid ? null : limit,
      remaining: isPaid ? null : Math.max(0, limit - used),
      isPaid,
      date,
    };
  }

  async canGenerateWithAi(deps = {}) {
    const q = await this.getAiQuotaState(deps);
    if (q.isPaid) return true;
    return q.remaining > 0;
  }

  async incrementAiUsage(deps = {}) {
    const date = _todayKey((deps.now || Date.now)());
    const k = aiUsageKey(date);
    const cur = Number((await this._get(k, 0)) || 0);
    const next = cur + 1;
    await this._set(k, next);
    return next;
  }
}

// LRU eviction: drop the oldest entries (smallest captured_at) until
// we're at or below the cap. The cap is high (5k) so this almost never
// fires for real users — defensive ceiling, not a hot path.
function _maybeEvictLRU(all, cap) {
  const keys = Object.keys(all);
  if (keys.length <= cap) return all;
  const sorted = keys
    .map((k) => [k, all[k].captured_at || ""])
    .sort((a, b) => a[1].localeCompare(b[1]));
  const toEvict = keys.length - cap;
  for (let i = 0; i < toEvict; i++) {
    delete all[sorted[i][0]];
  }
  return all;
}


// ---------------------------------------------------------------------- //
// Inline-highlighter matcher                                             //
//                                                                        //
// Builds the regex + canonical-lookup map the content script uses to    //
// wrap glossary terms (and their synonyms / morphological variants) on  //
// arbitrary host pages. Pure — no DOM or chrome.* deps, fully testable. //
//                                                                        //
// The CONTENT SCRIPT (extension/content/glossary_popup.js) carries an   //
// inline copy of this function because MV3 content scripts can't        //
// statically import ES modules. Tests cover this lib copy; if you edit  //
// either, edit BOTH so they stay in sync.                                //
// ---------------------------------------------------------------------- //

// Returns { regex, lookup, variantCount } or null when there's nothing
// matchable. `regex` is a `gi`-flagged JS regex with capture group 1
// equal to the lowercased stem (without the suffix); the full match
// `m[0]` includes the optional suffix and is what the highlighter
// uses as the visible text. `lookup` is a Map from lowercased variant
// to lowercased canonical entry.term — caller looks up `m[1].toLowerCase()`
// in this map to find the saved entry.
//
// Canonicals win over synonyms: if entry A's term collides with
// entry B's synonym on the same string, the lookup resolves to A.
// Iteration order: pass-1 adds canonicals, pass-2 adds synonyms only
// when the variant isn't already claimed.
//
// Variant count is capped at MAX_MATCHER_VARIANTS — over the cap, the
// remainder is silently dropped.
export function buildMatcher(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;

  const lookup = new Map();
  let stop = false;

  // Pass 1 — canonical terms map to themselves.
  for (const e of entries) {
    if (stop) break;
    if (!e || typeof e.term !== "string") continue;
    const t = e.term.trim().toLowerCase();
    if (!t) continue;
    if (lookup.size >= MAX_MATCHER_VARIANTS) {
      stop = true;
      break;
    }
    // Don't overwrite an existing canonical (first one wins on
    // duplicate term keys, which shouldn't happen at the storage
    // layer but is defensive).
    if (!lookup.has(t)) lookup.set(t, t);
  }

  // Pass 2 — synonyms map to their owning entry's canonical term,
  // but only when the variant isn't already a canonical.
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
      if (lookup.has(v)) continue; // canonical (or earlier synonym) wins
      if (lookup.size >= MAX_MATCHER_VARIANTS) {
        stop = true;
        break;
      }
      lookup.set(v, canonical);
    }
  }

  if (lookup.size === 0) return null;

  // Sort longest-first so "FIR filter" wins over "FIR" when both are
  // present — JS regex alternation tries left-to-right and we want
  // the most specific (longest) match.
  const variants = Array.from(lookup.keys()).sort(
    (a, b) => b.length - a.length,
  );
  const escaped = variants.map((v) =>
    v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  // \b on both sides keeps "FIR" from matching inside "FIRMWARE".
  const pattern = `\\b(${escaped.join("|")})${SUFFIX_GROUP}\\b`;
  return {
    regex: new RegExp(pattern, "gi"),
    lookup,
    variantCount: lookup.size,
  };
}

// ---------------------------------------------------------------------- //
// Hover-tooltip descriptor                                               //
//                                                                        //
// Pure transform from a stored entry to a structured description of    //
// what the inline-hover tooltip should render. The content script       //
// (extension/content/glossary_popup.js) consumes this descriptor to     //
// build the actual DOM. Splitting the decision logic from the DOM       //
// build lets us unit-test the conditional rendering rules (AI badge    //
// visibility, source pill presence, link label fallback) without a      //
// jsdom dependency.                                                     //
//                                                                        //
// Mirror in glossary_popup.js — content scripts can't statically import //
// ES modules. Tests cover this lib copy; keep both in sync.             //
// ---------------------------------------------------------------------- //

// Returns an object the tooltip builder reads from. `entry` is the
// shape persisted by GlossaryStore.saveEntry; missing/empty fields
// fall through to safe defaults.
//
// Shape:
//   {
//     term: string,                       // visible heading (preserves casing)
//     badge: { visible: bool, label },    // the AI/Manual chip
//     definition: string,                 // body copy
//     source: { href, label } | null,     // null when no source_url
//     openLabel: string,                  // text on the action button
//   }
export function tooltipDescriptor(entry) {
  const e = entry && typeof entry === "object" ? entry : {};
  const term = String(e.term || "").trim();
  const definition = String(e.definition || "").trim();
  const isAi = e.source === "ai";
  const sourceUrl = String(e.source_url || "").trim();
  const sourceTitle = String(e.source_title || "").trim();
  return {
    term,
    badge: {
      visible: isAi,
      // Only the AI badge is shown — manual entries get no chip per
      // the spec. Keeping the label here lets the renderer change
      // copy without touching this module.
      label: isAi ? "AI" : null,
    },
    definition,
    source: sourceUrl
      ? { href: sourceUrl, label: sourceTitle || _hostnameOf(sourceUrl) || "source" }
      : null,
    openLabel: "Open card →",
  };
}

function _hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
