import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  effectiveClassification,
  handleTabUpdate,
  maybeHandleStrictMode,
} from "../service_worker.js";
import { Storage } from "../lib/storage.js";

// In-memory storage shim (same as the other test files).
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

const FAKE_RESULT_OFF_TRACK = {
  classification: "UNPRODUCTIVE",
  matched_goal: null,
  confidence: 0.9,
  reason: "distraction",
  prompt_version: "v3",
  is_essential: false,
  nudge: "Hey, get back to it.",
};

const FAKE_RESULT_OFF_TRACK_ESSENTIAL = {
  ...FAKE_RESULT_OFF_TRACK,
  is_essential: true,
};

const FAKE_RESULT_PRODUCTIVE = {
  classification: "PRODUCTIVE",
  matched_goal: "g",
  confidence: 0.9,
  reason: "matches goal",
  prompt_version: "v3",
  is_essential: false,
  nudge: null,
};

async function _makeStorage({ strictModeEnabled = false } = {}) {
  const storage = new Storage(fakeChromeStorage());
  await storage.setEnabled(true);
  await storage.setGoals([
    {
      id: "g1",
      text: "Finish ML midterm",
      startDate: null,
      endDate: null,
      createdAt: "2026-05-01T00:00:00Z",
      completedAt: null,
      workingUrl: null,
    },
  ]);
  await storage.setSettings({ strictModeEnabled });
  return storage;
}

function _fakeRuntimeAndTabs() {
  return {
    tabsUpdate: vi.fn(async () => undefined),
    runtimeGetURL: vi.fn((p) => `chrome-extension://abc/${p}`),
  };
}

// ---------------------------------------------------------------------------
// maybeHandleStrictMode — direct unit tests (no chrome.*).
// ---------------------------------------------------------------------------

