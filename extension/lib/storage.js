// Wrapper around chrome.storage.local. Constructor takes the underlying impl
// so tests can pass in a fake; production code calls `new Storage()` and gets
// the real chrome.* API.
//
// MV3 chrome.storage.local methods return promises natively when called
// without a callback, so no manual promisification is needed.

import {
  AUTO_SUMMARY_DEFAULT_TIME,
  MAX_STORED_EVENTS,
  SUMMARY_QUOTA_PER_DAY,
} from "./config.js";

export const KEYS = {
  EVENTS: "events",
  GOALS: "goals",
  SETTINGS: "settings",
  ENABLED: "enabled",
  TAB_RESULTS: "tabResults",
  PROFILE: "profile",
  // Mirror of CACHE_KEY in lib/classification-cache.js — duplicated
  // here to avoid a circular import. If you rename either, rename both.
  CACHE: "classification_cache",
  // Per-tab pending nudge context. The full key is
  // `${PENDING_NUDGE_PREFIX}${tabId}` — value lives in lib/nudge.js.
  PENDING_NUDGE_PREFIX: "pending_nudge_",
  // Array of strict-mode schedule records (see lib/strict-schedule.js
  // for shape + semantics). Lives at the top level — NOT nested inside
  // settings — because the schedule list grows independently of
  // settings and we don't want every settings write to rewrite it.
  STRICT_SCHEDULES: "strict_schedules",
};

export const VALID_TONES = ["gentle", "direct", "dry_humor"];

// Re-export so existing tests keep importing it from here. Canonical home
// is lib/config.js (MAX_STORED_EVENTS).
export const MAX_EVENTS = MAX_STORED_EVENTS;

const DEFAULT_SETTINGS = {
  backendUrl: "",
  userApiKey: "",
  // "os" | "in_page" | "both" — which surface(s) fire on a UNPRODUCTIVE
  // nudge. See lib/config.js NUDGE_DELIVERY_DEFAULT for rationale.
  // Empty string means "use the compile-time default".
  nudgeDelivery: "",
  // Whether the nudge text is also spoken aloud via chrome.tts. Off by
  // default — useful for headphone users; surprising for everyone else.
  nudgeAudioEnabled: false,
  // Comma-separated aliases for the user's own name — initials,
  // nicknames, work email — used by /extract-goals to attribute
  // multi-person meeting-transcript items. Persisted as an array of
  // trimmed strings; empty array means "no aliases configured".
  userAliases: [],
  // Strict mode — opt-in "nuclear" mode that redirects UNPRODUCTIVE
  // pages (except is_essential ones) to the strict/strict.html
  // "Stay on task" page. Cooldown lets the user override per-domain
  // for 5 minutes; during that window nudges fire more frequently.
  // Defaults below match the spec; surfaced via options.js so a power
  // user can hand-edit them in chrome.storage if they want.
  strictModeEnabled: false,
  // Tri-state activity mode (Pastel v7 dashboard toggle).
  //   "off"     — classification still runs, but no nudges fire and
  //               no strict redirect happens. Quiet-tracking mode.
  //   "normal"  — gentle nudges, no redirect. Default.
  //   "strict"  — nudges + redirect off-track pages to strict.html.
  // `strictModeEnabled` stays in storage and is kept in sync
  // (`mode === "strict"`) so existing consumers (strict-schedule.js
  // alarms, maybeHandleStrictMode) keep working without refactor.
  // On first dashboard load for a returning user, options.js derives
  // `mode` from the legacy `strictModeEnabled` boolean.
  mode: "normal",
  // DEMO-WEEK: 30 s instead of 5 min so the presenter can re-trigger
  // a strict redirect on the same domain shortly after clicking through.
  // Revert to `5 * 60 * 1000` post-demo so real users get a sensible
  // escape window after they've actively engaged with the redirect.
  strictModeCooldownMs: 30 * 1000,
  strictModeNudgeFrequencyMs: 90 * 1000,
  // Manual-override timestamp (ms epoch). Set by recordManualOverride
  // in lib/strict-schedule.js when the user toggles strict mode AGAINST
  // an active scheduled window. While Date.now() < overrideUntil the
  // schedule alarm leaves strictModeEnabled alone; the next transition
  // clears it and the schedule resumes control. 0 = no active override.
  overrideUntil: 0,
  // Paid-tier flag — stubbed for now (every user is `false`). Gates the
  // "more than 1 strict-mode schedule" feature. When billing lands,
  // this gets set by the auth/billing module; the rest of the codebase
  // already reads it via storage.getSettings().
  isPaid: false,
  // HH:MM (local) the auto-summary alarm fires at if the user hasn't
  // manually clicked "Summarize my day" by then. Empty string means
  // "use the compile-time default" (AUTO_SUMMARY_DEFAULT_TIME).
  autoSummaryTime: "",
  // Local-time YYYY-MM-DD the user last acknowledged the popup's
  // "yesterday's progress" review card — Clear all, Review, or
  // Remind tomorrow. Null = never. The card only renders when this
  // date is strictly less than today's YYYY-MM-DD AND the user has
  // ≥1 completed-but-not-deleted goal.
  lastGoalReviewDate: null,
  // First-run flag. False on fresh install; flipped to true the first
  // time the user closes the Profile modal (any path: X / ESC /
  // backdrop click). Once true, the modal never auto-opens again on
  // dashboard load.
  onboarded: false,
};

