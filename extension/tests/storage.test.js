import { describe, it, expect, beforeEach } from "vitest";

import { Storage, MAX_EVENTS } from "../lib/storage.js";

// Minimal in-memory shim that mimics chrome.storage.local's promise API.
function fakeChromeStorage() {
  const store = new Map();
  return {
    _store: store,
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

describe("Storage", () => {
  let impl;
  let storage;
  beforeEach(() => {
    impl = fakeChromeStorage();
    storage = new Storage(impl);
  });

  it("get returns default when key missing", async () => {
    expect(await storage.get("missing", "fallback")).toBe("fallback");
  });

  it("set then get round-trips", async () => {
    await storage.set("foo", { a: 1 });
    expect(await storage.get("foo")).toEqual({ a: 1 });
  });

  it("getEvents defaults to []", async () => {
    expect(await storage.getEvents()).toEqual([]);
  });

  it("addEvent appends and persists", async () => {
    await storage.addEvent({ url: "u1", classification: "NEUTRAL" });
    await storage.addEvent({ url: "u2", classification: "PRODUCTIVE" });
    const events = await storage.getEvents();
    expect(events).toHaveLength(2);
    expect(events[1].url).toBe("u2");
  });

  it("addEvent caps the array at MAX_EVENTS, evicting oldest", async () => {
    for (let i = 0; i < MAX_EVENTS + 25; i++) {
      await storage.addEvent({ url: `u${i}`, classification: "NEUTRAL" });
    }
    const events = await storage.getEvents();
    expect(events).toHaveLength(MAX_EVENTS);
    // First 25 entries should have been evicted; the array now starts at u25.
    expect(events[0].url).toBe("u25");
    expect(events[events.length - 1].url).toBe(`u${MAX_EVENTS + 24}`);
  });

  it("settings round-trip merges with defaults", async () => {
    await storage.setSettings({ backendUrl: "https://x.example" });
    const s = await storage.getSettings();
    expect(s.backendUrl).toBe("https://x.example");
    expect(s.userApiKey).toBe(""); // default preserved
  });

  it("setSettings is partial — does not blow away other keys", async () => {
    await storage.setSettings({ backendUrl: "https://x", userApiKey: "k" });
    await storage.setSettings({ backendUrl: "https://y" });
    const s = await storage.getSettings();
    expect(s.backendUrl).toBe("https://y");
    expect(s.userApiKey).toBe("k");
  });

  it("isEnabled defaults to true; setEnabled toggles", async () => {
    expect(await storage.isEnabled()).toBe(true);
    await storage.setEnabled(false);
    expect(await storage.isEnabled()).toBe(false);
  });

  it("setTabResult / getTabResult are scoped per tab id", async () => {
    await storage.setTabResult(11, { url: "a", result: { classification: "PRODUCTIVE" } });
    await storage.setTabResult(22, { url: "b", error: "quota" });
    expect((await storage.getTabResult(11)).url).toBe("a");
    expect((await storage.getTabResult(22)).error).toBe("quota");
    expect(await storage.getTabResult(99)).toBeNull();
  });

  it("clearTabResult removes only the targeted tab", async () => {
    await storage.setTabResult(11, { url: "a" });
    await storage.setTabResult(22, { url: "b" });
    await storage.clearTabResult(11);
    expect(await storage.getTabResult(11)).toBeNull();
    expect((await storage.getTabResult(22)).url).toBe("b");
  });

  it("setGoals coerces non-arrays to []", async () => {
    await storage.setGoals(undefined);
    expect(await storage.getGoals()).toEqual([]);
  });

  it("constructor throws when no chrome.storage.local available", () => {
    expect(() => new Storage()).toThrow(/chrome.storage.local/);
  });

  // -------------------------------------------------------------------- //
  // Profile (name + tone) for nudge personalisation.
  // -------------------------------------------------------------------- //

  it("getProfile returns defaults before anything is set", async () => {
    const p = await storage.getProfile();
    expect(p).toEqual({ name: "", tone: "gentle" });
  });

  it("setProfile round-trips name + tone", async () => {
    await storage.setProfile({ name: "Alex", tone: "direct" });
    const p = await storage.getProfile();
    expect(p.name).toBe("Alex");
    expect(p.tone).toBe("direct");
  });

  it("setProfile partial update preserves the other field", async () => {
    await storage.setProfile({ name: "Alex", tone: "dry_humor" });
    await storage.setProfile({ name: "Sam" }); // tone not touched
    const p = await storage.getProfile();
    expect(p.name).toBe("Sam");
    expect(p.tone).toBe("dry_humor");
  });

  it("setProfile rejects unknown tones, falls back to gentle", async () => {
    await storage.setProfile({ name: "Alex", tone: "shouty" });
    const p = await storage.getProfile();
    expect(p.tone).toBe("gentle");
  });

  it("setProfile trims and caps name at 40 chars", async () => {
    const long = "x".repeat(60);
    await storage.setProfile({ name: "  Alex  " });
    expect((await storage.getProfile()).name).toBe("Alex");
    await storage.setProfile({ name: long });
    expect((await storage.getProfile()).name).toBe("x".repeat(40));
  });

  it("setProfile coerces non-string name to empty", async () => {
    await storage.setProfile({ name: 123 });
    expect((await storage.getProfile()).name).toBe("");
  });

  it("getProfile heals a stored unknown tone", async () => {
    // Simulate an old/buggy build that wrote a bad value directly.
    await storage.set("profile", { name: "Alex", tone: "loud" });
    const p = await storage.getProfile();
    expect(p.tone).toBe("gentle");
  });
});
