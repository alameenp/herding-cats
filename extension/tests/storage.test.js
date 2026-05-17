import { describe, it, expect, beforeEach, vi } from "vitest";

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

  it("addEvent persists is_distracting through the round-trip", async () => {
    await storage.addEvent({
      url: "u1",
      classification: "NEUTRAL",
      is_distracting: true,
    });
    const events = await storage.getEvents();
    expect(events[0].is_distracting).toBe(true);
  });

  it("getEvents defaults is_distracting=false on records that pre-date the field", async () => {
    // Simulate an old event written before is_distracting shipped:
    // bypass addEvent and write the raw event directly under KEYS.EVENTS.
    await storage.set("events", [
      {
        url: "u_old",
        classification: "UNPRODUCTIVE",
        // is_distracting field missing entirely
      },
    ]);
    const events = await storage.getEvents();
    expect(events[0].is_distracting).toBe(false);
    // Original fields are preserved.
    expect(events[0].url).toBe("u_old");
    expect(events[0].classification).toBe("UNPRODUCTIVE");
  });

  // -------------------------------------------------------------------- //
  // Event normalization on write — _normalizeEvent. Protects /predict
  // from 422s caused by oversized or URL-shaped page_titles in the
  // recent_events ring (see audit finding C1-3).
  // -------------------------------------------------------------------- //

  it("addEvent truncates page_title at 500 chars on write", async () => {
    const longTitle = "x".repeat(700);
    await storage.addEvent({
      url: "https://x.com/",
      page_title: longTitle,
      classification: "NEUTRAL",
    });
    const events = await storage.getEvents();
    expect(events[0].page_title).toHaveLength(500);
  });

  it("addEvent demotes page_title to hostname when it equals the url", async () => {
    await storage.addEvent({
      url: "https://example.com/article",
      page_title: "https://example.com/article",
      classification: "NEUTRAL",
    });
    const events = await storage.getEvents();
    expect(events[0].page_title).toBe("example.com");
  });

  it("addEvent demotes page_title to '' when url == page_title and url is unparseable", async () => {
    await storage.addEvent({
      url: "not a real url",
      page_title: "not a real url",
      classification: "NEUTRAL",
    });
    const events = await storage.getEvents();
    expect(events[0].page_title).toBe("");
  });

  it("addEvent drops events with unknown classification and warns", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await storage.addEvent({ url: "u1", classification: "NEUTRAL" });
    const lenBefore = (await storage.getEvents()).length;
    const lenAfter = await storage.addEvent({
      url: "u2",
      classification: "FOO",
    });
    expect(lenAfter).toBe(lenBefore);
    const events = await storage.getEvents();
    expect(events.find((e) => e.url === "u2")).toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("addEvent fills timestamp with current ISO string when missing", async () => {
    await storage.addEvent({
      url: "u1",
      classification: "NEUTRAL",
      // no timestamp
    });
    const events = await storage.getEvents();
    expect(typeof events[0].timestamp).toBe("string");
    expect(events[0].timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("addEvent round-trips a fully-valid event unchanged", async () => {
    const ts = "2026-05-17T10:00:00.000Z";
    await storage.addEvent({
      url: "https://example.com/x",
      page_title: "A real title",
      classification: "PRODUCTIVE",
      reasoning: "matches goal",
      timestamp: ts,
      is_distracting: false,
    });
    const events = await storage.getEvents();
    expect(events[0].url).toBe("https://example.com/x");
    expect(events[0].page_title).toBe("A real title");
    expect(events[0].classification).toBe("PRODUCTIVE");
    expect(events[0].reasoning).toBe("matches goal");
    expect(events[0].timestamp).toBe(ts);
    expect(events[0].is_distracting).toBe(false);
  });

  // -------------------------------------------------------------------- //
  // Event sanitization on read — _sanitizeStoredEvent. Recovers from
  // entries that were corrupted by pre-fix versions of the extension
  // (the URL-as-title bug) and drops events the backend would reject.
  // -------------------------------------------------------------------- //

  it("getEvents truncates a 700-char page_title stored from a pre-fix build", async () => {
    await storage.set("events", [
      {
        url: "https://x.com/",
        page_title: "x".repeat(700),
        classification: "NEUTRAL",
      },
    ]);
    const events = await storage.getEvents();
    expect(events[0].page_title).toHaveLength(500);
  });

  it("getEvents drops events with unrecognized classification", async () => {
    await storage.set("events", [
      { url: "u1", classification: "PRODUCTIVE" },
      { url: "u2", classification: "FOO" },
      { url: "u3", classification: "NEUTRAL" },
    ]);
    const events = await storage.getEvents();
    expect(events.map((e) => e.url)).toEqual(["u1", "u3"]);
  });

  it("getEvents writes the sanitized array back when sanitization changed an entry", async () => {
    await storage.set("events", [
      { url: "u1", classification: "neutral" }, // lowercase — gets normalized
    ]);
    // Spy set after seed so the seed write isn't counted.
    const spy = vi.spyOn(impl, "set");
    await storage.getEvents();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("getEvents on empty array returns [] without writing", async () => {
    await storage.set("events", []);
    const spy = vi.spyOn(impl, "set");
    const events = await storage.getEvents();
    expect(events).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("getEvents returns [] for missing storage", async () => {
    expect(await storage.getEvents()).toEqual([]);
  });

  it("getEvents returns [] when storage value is not an array", async () => {
    await storage.set("events", null);
    expect(await storage.getEvents()).toEqual([]);
    await storage.set("events", { not: "array" });
    expect(await storage.getEvents()).toEqual([]);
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

  it("setGoals throws on non-array input (was coerce-to-[] before goal-object PR)", async () => {
    // Strict-validation contract from the goals-with-dates PR — silent
    // coercion would now mask real shape bugs in the options page or the
    // extract-goals flow.
    await expect(storage.setGoals(undefined)).rejects.toThrow(/expected an array/);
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

  // -------------------------------------------------------------------- //
  // Classification-cache invalidation on goal / backend changes.
  // The cache lives under "classification_cache". setGoals always
  // wipes it; setSettings only wipes when backendUrl changes.
  // -------------------------------------------------------------------- //

  it("setGoals invalidates the classification cache", async () => {
    await storage.set("classification_cache", {
      "https://x.com/": { result: { classification: "PRODUCTIVE" }, ts: 1 },
    });
    await storage.setGoals([
      {
        id: "g1",
        text: "new goal",
        startDate: null,
        endDate: null,
        createdAt: "2026-05-12T00:00:00Z",
        completedAt: null,
      },
    ]);
    expect(await storage.get("classification_cache")).toEqual({});
  });

  it("setGoals tolerates an empty / missing cache", async () => {
    // No prior cache write — shouldn't throw, should still set goals.
    const g = {
      id: "g1",
      text: "g",
      startDate: null,
      endDate: null,
      createdAt: "2026-05-12T00:00:00Z",
      completedAt: null,
      workingUrl: null,
    };
    await storage.setGoals([g]);
    expect(await storage.getGoals()).toEqual([g]);
    expect(await storage.get("classification_cache")).toEqual({});
  });

  it("setSettings invalidates the cache when backendUrl changes", async () => {
    await storage.setSettings({ backendUrl: "http://localhost:8000" });
    await storage.set("classification_cache", {
      "https://x.com/": { result: { classification: "NEUTRAL" }, ts: 1 },
    });
    await storage.setSettings({ backendUrl: "https://prod.example/" });
    expect(await storage.get("classification_cache")).toEqual({});
  });

  it("setSettings preserves the cache when only non-URL fields change", async () => {
    await storage.setSettings({ backendUrl: "http://localhost:8000" });
    const cache = {
      "https://x.com/": { result: { classification: "NEUTRAL" }, ts: 1 },
    };
    await storage.set("classification_cache", cache);

    // Toggle nudge delivery — should not invalidate.
    await storage.setSettings({ nudgeDelivery: "in_page" });
    expect(await storage.get("classification_cache")).toEqual(cache);

    // BYO key change — should not invalidate.
    await storage.setSettings({ userApiKey: "sk-abc" });
    expect(await storage.get("classification_cache")).toEqual(cache);
  });

  it("setSettings doesn't invalidate when backendUrl is the same value", async () => {
    await storage.setSettings({ backendUrl: "http://localhost:8000" });
    const cache = {
      "https://x.com/": { result: { classification: "NEUTRAL" }, ts: 1 },
    };
    await storage.set("classification_cache", cache);
    await storage.setSettings({ backendUrl: "http://localhost:8000" }); // no-op
    expect(await storage.get("classification_cache")).toEqual(cache);
  });

  // -------------------------------------------------------------------- //
  // clearPendingNudge — closes the leak from PR #29 / #31 where nudges
  // dismissed via the X or by closing the tab left pending_nudge_<id>
  // entries forever.
  // -------------------------------------------------------------------- //

  it("clearPendingNudge removes the per-tab key", async () => {
    await storage.set("pending_nudge_42", { url: "https://x.com/" });
    await storage.clearPendingNudge(42);
    expect(await storage.get("pending_nudge_42")).toBeNull();
  });

  it("clearPendingNudge is a no-op for keys that don't exist", async () => {
    // Should not throw when nothing's there to remove.
    await storage.clearPendingNudge(999);
    expect(await storage.get("pending_nudge_999")).toBeNull();
  });

  it("clearPendingNudge only touches the targeted tab", async () => {
    await storage.set("pending_nudge_1", { url: "a" });
    await storage.set("pending_nudge_2", { url: "b" });
    await storage.clearPendingNudge(1);
    expect(await storage.get("pending_nudge_1")).toBeNull();
    expect(await storage.get("pending_nudge_2")).toEqual({ url: "b" });
  });

  // ------------------------------------------------------------------ //
  // Goal object model — migration from string[] + active filter +
  // CRUD helpers.
  // ------------------------------------------------------------------ //

  it("getGoals migrates legacy string[] to objects on first read and persists", async () => {
    // Simulate the pre-migration shape sitting in storage.
    await storage.set("goals", ["A", "B"]);
    const first = await storage.getGoals();
    expect(first).toHaveLength(2);
    expect(first[0].text).toBe("A");
    expect(first[1].text).toBe("B");
    expect(first[0].id).toBeTruthy();
    expect(first[0].createdAt).toBeTruthy();
    expect(first[0].completedAt).toBeNull();

    // The migrated shape was persisted — the second read returns the
    // exact same objects (same ids), so the migration is idempotent.
    const second = await storage.getGoals();
    expect(second.map((g) => g.id)).toEqual(first.map((g) => g.id));
    expect(second.map((g) => g.text)).toEqual(["A", "B"]);
  });

  it("setGoals rejects non-array, missing id, and missing/empty text", async () => {
    await expect(storage.setGoals("not an array")).rejects.toThrow(/expected an array/);
    await expect(storage.setGoals([{ text: "no id" }])).rejects.toThrow(/id must be a non-empty string/);
    await expect(storage.setGoals([{ id: "x", text: "" }])).rejects.toThrow(/text must be a non-empty string/);
    await expect(storage.setGoals([{ id: "x" }])).rejects.toThrow(/text must be a non-empty string/);
  });

  it("getActiveGoals filters: incomplete + within window", async () => {
    const today = "2026-05-12";
    await storage.setGoals([
      // active — no dates, no completion
      { id: "a", text: "ongoing", startDate: null, endDate: null, createdAt: "2026-05-01T00:00:00Z", completedAt: null },
      // not active — startDate in the future
      { id: "b", text: "future", startDate: "2026-05-20", endDate: null, createdAt: "2026-05-01T00:00:00Z", completedAt: null },
      // not active — endDate in the past
      { id: "c", text: "expired", startDate: null, endDate: "2026-05-10", createdAt: "2026-05-01T00:00:00Z", completedAt: null },
      // not active — completed
      { id: "d", text: "done", startDate: null, endDate: null, createdAt: "2026-05-01T00:00:00Z", completedAt: "2026-05-11T10:00:00Z" },
      // active — within window
      { id: "e", text: "in-window", startDate: "2026-05-10", endDate: "2026-05-20", createdAt: "2026-05-01T00:00:00Z", completedAt: null },
    ]);
    const active = await storage.getActiveGoals({ today });
    expect(active.map((g) => g.id).sort()).toEqual(["a", "e"]);
  });

  it("markGoalCompleted sets completedAt; markGoalActive clears it", async () => {
    await storage.setGoals([
      { id: "g1", text: "x", startDate: null, endDate: null, createdAt: "2026-05-01T00:00:00Z", completedAt: null },
    ]);
    await storage.markGoalCompleted("g1");
    let after = await storage.getGoals();
    expect(after[0].completedAt).toBeTruthy();

    await storage.markGoalActive("g1");
    after = await storage.getGoals();
    expect(after[0].completedAt).toBeNull();
  });

  it("updateGoal merges partial fields without dropping the others", async () => {
    await storage.setGoals([
      { id: "g1", text: "old", startDate: "2026-05-01", endDate: null, createdAt: "2026-05-01T00:00:00Z", completedAt: null },
    ]);
    await storage.updateGoal("g1", { text: "new", endDate: "2026-05-30" });
    const [g] = await storage.getGoals();
    expect(g.text).toBe("new");
    expect(g.endDate).toBe("2026-05-30");
    // Untouched fields survive the merge.
    expect(g.startDate).toBe("2026-05-01");
    expect(g.createdAt).toBe("2026-05-01T00:00:00Z");
    expect(g.completedAt).toBeNull();
  });

  it("deleteGoal removes only the matching goal and persists", async () => {
    await storage.setGoals([
      { id: "g1", text: "a", startDate: null, endDate: null, createdAt: "2026-05-01T00:00:00Z", completedAt: null },
      { id: "g2", text: "b", startDate: null, endDate: null, createdAt: "2026-05-01T00:00:00Z", completedAt: null },
    ]);
    await storage.deleteGoal("g1");
    const after = await storage.getGoals();
    expect(after.map((g) => g.id)).toEqual(["g2"]);
  });

  it("any goal write (mark/update/delete) re-invalidates the cache", async () => {
    // Regression — the cache must be wiped on every shape-changing write,
    // not just the original "save the textarea" path.
    await storage.setGoals([
      { id: "g1", text: "x", startDate: null, endDate: null, createdAt: "2026-05-01T00:00:00Z", completedAt: null },
    ]);
    await storage.set("classification_cache", { "u": { x: 1 } });
    await storage.markGoalCompleted("g1");
    expect(await storage.get("classification_cache")).toEqual({});
  });
});