const VALID_CLASSIFICATIONS = ["PRODUCTIVE", "NEUTRAL", "UNPRODUCTIVE", "ESSENTIAL"];

function _normalizeEvent(event) {
  if (typeof event !== "object" || event === null || Array.isArray(event)) return null;
  const url = String(event.url == null ? "" : event.url).slice(0, 2048);
  const cls = String(event.classification == null ? "" : event.classification).toUpperCase();
  if (!VALID_CLASSIFICATIONS.includes(cls)) return null;
  let page_title = String(event.page_title == null ? "" : event.page_title).slice(0, 500);
  // Recover the URL-as-title bug pattern (current or pre-fix callers
  // that fell back to tab.url). Backend PageTitle validator rejects
  // URL-length strings, so demote to hostname before persisting.
  if (page_title === url && url.length > 0) {
    try { page_title = new URL(url).hostname; } catch { page_title = ""; }
  }
  let reasoning = String(event.reasoning == null ? "" : event.reasoning).slice(0, 500);
  if (reasoning.length === 0) reasoning = null;
  const tsRaw = event.timestamp;
  const timestamp = typeof tsRaw === "string" && tsRaw.length > 0 ? tsRaw : new Date().toISOString();
  const is_distracting = event.is_distracting == null ? false : Boolean(event.is_distracting);
  return { url, page_title, classification: cls, reasoning, timestamp, is_distracting };
}

const _sanitizeStoredEvent = _normalizeEvent;

// Storage key prefix for the per-day manual/auto summary quota record.
// Shape: { used: int, manual: int, auto: int } — see getSummaryQuota.
const SUMMARY_QUOTA_PREFIX = "summary_quota_";

export function summaryQuotaKey(dateKey) {
  return `${SUMMARY_QUOTA_PREFIX}${dateKey}`;
}

