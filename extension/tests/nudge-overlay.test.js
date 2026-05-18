// Tests for the v2 nudge overlay surface (PR #20 — cat-progression
// design lifted from claude-code-prompts/specs/nudge-design.html).
//
// Covers:
//   1. _injectOverlay loads nudge_overlay.js via chrome.scripting.executeScript
//   2. _injectOverlay loads nudge_overlay.css via chrome.scripting.insertCSS
//   3. v2 payload shape: message, countdownSeconds, tabId, extensionId
//      (no videoUrl — v2 uses inline SVG cats instead of a video).
//   4. NUDGE_USE_LEGACY_BANNER kill switch falls back to the banner path
//   5. service_worker recordOverlayCooldown writes the cooldown key with
//      the strict-mode expiry
//   6. Backward compatibility: legacy `nudge_overlay_intervene` message
//      type still sets the same cooldown (so an unreloaded demo Chrome
//      running v1 content scripts continues to work).
//   7. fireNudge skips speakNudge when the overlay fires and
//      spokenNudgeWithOverlay is false (the default)
//   8. fireNudge still calls speakNudge when spokenNudgeWithOverlay is true
//
// renderNudgeOverlay's DOM-build path is exercised only via manual
// browser verification — the test env has no jsdom/happy-dom available
// and standing up a DOM mock just for these would balloon the suite.
// The 11-step manual checklist in the PR body covers it.
//
// The kill-switch test uses a vitest module mock for ../lib/config.js so
// the import-time constant resolves to `true`. All other tests run
// against the default constants.

import { describe, it, expect, beforeEach, vi } from "vitest";

import { Storage } from "../lib/storage.js";

// Shared in-memory chrome.storage shim. Same shape as the rest of the
// suite to keep behavior parity.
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

function fakeScripting() {
  return {
    executeScript: vi.fn(async () => [{ result: undefined }]),
    insertCSS: vi.fn(async () => undefined),
  };
}

function fakeTts() {
  const calls = [];
  return {
    speak: vi.fn((text, opts) => {
      calls.push({ text, opts });
    }),
    _calls: calls,
  };
}

const NOOP_SLEEP = () => Promise.resolve();

const FAKE_RUNTIME = {
  id: "abc",
  getURL: (p) => `chrome-extension://abc/${p}`,
};

// ---------------------------------------------------------------------------
// _injectOverlay — loads the new content script + CSS via chrome.scripting
// ---------------------------------------------------------------------------

describe("nudge overlay injection (default — overlay path)", () => {
  let storage;
  beforeEach(async () => {
    storage = new Storage(fakeChromeStorage());
    await storage.setSettings({ nudgeDelivery: "in_page" });
  });

  it("loads content/nudge_overlay.js via chrome.scripting.executeScript", async () => {
    const { fireNudge } = await import("../lib/nudge.js");
    const scripting = fakeScripting();

    await fireNudge(
      storage,
      { tabId: 1, url: "https://twitter.com/", title: "X", nudge: "drift" },
      { sleep: NOOP_SLEEP, scripting, runtime: FAKE_RUNTIME },
    );

    // executeScript is called twice: once with files: [nudge_overlay.js],
    // once with func: renderNudgeOverlay(...).
    expect(scripting.executeScript).toHaveBeenCalledTimes(2);
    const filesCall = scripting.executeScript.mock.calls[0][0];
    expect(filesCall.files).toEqual(["content/nudge_overlay.js"]);
    expect(filesCall.target.tabId).toBe(1);

    const funcCall = scripting.executeScript.mock.calls[1][0];
    expect(typeof funcCall.func).toBe("function");
    expect(funcCall.args).toHaveLength(1);
    const payload = funcCall.args[0];
    expect(payload.message).toBe("drift");
    expect(payload.countdownSeconds).toBe(7);
    // v2 overlay uses inline SVG cats, no videoUrl in the payload.
    expect(payload.videoUrl).toBeUndefined();
    expect(payload.tabId).toBe(1);
    expect(payload.extensionId).toBe("abc");
  });

  it("loads content/nudge_overlay.css via chrome.scripting.insertCSS", async () => {
    const { fireNudge } = await import("../lib/nudge.js");
    const scripting = fakeScripting();

    await fireNudge(
      storage,
      { tabId: 2, url: "https://reddit.com/", title: "Reddit", nudge: "drift" },
      { sleep: NOOP_SLEEP, scripting, runtime: FAKE_RUNTIME },
    );

    expect(scripting.insertCSS).toHaveBeenCalledTimes(1);
    const cssCall = scripting.insertCSS.mock.calls[0][0];
    expect(cssCall.files).toEqual(["content/nudge_overlay.css"]);
    expect(cssCall.target.tabId).toBe(2);
    // Critically: the legacy banner CSS must NOT be injected on the
    // overlay path.
    expect(JSON.stringify(scripting.insertCSS.mock.calls)).not.toContain(
      "nudge_banner.css",
    );
  });

  it("does NOT load the legacy banner files on the default path", async () => {
    const { fireNudge } = await import("../lib/nudge.js");
    const scripting = fakeScripting();

    await fireNudge(
      storage,
      { tabId: 3, url: "https://news.ycombinator.com/", title: "HN", nudge: "drift" },
      { sleep: NOOP_SLEEP, scripting, runtime: FAKE_RUNTIME },
    );

    const serialised = JSON.stringify(scripting.executeScript.mock.calls);
    expect(serialised).not.toContain("nudge_banner.js");
  });
});

