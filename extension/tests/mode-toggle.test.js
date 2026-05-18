import { beforeEach, describe, expect, it } from "vitest";

import { maybeHandleStrictMode } from "../service_worker.js";
import { Storage } from "../lib/storage.js";

// PR #21 Phase A — tri-state mode toggle.
//
// OFF semantic: pause EVERYTHING. handleTabUpdate returns early before
// the /predict call, event logging, tabResult write, nudge firing, and
// strict-mode redirect. The late guards inside maybeHandleStrictMode +
// the fireNudge call sites remain as defense-in-depth — they short-
// circuit the same way if anything ever reaches them in OFF.
//
// These specs cover:
//   1. The OFF-mode defense-in-depth guard inside maybeHandleStrictMode
//      (would short-circuit if reached, though handleTabUpdate's early
//      return normally prevents reaching it).
//   2. The legacy storage migration: a returning user with the old
//      `strictModeEnabled` boolean but no `mode` field gets `mode`
//      derived + persisted on first dashboard load.
//   3. The fresh-install default: a user with neither field gets
//      `mode: "normal"` from DEFAULT_SETTINGS.

function fakeChromeStorage() {
  const store = new Map();
  return {
    async get(key) {
      if (key == null) {
        const out = {};
        for (const [k, v] of store) out[k] = v;
        return out;
      }
      if (typeof key === "string") {
        return store.has(key) ? { [key]: store.get(key) } : {};
      }
      const out = {};
      for (const k of key) if (store.has(k)) out[k] = store.get(k);
      return out;
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    },
    async remove(key) {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) store.delete(k);
    },
  };
}

const FAKE_OFF_TRACK = {
  classification: "UNPRODUCTIVE",
  matched_goal: null,
  confidence: 0.9,
  reason: "distraction",
  prompt_version: "v3",
  is_essential: false,
  nudge: "Back to it.",
};

describe("PR21A — OFF-mode guard in maybeHandleStrictMode", () => {
  it("settings.mode === 'off' short-circuits even when strictModeEnabled is true", async () => {
    // The pre-existing implementation already gated this on
    // !strictModeEnabled. The new guard catches the case where a user
    // had strict on, then flipped to OFF — strictModeEnabled may briefly
    // still be true via the legacy boolean, but the tri-state toggle
    // wins. OFF means "no nudges, no redirect, classification only".
    const storage = new Storage(fakeChromeStorage());
    await storage.setSettings({ mode: "off", strictModeEnabled: true });
    const tabsUpdate = () => {
      throw new Error("tabsUpdate should not be called in OFF mode");
    };
    const r = await maybeHandleStrictMode(
      storage,
      1,
      { url: "https://twitter.com/" },
      FAKE_OFF_TRACK,
      { tabsUpdate, runtimeGetURL: (p) => p },
    );
    expect(r).toEqual({ handled: false, action: "noop" });
  });

  it("settings.mode === 'strict' + strictModeEnabled true → still redirects", async () => {
    const storage = new Storage(fakeChromeStorage());
    await storage.setSettings({ mode: "strict", strictModeEnabled: true });
    let captured = null;
    const tabsUpdate = async (tabId, opts) => {
      captured = { tabId, opts };
    };
    const r = await maybeHandleStrictMode(
      storage,
      42,
      { url: "https://twitter.com/home" },
      FAKE_OFF_TRACK,
      { tabsUpdate, runtimeGetURL: (p) => p },
    );
    expect(r).toEqual({ handled: true, action: "redirect" });
    expect(captured && captured.tabId).toBe(42);
  });

  it("settings.mode === 'normal' + strictModeEnabled false → noop (existing behavior)", async () => {
    const storage = new Storage(fakeChromeStorage());
    await storage.setSettings({ mode: "normal", strictModeEnabled: false });
    const r = await maybeHandleStrictMode(
      storage,
      1,
      { url: "https://twitter.com/" },
      FAKE_OFF_TRACK,
      { tabsUpdate: () => {}, runtimeGetURL: (p) => p },
    );
    expect(r).toEqual({ handled: false, action: "noop" });
  });
});

describe("PR21A — storage migration: mode derived from strictModeEnabled", () => {
  // Module-local re-implementation of the dashboard's migration helper
  // (`_resolveAndPersistMode` in options.js). Options.js exports it,
  // but importing it would pull in DOM-only code that doesn't run
  // under vitest's node env. The logic is small enough to mirror here
  // — if it ever changes, this test must change too.
  async function resolveAndPersistMode(storage) {
    const valid = ["off", "normal", "strict"];
    // Inspect raw stored settings so a returning user who only has
    // `strictModeEnabled` (no `mode`) still triggers derivation. The
    // merged getSettings() view would always say mode: "normal" because
    // that's the new default — useless for migration.
    const raw = (await storage.get("settings", {})) || {};
    if (valid.includes(raw.mode)) return raw.mode;
    const derived = raw.strictModeEnabled ? "strict" : "normal";
    await storage.setSettings({
      mode: derived,
      strictModeEnabled: derived === "strict",
    });
    return derived;
  }

  it("returning user with strictModeEnabled: true → mode becomes 'strict' and persists", async () => {
    const storage = new Storage(fakeChromeStorage());
    // Simulate a user whose settings came from a build before `mode`
    // existed: legacy boolean, no `mode` field.
    await storage.set("settings", { strictModeEnabled: true });
    const mode = await resolveAndPersistMode(storage);
    expect(mode).toBe("strict");
    const after = await storage.getSettings();
    expect(after.mode).toBe("strict");
    expect(after.strictModeEnabled).toBe(true);
  });

  it("returning user with strictModeEnabled: false → mode becomes 'normal' and persists", async () => {
    const storage = new Storage(fakeChromeStorage());
    await storage.set("settings", { strictModeEnabled: false });
    const mode = await resolveAndPersistMode(storage);
    expect(mode).toBe("normal");
    const after = await storage.getSettings();
    expect(after.mode).toBe("normal");
    expect(after.strictModeEnabled).toBe(false);
  });

  it("fresh install → DEFAULT_SETTINGS.mode is 'normal'", async () => {
    const storage = new Storage(fakeChromeStorage());
    const s = await storage.getSettings();
    expect(s.mode).toBe("normal");
    expect(s.strictModeEnabled).toBe(false);
  });

  it("explicit existing mode is preserved (no re-derivation)", async () => {
    const storage = new Storage(fakeChromeStorage());
    // User on a newer build whose settings already include `mode`.
    // Even if the legacy boolean disagrees, the explicit `mode` wins.
    await storage.set("settings", { mode: "off", strictModeEnabled: false });
    const mode = await resolveAndPersistMode(storage);
    expect(mode).toBe("off");
    const after = await storage.getSettings();
    expect(after.mode).toBe("off");
  });
});
