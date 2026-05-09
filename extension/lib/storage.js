// Wrapper around chrome.storage.local. Constructor takes the underlying impl
// so tests can pass in a fake; production code calls `new Storage()` and gets
// the real chrome.* API.
//
// MV3 chrome.storage.local methods return promises natively when called
// without a callback, so no manual promisification is needed.

import { MAX_STORED_EVENTS } from "./config.js";

export const KEYS = {
  EVENTS: "events",
  GOALS: "goals",
  SETTINGS: "settings",
  ENABLED: "enabled",
  TAB_RESULTS: "tabResults",
  PROFILE: "profile",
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
};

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
    return await this.get(KEYS.EVENTS, []);
  }

  async addEvent(event) {
    const events = await this.getEvents();
    events.push(event);
    // Cap oldest-out so the array never grows unbounded.
    while (events.length > MAX_EVENTS) events.shift();
    await this.set(KEYS.EVENTS, events);
    return events.length;
  }

  async getGoals() {
    return await this.get(KEYS.GOALS, []);
  }

  async setGoals(goals) {
    await this.set(KEYS.GOALS, Array.isArray(goals) ? goals : []);
  }

  async getSettings() {
    const raw = (await this.get(KEYS.SETTINGS, {})) || {};
    return { ...DEFAULT_SETTINGS, ...raw };
  }

  async setSettings(partial) {
    const merged = { ...(await this.getSettings()), ...partial };
    await this.set(KEYS.SETTINGS, merged);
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