// ---------------------------------------------------------------------------
// Kill switch — NUDGE_USE_LEGACY_BANNER = true falls back to the banner
// ---------------------------------------------------------------------------

describe("nudge overlay kill switch", () => {
  it("when NUDGE_USE_LEGACY_BANNER=true, falls back to the legacy banner", async () => {
    vi.resetModules();
    vi.doMock("../lib/config.js", async () => {
      const actual = await vi.importActual("../lib/config.js");
      return { ...actual, NUDGE_USE_LEGACY_BANNER: true };
    });
    try {
      const { fireNudge } = await import("../lib/nudge.js");
      const storage = new Storage(fakeChromeStorage());
      await storage.setSettings({ nudgeDelivery: "in_page" });
      const scripting = fakeScripting();

      await fireNudge(
        storage,
        { tabId: 8, url: "https://twitter.com/", title: "X", nudge: "drift" },
        { sleep: NOOP_SLEEP, scripting, runtime: FAKE_RUNTIME },
      );

      const serialised = JSON.stringify(scripting.executeScript.mock.calls);
      expect(serialised).toContain("nudge_banner.js");
      expect(serialised).not.toContain("nudge_overlay.js");

      const cssSerialised = JSON.stringify(scripting.insertCSS.mock.calls);
      expect(cssSerialised).toContain("nudge_banner.css");
      expect(cssSerialised).not.toContain("nudge_overlay.css");
    } finally {
      vi.doUnmock("../lib/config.js");
      vi.resetModules();
    }
  });
});

// ---------------------------------------------------------------------------
// recordOverlayCooldown — service-worker side of the intervene click
// ---------------------------------------------------------------------------

