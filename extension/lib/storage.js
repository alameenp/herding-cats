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
};

// Re-export so existing tests keep importing it from here. Canonical home
// is lib/config.js (MAX_STORED_EVENTS).
export const MAX_EVENTS = MAX_STORED_EVENTS;

const DEFAULT_SETTINGS = {
  backendUrl: "",
  userApiKey: "",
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
}