// Local-time YYYY-MM-DD. Duplicated from focus-tracker.todayKey to avoid
// a circular import (storage.js is imported by focus-tracker.js).
function _dateKeyOf(timestamp) {
  const d = new Date(timestamp);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// `name === ""` is the signal "not configured yet" — the API client uses
// it to omit the user_profile block from the request, so the backend
// falls back to its server-side defaults ("you" + gentle).
const DEFAULT_PROFILE = {
  name: "",
  tone: "gentle",
};

export class Storage {
  constructor(impl) {
    const resolved =
      impl ||
      (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local);
    if (!resolved) {
      throw new Error("chrome.storage.local is not available");
    }
    this.impl = resolved;
  }

  async get(key, def = null) {
    const obj = await this.impl.get(key);
    return key in obj && obj[key] !== undefined ? obj[key] : def;
  }

  async set(key, value) {
    await this.impl.set({ [key]: value });
  }

  async getEvents() {
    const raw = await this.get(KEYS.EVENTS, []);
    if (!Array.isArray(raw)) return [];
    const sanitized = raw
      .map((e) => _sanitizeStoredEvent(e))
      .filter((e) => e !== null);
    // Only write back when the shape actually changed — keeps the
    // storage churn from PR #29 / #31 patterns (every popup open
    // writing the same thing) out of chrome.storage.local.
    let changed = sanitized.length !== raw.length;
    if (!changed) {
      for (let i = 0; i < raw.length; i++) {
        if (JSON.stringify(raw[i]) !== JSON.stringify(sanitized[i])) {
          changed = true;
          break;
        }
      }
    }
    if (changed) await this.set(KEYS.EVENTS, sanitized);
    return sanitized;
  }

  async addEvent(event) {
    const normalized = _normalizeEvent(event);
    if (normalized === null) {
      console.warn("[herding-cats] addEvent dropped invalid event");
      const events = await this.getEvents();
      return events.length;
    }
    const events = await this.getEvents();
    events.push(normalized);
    // Cap oldest-out so the array never grows unbounded.
    while (events.length > MAX_EVENTS) events.shift();
    await this.set(KEYS.EVENTS, events);
    return events.length;
  }

  // ------------------------------------------------------------------ //
  // Goals — Goal[] object shape:
  //   { id, text, startDate, endDate, createdAt, completedAt }
  //
  // Reads auto-migrate the legacy string[] format on first encounter
  // and persist the migrated shape so subsequent reads are clean.
  // Writes are strict — strings will be rejected so call sites stay
  // honest about what they're persisting.
  // ------------------------------------------------------------------ //

  async getGoals() {
    const raw = await this.get(KEYS.GOALS, []);
    if (!Array.isArray(raw)) return [];
    if (raw.length === 0) return [];
    // If the first element is a string, the whole array is legacy
    // format. Migrate, persist, and return the new shape.
    if (typeof raw[0] === "string") {
      const now = new Date().toISOString();
      const migrated = raw.map((text) => _newGoal(String(text || "").trim(), now));
      // setGoals also wipes the classification cache. That's fine: a
      // shape migration logically counts as "the goals just changed",
      // and the user won't see stale classifications.
      await this.setGoals(migrated);
      return migrated;
    }
    // `workingUrl` is a deprecated field — Strict Mode no longer
    // consumes it. We pass existing values through unchanged but no
    // longer backfill or write fresh ones. Old goals without the
    // field stay without it; old goals with it keep it.
    return raw;
  }

  // Filter for goals that should currently be sent to /predict:
  // not completed AND today is within [startDate, endDate].
  // `today` is overridable for tests via deps.today (YYYY-MM-DD string).
  async getActiveGoals(deps = {}) {
    const today =
      deps.today || new Date().toISOString().slice(0, 10);
    const goals = await this.getGoals();
    return goals.filter((g) => _isActive(g, today));
  }

  // Strict — every goal must have at least an id (string) and text
  // (non-empty string). Anything else is a programmer error worth
  // surfacing loudly rather than silently corrupting storage.
  async setGoals(goals) {
    if (!Array.isArray(goals)) {
      throw new Error("setGoals: expected an array");
    }
    for (let i = 0; i < goals.length; i++) {
      const g = goals[i];
      if (!g || typeof g !== "object") {
        throw new Error(`setGoals: goals[${i}] is not an object`);
      }
      if (typeof g.id !== "string" || g.id.length === 0) {
        throw new Error(`setGoals: goals[${i}].id must be a non-empty string`);
      }
      if (typeof g.text !== "string" || g.text.trim().length === 0) {
        throw new Error(`setGoals: goals[${i}].text must be a non-empty string`);
      }
    }
    await this.set(KEYS.GOALS, goals);
    // Cached classifications were made against the *previous* goals
    // list — the same URL may now produce a different verdict. Wipe so
    // the next visit re-classifies. We accept the cost: the user just
    // explicitly asked for goal changes to take effect.
    await this.set(KEYS.CACHE, {});
  }

  async markGoalCompleted(goalId) {
    return this.updateGoal(goalId, { completedAt: new Date().toISOString() });
  }

  async markGoalActive(goalId) {
    return this.updateGoal(goalId, { completedAt: null });
  }

  async deleteGoal(goalId) {
    const goals = await this.getGoals();
    const next = goals.filter((g) => g.id !== goalId);
    await this.setGoals(next);
    return next;
  }

  // Goals the user marked complete but hasn't cleaned up yet. Drives
  // the popup's "yesterday's progress" review card. Returns them in
  // most-recently-completed-first order so the card can show the
  // freshest wins at the top of the list.
  async getCompletedGoals() {
    const goals = await this.getGoals();
    return goals
      .filter((g) => Boolean(g.completedAt))
      .sort((a, b) => {
        const aT = a.completedAt || "";
        const bT = b.completedAt || "";
        return bT.localeCompare(aT);
      });
  }

  // Bulk-delete all completed goals — the "Clear all" action on the
  // morning review card. Active goals (`completedAt: null`) are kept
  // untouched.
  async deleteCompletedGoals() {
    const goals = await this.getGoals();
    const next = goals.filter((g) => !g.completedAt);
    await this.setGoals(next);
    return next;
  }

  // Merge `partial` into the matching goal. Unknown fields pass through
  // — we don't enforce a schema here beyond what setGoals checks. Passing
  // an unknown id is a no-op (returns the unchanged goals array) so
  // double-clicks on a delete-then-edit don't throw.
  async updateGoal(goalId, partial) {
    const goals = await this.getGoals();
    const next = goals.map((g) =>
      g.id === goalId ? { ...g, ...partial } : g,
    );
    await this.setGoals(next);
    return next;
  }

  async getSettings() {
    const raw = (await this.get(KEYS.SETTINGS, {})) || {};
    return { ...DEFAULT_SETTINGS, ...raw };
  }

  async setSettings(partial) {
    const before = await this.getSettings();
    const merged = { ...before, ...partial };
    await this.set(KEYS.SETTINGS, merged);
    // A new backend may produce different classifications (different
    // model, different prompt version, different essentiality logic).
    // Only invalidate when this specific field changes — name, tone,
    // and BYO-key changes don't affect the LLM's verdict on a URL.
    if ((before.backendUrl || "") !== (merged.backendUrl || "")) {
      await this.set(KEYS.CACHE, {});
    }
  }

  // Convenience wrappers around the audio toggle. Kept as named methods
  // because the call sites (fireNudge, options page) are scattered and
  // shouldn't need to know that it lives on the settings record.
  async getNudgeAudioEnabled() {
    const s = await this.getSettings();
    return Boolean(s.nudgeAudioEnabled);
  }

  async setNudgeAudioEnabled(value) {
    await this.setSettings({ nudgeAudioEnabled: Boolean(value) });
  }

  async isEnabled() {
    return Boolean(await this.get(KEYS.ENABLED, true));
  }

  async setEnabled(value) {
    await this.set(KEYS.ENABLED, Boolean(value));
  }

  async setTabResult(tabId, result) {
    const all = (await this.get(KEYS.TAB_RESULTS, {})) || {};
    all[String(tabId)] = result;
    await this.set(KEYS.TAB_RESULTS, all);
  }

  async getTabResult(tabId) {
    const all = (await this.get(KEYS.TAB_RESULTS, {})) || {};
    return all[String(tabId)] || null;
  }

  async clearTabResult(tabId) {
    const all = (await this.get(KEYS.TAB_RESULTS, {})) || {};
    delete all[String(tabId)];
    await this.set(KEYS.TAB_RESULTS, all);
  }

  // Pending-nudge entries (`pending_nudge_<tabId>`) are top-level
  // chrome.storage.local keys, not nested. Removing the key directly is
  // simpler than the get-mutate-set dance clearTabResult does.
  async clearPendingNudge(tabId) {
    const key = `${KEYS.PENDING_NUDGE_PREFIX}${tabId}`;
    if (this.impl.remove) {
      await this.impl.remove(key);
    } else {
      // The fake storage in tests may not implement remove.
      await this.impl.set({ [key]: undefined });
    }
  }

  // ------------------------------------------------------------------ //
  // Per-day summary quota — counts manual vs auto invocations of /summary
  // separately so the auto-fire fallback can use its own slot without
  // burning a manual click. SUMMARY_QUOTA_PER_DAY caps manual; auto is
  // implicitly capped at 1/day by the alarm scheduler.
  // ------------------------------------------------------------------ //

  async getSummaryQuota(deps = {}) {
    const dateKey = _dateKeyOf((deps.now || Date.now)());
    const raw = (await this.get(summaryQuotaKey(dateKey), {})) || {};
    return {
      used: Number(raw.used) || 0,
      manual: Number(raw.manual) || 0,
      auto: Number(raw.auto) || 0,
    };
  }

  // Increment today's quota. `source` is "manual" or "auto"; unknown
  // sources still bump `used` but no per-source counter, which keeps
  // the data well-formed if a future caller forgets the source.
  async incrementSummaryQuota(source, deps = {}) {
    const dateKey = _dateKeyOf((deps.now || Date.now)());
    const cur = await this.getSummaryQuota(deps);
    cur.used += 1;
    if (source === "manual") cur.manual += 1;
    else if (source === "auto") cur.auto += 1;
    await this.set(summaryQuotaKey(dateKey), cur);
    return cur;
  }

  async canManuallySummarize(deps = {}) {
    const q = await this.getSummaryQuota(deps);
    return q.manual < SUMMARY_QUOTA_PER_DAY;
  }

  // Resolve the user's preferred auto-summary time, falling back to
  // AUTO_SUMMARY_DEFAULT_TIME when unset. Returns "HH:MM".
  async getAutoSummaryTime() {
    const s = await this.getSettings();
    const raw = (s.autoSummaryTime || "").trim();
    return /^\d{2}:\d{2}$/.test(raw) ? raw : AUTO_SUMMARY_DEFAULT_TIME;
  }

  async getProfile() {
    const raw = (await this.get(KEYS.PROFILE, {})) || {};
    const merged = { ...DEFAULT_PROFILE, ...raw };
    // Defensive: if the user picked an unknown tone (or an old build wrote
    // one), reset to the default rather than send garbage to the backend.
    if (!VALID_TONES.includes(merged.tone)) {
      merged.tone = DEFAULT_PROFILE.tone;
    }
    return merged;
  }

  async setProfile(partial) {
    const merged = { ...(await this.getProfile()), ...partial };
    if (!VALID_TONES.includes(merged.tone)) {
      merged.tone = DEFAULT_PROFILE.tone;
    }
    if (typeof merged.name === "string") {
      merged.name = merged.name.trim().slice(0, 40);
    } else {
      merged.name = "";
    }
    await this.set(KEYS.PROFILE, merged);
    return merged;
  }
}

// ---------------------------------------------------------------------- //
// Goal helpers — exported so the options page can build new goals via
// the same factory the migration uses (consistent shape, no drift).
// ---------------------------------------------------------------------- //

// Build a fresh Goal object. Falls back to a string-derived id when
// crypto.randomUUID isn't available (very old runtimes / some test envs).
//
// `workingUrl` used to live here; it's deprecated and no longer
// emitted. Storage still tolerates it on the way in, so a caller that
// passes it doesn't crash — it just gets dropped from the new entry.
export function newGoal(
  text,
  { startDate = null, endDate = null, now = null } = {},
) {
  return _newGoal(text, now || new Date().toISOString(), {
    startDate,
    endDate,
  });
}

function _newGoal(text, isoNow, opts = {}) {
  return {
    id: _uuid(),
    text: String(text || "").trim(),
    startDate: opts.startDate || null,
    endDate: opts.endDate || null,
    createdAt: isoNow,
    completedAt: null,
  };
}

function _uuid() {
  // crypto.randomUUID is available in Chrome service workers (MV3) and
  // in Node 19+ where vitest runs. Fall back to a Math.random-based
  // string so we don't crash in unusual test runtimes.
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // Not RFC4122-compliant, just unique enough for storage keys.
  return `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Goal is "active today" iff it isn't completed and today falls inside
// its date window. Empty start = "active from creation"; empty end =
// "open-ended". Comparison is lexicographic on YYYY-MM-DD strings —
// works because ISO dates sort the same as calendar dates.
export function isActiveGoal(goal, today) {
  return _isActive(goal, today);
}

function _isActive(g, today) {
  if (!g || typeof g !== "object") return false;
  if (g.completedAt) return false;
  if (g.startDate && today < g.startDate) return false;
  if (g.endDate && today > g.endDate) return false;
  return true;
}