describe("maybeHandleStrictMode", () => {
  it("strict mode OFF → noop, no redirect", async () => {
    const storage = await _makeStorage({ strictModeEnabled: false });
    const tabsUpdate = vi.fn();
    const r = await maybeHandleStrictMode(
      storage,
      1,
      { url: "https://twitter.com/" },
      FAKE_RESULT_OFF_TRACK,
      { tabsUpdate, runtimeGetURL: (p) => p },
    );
    expect(r).toEqual({ handled: false, action: "noop" });
    expect(tabsUpdate).not.toHaveBeenCalled();
  });

  it("strict mode ON + UNPRODUCTIVE + !essential + no cooldown → redirect", async () => {
    const storage = await _makeStorage({ strictModeEnabled: true });
    const { tabsUpdate, runtimeGetURL } = _fakeRuntimeAndTabs();
    const r = await maybeHandleStrictMode(
      storage,
      42,
      { url: "https://twitter.com/home" },
      FAKE_RESULT_OFF_TRACK,
      { tabsUpdate, runtimeGetURL },
    );
    expect(r).toEqual({ handled: true, action: "redirect" });
    expect(tabsUpdate).toHaveBeenCalledTimes(1);
    const [tabId, { url }] = tabsUpdate.mock.calls[0];
    expect(tabId).toBe(42);
    expect(url).toContain("strict/strict.html");
    expect(url).toContain(
      `return=${encodeURIComponent("https://twitter.com/home")}`,
    );
  });

  it("strict mode ON + UNPRODUCTIVE + cooldown active → cooldown_nudge (no redirect)", async () => {
    const storage = await _makeStorage({ strictModeEnabled: true });
    // Cooldown expires 4 minutes from now — still active.
    const t0 = 1_700_000_000_000;
    await storage.set("strict_cooldown_twitter.com", t0 + 4 * 60_000);

    const { tabsUpdate } = _fakeRuntimeAndTabs();
    const fireNudgeSpy = vi.fn();
    const r = await maybeHandleStrictMode(
      storage,
      1,
      { url: "https://twitter.com/" },
      FAKE_RESULT_OFF_TRACK,
      {
        tabsUpdate,
        runtimeGetURL: (p) => p,
        now: () => t0,
        // Inject a notifications stub so fireNudge has somewhere to
        // route the nudge — we don't assert on it here, just that the
        // outer action is cooldown_nudge.
        nudgeDeps: {
          notifications: { create: fireNudgeSpy },
          sleep: () => Promise.resolve(),
        },
      },
    );
    expect(r).toEqual({ handled: true, action: "cooldown_nudge" });
    expect(tabsUpdate).not.toHaveBeenCalled();
    // Last-nudge timestamp persisted so the next fire within 90 s skips.
    expect(await storage.get("strict_last_nudge_twitter.com")).toBe(t0);
  });

  it("second cooldown check inside the 90 s frequency window skips the extra nudge", async () => {
    const storage = await _makeStorage({ strictModeEnabled: true });
    const t0 = 1_700_000_000_000;
    await storage.set("strict_cooldown_twitter.com", t0 + 4 * 60_000);
    // Pretend a nudge fired 30 s ago (well under the 90 s window).
    await storage.set("strict_last_nudge_twitter.com", t0 - 30_000);

    const r = await maybeHandleStrictMode(
      storage,
      1,
      { url: "https://twitter.com/" },
      FAKE_RESULT_OFF_TRACK,
      {
        tabsUpdate: vi.fn(),
        runtimeGetURL: (p) => p,
        now: () => t0,
      },
    );
    expect(r).toEqual({ handled: true, action: "cooldown_skip" });
  });

  it("strict mode ON + essential page → noop (essential always wins)", async () => {
    const storage = await _makeStorage({ strictModeEnabled: true });
    const tabsUpdate = vi.fn();
    const r = await maybeHandleStrictMode(
      storage,
      1,
      { url: "https://chase.com/account" },
      FAKE_RESULT_OFF_TRACK_ESSENTIAL,
      { tabsUpdate, runtimeGetURL: (p) => p },
    );
    expect(r).toEqual({ handled: false, action: "noop" });
    expect(tabsUpdate).not.toHaveBeenCalled();
  });

  it("strict mode ON + PRODUCTIVE → noop (only UNPRODUCTIVE redirects)", async () => {
    const storage = await _makeStorage({ strictModeEnabled: true });
    const tabsUpdate = vi.fn();
    const r = await maybeHandleStrictMode(
      storage,
      1,
      { url: "https://arxiv.org/abs/2401.0001" },
      FAKE_RESULT_PRODUCTIVE,
      { tabsUpdate, runtimeGetURL: (p) => p },
    );
    expect(r).toEqual({ handled: false, action: "noop" });
    expect(tabsUpdate).not.toHaveBeenCalled();
  });

  it("expired cooldown → next visit redirects again", async () => {
    const storage = await _makeStorage({ strictModeEnabled: true });
    const t0 = 1_700_000_000_000;
    // Cooldown expired 1 ms ago.
    await storage.set("strict_cooldown_twitter.com", t0 - 1);
    const { tabsUpdate, runtimeGetURL } = _fakeRuntimeAndTabs();
    const r = await maybeHandleStrictMode(
      storage,
      1,
      { url: "https://twitter.com/" },
      FAKE_RESULT_OFF_TRACK,
      { tabsUpdate, runtimeGetURL, now: () => t0 },
    );
    expect(r.action).toBe("redirect");
    expect(tabsUpdate).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// handleTabUpdate end-to-end — strict mode path replaces fireNudge.
// ---------------------------------------------------------------------------

describe("handleTabUpdate × strict mode", () => {
  it("strict mode OFF still fires the regular fireNudge path", async () => {
    const storage = await _makeStorage({ strictModeEnabled: false });
    const api = { predict: vi.fn().mockResolvedValue(FAKE_RESULT_OFF_TRACK) };
    const tabsUpdate = vi.fn();
    await handleTabUpdate(
      1,
      { url: "https://twitter.com/", title: "X" },
      { storage, api, tabsUpdate, runtimeGetURL: (p) => p },
    );
    expect(api.predict).toHaveBeenCalledTimes(1);
    // No strict-mode redirect because the toggle is off.
    expect(tabsUpdate).not.toHaveBeenCalled();
  });

  it("strict mode ON + UNPRODUCTIVE → tab is redirected, no fireNudge", async () => {
    const storage = await _makeStorage({ strictModeEnabled: true });
    const api = { predict: vi.fn().mockResolvedValue(FAKE_RESULT_OFF_TRACK) };
    const { tabsUpdate, runtimeGetURL } = _fakeRuntimeAndTabs();
    await handleTabUpdate(
      9,
      { url: "https://twitter.com/home", title: "X" },
      { storage, api, tabsUpdate, runtimeGetURL },
    );
    expect(tabsUpdate).toHaveBeenCalledTimes(1);
    expect(tabsUpdate.mock.calls[0][0]).toBe(9);
    expect(tabsUpdate.mock.calls[0][1].url).toContain("strict/strict.html");
  });
});

// ---------------------------------------------------------------------------
// handleTabUpdate × strict mode on classification cache hits.
// Bug fix: pre-PR, the cache-hit branch returned before maybeHandleStrictMode
// ran, so repeat visits inside the 30 min TTL bypassed strict mode silently.
// ---------------------------------------------------------------------------

const FAKE_NEUTRAL_DISTRACTING = {
  classification: "NEUTRAL",
  matched_goal: null,
  confidence: 0.7,
  reason: "mild drift",
  prompt_version: "v3",
  is_distracting: true,
  is_essential: false,
  nudge: null,
};

const FAKE_NEUTRAL_NOT_DISTRACTING = {
  ...FAKE_NEUTRAL_DISTRACTING,
  is_distracting: false,
};

const FAKE_NEUTRAL_ESSENTIAL = {
  ...FAKE_NEUTRAL_DISTRACTING,
  is_essential: true,
};

describe("handleTabUpdate × strict mode on cache hits", () => {
  it("cache hit + strict ON + NEUTRAL+is_distracting → redirect", async () => {
    const storage = await _makeStorage({ strictModeEnabled: true });
    const api = { predict: vi.fn().mockResolvedValue(FAKE_NEUTRAL_DISTRACTING) };
    const { tabsUpdate, runtimeGetURL } = _fakeRuntimeAndTabs();
    const tab = { url: "https://news.ycombinator.com/", title: "HN" };

    // First visit primes the cache (fresh-/predict path, strict mode also
    // redirects here — clear the mock before the second call).
    await handleTabUpdate(1, tab, { storage, api, tabsUpdate, runtimeGetURL });
    tabsUpdate.mockClear();

    // Second visit hits the cache. Pre-fix this was silent; post-fix it
    // redirects via the cache-hit branch.
    await handleTabUpdate(2, tab, { storage, api, tabsUpdate, runtimeGetURL });
    expect(api.predict).toHaveBeenCalledTimes(1);
    expect(tabsUpdate).toHaveBeenCalledTimes(1);
    expect(tabsUpdate.mock.calls[0][1].url).toContain("strict/strict.html");
  });

  it("cache hit + strict ON + NEUTRAL+!is_distracting → no redirect", async () => {
    const storage = await _makeStorage({ strictModeEnabled: true });
    const api = {
      predict: vi.fn().mockResolvedValue(FAKE_NEUTRAL_NOT_DISTRACTING),
    };
    const { tabsUpdate, runtimeGetURL } = _fakeRuntimeAndTabs();
    const tab = { url: "https://wikipedia.org/wiki/Cat", title: "Cat" };

    await handleTabUpdate(1, tab, { storage, api, tabsUpdate, runtimeGetURL });
    tabsUpdate.mockClear();
    await handleTabUpdate(2, tab, { storage, api, tabsUpdate, runtimeGetURL });

    expect(tabsUpdate).not.toHaveBeenCalled();
  });

  it("cache hit + strict ON + is_essential → no redirect (essential wins)", async () => {
    const storage = await _makeStorage({ strictModeEnabled: true });
    const api = { predict: vi.fn().mockResolvedValue(FAKE_NEUTRAL_ESSENTIAL) };
    const { tabsUpdate, runtimeGetURL } = _fakeRuntimeAndTabs();
    const tab = { url: "https://chase.com/account", title: "Chase" };

    await handleTabUpdate(1, tab, { storage, api, tabsUpdate, runtimeGetURL });
    tabsUpdate.mockClear();
    await handleTabUpdate(2, tab, { storage, api, tabsUpdate, runtimeGetURL });

    expect(tabsUpdate).not.toHaveBeenCalled();
  });

  it("cache hit + strict ON + UNPRODUCTIVE → redirect", async () => {
    const storage = await _makeStorage({ strictModeEnabled: true });
    const api = { predict: vi.fn().mockResolvedValue(FAKE_RESULT_OFF_TRACK) };
    const { tabsUpdate, runtimeGetURL } = _fakeRuntimeAndTabs();
    const tab = { url: "https://twitter.com/home", title: "X" };

    await handleTabUpdate(1, tab, { storage, api, tabsUpdate, runtimeGetURL });
    tabsUpdate.mockClear();
    await handleTabUpdate(2, tab, { storage, api, tabsUpdate, runtimeGetURL });

    expect(api.predict).toHaveBeenCalledTimes(1);
    expect(tabsUpdate).toHaveBeenCalledTimes(1);
    expect(tabsUpdate.mock.calls[0][1].url).toContain("strict/strict.html");
  });

  it("cache hit + strict OFF → no redirect even on NEUTRAL+is_distracting", async () => {
    const storage = await _makeStorage({ strictModeEnabled: false });
    const api = { predict: vi.fn().mockResolvedValue(FAKE_NEUTRAL_DISTRACTING) };
    const { tabsUpdate, runtimeGetURL } = _fakeRuntimeAndTabs();
    const tab = { url: "https://news.ycombinator.com/", title: "HN" };

    await handleTabUpdate(1, tab, { storage, api, tabsUpdate, runtimeGetURL });
    await handleTabUpdate(2, tab, { storage, api, tabsUpdate, runtimeGetURL });

    expect(tabsUpdate).not.toHaveBeenCalled();
  });

  it("cache hit + cooldown active → cooldown nudge, no redirect", async () => {
    const storage = await _makeStorage({ strictModeEnabled: true });
    const api = { predict: vi.fn().mockResolvedValue(FAKE_RESULT_OFF_TRACK) };
    const t0 = 1_700_000_000_000;
    const { tabsUpdate, runtimeGetURL } = _fakeRuntimeAndTabs();
    const tab = { url: "https://twitter.com/", title: "X" };
    const notifications = { create: vi.fn() };
    const deps = {
      storage,
      api,
      tabsUpdate,
      runtimeGetURL,
      now: () => t0,
      nudgeDeps: { notifications, sleep: () => Promise.resolve() },
    };

    // Prime the cache via the fresh-/predict path.
    await handleTabUpdate(1, tab, deps);
    tabsUpdate.mockClear();
    // Set a cooldown so the cache-hit branch takes the cooldown_nudge path.
    await storage.set("strict_cooldown_twitter.com", t0 + 4 * 60_000);

    await handleTabUpdate(2, tab, deps);
    expect(tabsUpdate).not.toHaveBeenCalled();
    expect(await storage.get("strict_last_nudge_twitter.com")).toBe(t0);
  });
});

// ---------------------------------------------------------------------------
// effectiveClassification — pure helper. Strict-mode promotion of NEUTRAL
// pages with is_distracting=true to UNPRODUCTIVE behaviour. Essentials and
// PRODUCTIVE never promote.
// ---------------------------------------------------------------------------

describe("effectiveClassification", () => {
  it("promotes NEUTRAL+is_distracting to UNPRODUCTIVE when strict mode is on", () => {
    expect(
      effectiveClassification(
        { classification: "NEUTRAL", is_distracting: true, is_essential: false },
        true,
      ),
    ).toBe("UNPRODUCTIVE");
  });

  it("does NOT promote when strict mode is off", () => {
    expect(
      effectiveClassification(
        { classification: "NEUTRAL", is_distracting: true, is_essential: false },
        false,
      ),
    ).toBe("NEUTRAL");
  });

  it("does NOT promote when is_essential=true (banking / healthcare exemption)", () => {
    expect(
      effectiveClassification(
        { classification: "NEUTRAL", is_distracting: true, is_essential: true },
        true,
      ),
    ).toBe("NEUTRAL");
  });

  it("does NOT promote PRODUCTIVE pages even in strict mode", () => {
    expect(
      effectiveClassification(
        { classification: "PRODUCTIVE", is_distracting: false, is_essential: false },
        true,
      ),
    ).toBe("PRODUCTIVE");
  });

  it("preserves existing UNPRODUCTIVE classification (no double-promotion)", () => {
    expect(
      effectiveClassification(
        { classification: "UNPRODUCTIVE", is_distracting: true, is_essential: false },
        true,
      ),
    ).toBe("UNPRODUCTIVE");
  });

  it("does NOT promote NEUTRAL+is_distracting=false (wholesome ambient)", () => {
    // Gmail, calendar, banking page when no goal-match — even in strict
    // mode this should stay NEUTRAL because the page lacks distraction
    // quality.
    expect(
      effectiveClassification(
        { classification: "NEUTRAL", is_distracting: false, is_essential: false },
        true,
      ),
    ).toBe("NEUTRAL");
  });

  it("returns null when result is null/undefined (defensive)", () => {
    expect(effectiveClassification(null, true)).toBeNull();
    expect(effectiveClassification(undefined, true)).toBeNull();
  });
});