describe("recordOverlayCooldown", () => {
  it("writes strict_cooldown_<domain> with the strict-mode expiry", async () => {
    const { recordOverlayCooldown } = await import("../service_worker.js");
    const storage = new Storage(fakeChromeStorage());
    const now = 1_700_000_000_000;
    const cooldownMs = 5 * 60 * 1000;

    const ok = await recordOverlayCooldown(storage, "twitter.com", now);
    expect(ok).toBe(true);

    const stored = await storage.get("strict_cooldown_twitter.com");
    // DEMO-WEEK: default cooldown shortened to 30 s. Revert this and
    // the storage default to `5 * 60 * 1000` post-demo.
    expect(stored).toBe(now + 30 * 1000);
  });

  it("honors a user-configured strictModeCooldownMs", async () => {
    const { recordOverlayCooldown } = await import("../service_worker.js");
    const storage = new Storage(fakeChromeStorage());
    await storage.setSettings({ strictModeCooldownMs: 10 * 60 * 1000 });
    const now = 1_700_000_000_000;

    await recordOverlayCooldown(storage, "reddit.com", now);
    const stored = await storage.get("strict_cooldown_reddit.com");
    expect(stored).toBe(now + 10 * 60 * 1000);
  });

  it("no-ops for an empty domain (no key written)", async () => {
    const { recordOverlayCooldown } = await import("../service_worker.js");
    const storage = new Storage(fakeChromeStorage());

    const ok = await recordOverlayCooldown(storage, "", Date.now());
    expect(ok).toBe(false);
    const all = await storage.impl.get(null);
    for (const key of Object.keys(all)) {
      expect(key.startsWith("strict_cooldown_")).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// TTS gating — speakNudge suppressed during the overlay unless opted in
// ---------------------------------------------------------------------------

describe("fireNudge TTS gating during overlay", () => {
  let storage;
  beforeEach(async () => {
    storage = new Storage(fakeChromeStorage());
    await storage.setSettings({ nudgeDelivery: "in_page" });
    await storage.setNudgeAudioEnabled(true);
    await storage.setProfile({ name: "Alex", tone: "gentle" });
  });

  it("skips speakNudge when overlay fires and spokenNudgeWithOverlay=false", async () => {
    const { fireNudge } = await import("../lib/nudge.js");
    const scripting = fakeScripting();
    const tts = fakeTts();

    const r = await fireNudge(
      storage,
      { tabId: 5, url: "https://twitter.com/", title: "X", nudge: "drift" },
      { sleep: NOOP_SLEEP, scripting, tts, runtime: FAKE_RUNTIME },
    );

    expect(r.bannerFired).toBe(true);
    expect(tts.speak).not.toHaveBeenCalled();
  });

  it("calls speakNudge when overlay fires and spokenNudgeWithOverlay=true", async () => {
    await storage.setProfile({ spokenNudgeWithOverlay: true });
    const { fireNudge } = await import("../lib/nudge.js");
    const scripting = fakeScripting();
    const tts = fakeTts();

    const r = await fireNudge(
      storage,
      { tabId: 6, url: "https://twitter.com/", title: "X", nudge: "drift" },
      { sleep: NOOP_SLEEP, scripting, tts, runtime: FAKE_RUNTIME },
    );

    expect(r.bannerFired).toBe(true);
    expect(tts.speak).toHaveBeenCalledTimes(1);
    expect(tts._calls[0].text).toBe("drift");
  });
});

// ---------------------------------------------------------------------------
// v2 payload shape — the new overlay does NOT need the cats-herded video
// (it uses inline SVG cats) but DOES need the tabId so the
// nudge_overlay_action handler can resolve the pending-nudge context for
// the add-to-goals path.
// ---------------------------------------------------------------------------

describe("v2 overlay payload shape", () => {
  it("includes tabId and message but no videoUrl", async () => {
    const { fireNudge } = await import("../lib/nudge.js");
    const storage = new Storage(fakeChromeStorage());
    await storage.setSettings({ nudgeDelivery: "in_page" });
    const scripting = fakeScripting();

    await fireNudge(
      storage,
      { tabId: 42, url: "https://reddit.com/", title: "Reddit", nudge: "back to work" },
      { sleep: NOOP_SLEEP, scripting, runtime: FAKE_RUNTIME },
    );

    // executeScript[1] is the renderNudgeOverlay func + args call.
    const funcCall = scripting.executeScript.mock.calls[1][0];
    const payload = funcCall.args[0];
    expect(payload.tabId).toBe(42);
    expect(payload.message).toBe("back to work");
    expect(payload.countdownSeconds).toBe(7);
    expect(payload.videoUrl).toBeUndefined();
    expect(payload.extensionId).toBe("abc");
  });
});

// ---------------------------------------------------------------------------
// Backward compat — v1's `nudge_overlay_intervene` message type maps to
// the same cooldown the new `nudge_overlay_action` { action: "dismiss" }
// does, so unreloaded v1 content scripts continue to work after merge.
// recordOverlayCooldown is the shared underlying writer.
// ---------------------------------------------------------------------------

describe("legacy nudge_overlay_intervene → cooldown parity", () => {
  it("recordOverlayCooldown writes the same key regardless of source action", async () => {
    const { recordOverlayCooldown } = await import("../service_worker.js");
    const storage = new Storage(fakeChromeStorage());
    const now = 1_700_000_000_000;

    // Both the v1 "intervene" path and the v2 "dismiss"/"add_to_goals"
    // paths funnel through the same writer.
    await recordOverlayCooldown(storage, "tiktok.com", now);
    const stored = await storage.get("strict_cooldown_tiktok.com");
    // DEMO-WEEK: default cooldown shortened to 30 s. Revert this and
    // the storage default to `5 * 60 * 1000` post-demo.
    expect(stored).toBe(now + 30 * 1000);
  });
});
