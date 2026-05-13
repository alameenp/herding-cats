import { beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_AI_QUOTA_PER_DAY,
  GlossaryStore,
  KEYS,
  MAX_ENTRIES,
  aiUsageKey,
} from "../lib/glossary.js";

// In-memory chrome.storage.local fake. Same shape as the other test
// files in this directory.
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

function _baseManualEntry(overrides = {}) {
  return {
    term: "FIR",
    definition: "Finite Impulse Response filter type.",
    example: "We used a 64-tap FIR filter.",
    synonyms: ["finite impulse response filter"],
    source_url: "https://example.com/dsp",
    source_title: "DSP basics",
    captured_at: "2026-05-11T10:00:00Z",
    source: "manual",
    manually_edited: false,
    ...overrides,
  };
}

const T_MAY_10_NOON = new Date("2026-05-10T12:00:00").getTime();
const T_MAY_11_NOON = new Date("2026-05-11T12:00:00").getTime();

// ---------------------------------------------------------------------------
// Entry CRUD
// ---------------------------------------------------------------------------

describe("GlossaryStore — entry CRUD", () => {
  let store;
  beforeEach(() => {
    store = new GlossaryStore(fakeChromeStorage());
  });

  it("saveEntry persists a manual entry and listEntries returns it", async () => {
    await store.saveEntry(_baseManualEntry());
    const all = await store.listEntries();
    expect(all).toHaveLength(1);
    expect(all[0].term).toBe("FIR");
    expect(all[0].source).toBe("manual");
    expect(all[0].synonyms).toEqual(["finite impulse response filter"]);
  });

  it("saveEntry accepts source='ai' and rejects unknown sources by coercing to manual", async () => {
    await store.saveEntry(_baseManualEntry({ source: "ai" }));
    expect((await store.getEntry("FIR")).source).toBe("ai");
    // Anything else collapses to "manual" — defensive against future
    // schema drift / hand-edited storage.
    await store.saveEntry(_baseManualEntry({ source: "bogus" }));
    expect((await store.getEntry("FIR")).source).toBe("manual");
  });

  it("term and definition are required; everything else has a default", async () => {
    await expect(store.saveEntry({})).rejects.toThrow();
    await expect(store.saveEntry({ term: "x" })).rejects.toThrow();
    await expect(
      store.saveEntry({ term: "x", definition: "" }),
    ).rejects.toThrow();
  });

  it("getEntry is case-insensitive", async () => {
    await store.saveEntry(_baseManualEntry({ term: "FIR" }));
    expect((await store.getEntry("fir")).term).toBe("FIR");
    expect((await store.getEntry("FIR")).term).toBe("FIR");
    expect((await store.getEntry("Fir")).term).toBe("FIR");
  });

  it("saveEntry overwrites by lowercased term — different casing collapses to one entry", async () => {
    await store.saveEntry(_baseManualEntry({ term: "FIR" }));
    await store.saveEntry(
      _baseManualEntry({ term: "fir", definition: "v2 definition" }),
    );
    const all = await store.listEntries();
    expect(all).toHaveLength(1);
    expect(all[0].definition).toBe("v2 definition");
  });

  it("deleteEntry removes by term, case-insensitive, no-ops for missing", async () => {
    await store.saveEntry(_baseManualEntry());
    await store.deleteEntry("fir");
    expect(await store.listEntries()).toEqual([]);
    // Second delete is a no-op, not a throw.
    await store.deleteEntry("nothing here");
  });

  it("updateEntry merges partial fields, preserves required fields, returns merged", async () => {
    await store.saveEntry(_baseManualEntry());
    const merged = await store.updateEntry("FIR", {
      example: "Updated example.",
      manually_edited: true,
    });
    expect(merged.example).toBe("Updated example.");
    expect(merged.manually_edited).toBe(true);
    // Required fields preserved.
    expect(merged.term).toBe("FIR");
    expect(merged.definition).toBe("Finite Impulse Response filter type.");
  });

  it("updateEntry on missing term returns null without writing", async () => {
    const r = await store.updateEntry("not-here", { example: "x" });
    expect(r).toBeNull();
    expect(await store.listEntries()).toEqual([]);
  });

  it("getAllTermsForMatching returns a Set of lowercased terms", async () => {
    await store.saveEntry(_baseManualEntry({ term: "FIR" }));
    await store.saveEntry(_baseManualEntry({ term: "FFT", definition: "fft def" }));
    const set = await store.getAllTermsForMatching();
    expect(set).toBeInstanceOf(Set);
    expect(set.has("fir")).toBe(true);
    expect(set.has("fft")).toBe(true);
    expect(set.size).toBe(2);
  });

  it("listEntries sorts newest first by captured_at", async () => {
    await store.saveEntry(
      _baseManualEntry({ term: "OLD", captured_at: "2026-05-01T00:00:00Z" }),
    );
    await store.saveEntry(
      _baseManualEntry({ term: "NEW", captured_at: "2026-05-11T00:00:00Z" }),
    );
    const all = await store.listEntries();
    expect(all.map((e) => e.term)).toEqual(["NEW", "OLD"]);
  });
});

// ---------------------------------------------------------------------------
// LRU eviction at MAX_ENTRIES
// ---------------------------------------------------------------------------

describe("GlossaryStore — LRU eviction", () => {
  it("trims oldest captured_at first when over the cap", async () => {
    // Drop the cap into a tunable for the test — re-import would
    // require code surgery; cheaper to seed N+1 entries and lean on the
    // module's own MAX_ENTRIES check via a small surface-area trick:
    // we directly write a dense map, then saveEntry triggers prune.
    const impl = fakeChromeStorage();
    const store = new GlossaryStore(impl);

    // Pre-seed MAX_ENTRIES entries with monotonic timestamps; the
    // oldest one should get evicted when we save the (cap+1)th.
    const seeded = {};
    for (let i = 0; i < MAX_ENTRIES; i++) {
      const term = `t${i}`;
      seeded[term.toLowerCase()] = {
        term,
        definition: "d",
        example: null,
        synonyms: [],
        source_url: "",
        source_title: "",
        captured_at: new Date(2026, 0, 1, 0, 0, i).toISOString(),
        source: "manual",
        manually_edited: false,
      };
    }
    await impl.set({ [KEYS.ENTRIES]: seeded });

    // Add one new entry — newer timestamp.
    await store.saveEntry({
      term: "newest",
      definition: "fresh",
      captured_at: new Date(2030, 0, 1).toISOString(),
    });

    const all = await store.listEntries();
    expect(all.length).toBe(MAX_ENTRIES);
    // The oldest (t0) is gone, the newest survives.
    expect(all.find((e) => e.term === "t0")).toBeUndefined();
    expect(all.find((e) => e.term === "newest")).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// AI quota
// ---------------------------------------------------------------------------

describe("GlossaryStore — AI quota", () => {
  let store;
  let impl;
  beforeEach(() => {
    impl = fakeChromeStorage();
    store = new GlossaryStore(impl);
  });

  it("default free-tier limit and used=0 on a fresh day", async () => {
    const q = await store.getAiQuotaState({ now: () => T_MAY_10_NOON });
    expect(q.isPaid).toBe(false);
    expect(q.limit).toBe(DEFAULT_AI_QUOTA_PER_DAY);
    expect(q.used).toBe(0);
    expect(q.remaining).toBe(DEFAULT_AI_QUOTA_PER_DAY);
    expect(await store.canGenerateWithAi({ now: () => T_MAY_10_NOON })).toBe(true);
  });

  it("paid users have null limit and unlimited remaining", async () => {
    await impl.set({ settings: { isPaid: true } });
    const q = await store.getAiQuotaState({ now: () => T_MAY_10_NOON });
    expect(q.isPaid).toBe(true);
    expect(q.limit).toBeNull();
    expect(q.remaining).toBeNull();
    expect(await store.canGenerateWithAi({ now: () => T_MAY_10_NOON })).toBe(true);
  });

  it("increments are tracked per local-time day; rollover resets the counter", async () => {
    for (let i = 0; i < DEFAULT_AI_QUOTA_PER_DAY; i++) {
      await store.incrementAiUsage({ now: () => T_MAY_10_NOON });
    }
    const q10 = await store.getAiQuotaState({ now: () => T_MAY_10_NOON });
    expect(q10.used).toBe(DEFAULT_AI_QUOTA_PER_DAY);
    expect(q10.remaining).toBe(0);
    expect(await store.canGenerateWithAi({ now: () => T_MAY_10_NOON })).toBe(false);

    // The next local day reads from a different storage key, so the
    // counter is implicitly 0.
    const q11 = await store.getAiQuotaState({ now: () => T_MAY_11_NOON });
    expect(q11.used).toBe(0);
    expect(q11.remaining).toBe(DEFAULT_AI_QUOTA_PER_DAY);
    expect(await store.canGenerateWithAi({ now: () => T_MAY_11_NOON })).toBe(true);
    // Yesterday's counter is still on disk — not touched, just unread.
    expect(await impl.get(aiUsageKey("2026-05-10"))).toEqual({
      [aiUsageKey("2026-05-10")]: DEFAULT_AI_QUOTA_PER_DAY,
    });
  });

  it("settings.glossaryAiQuotaPerDay overrides the default", async () => {
    await impl.set({ settings: { glossaryAiQuotaPerDay: 2 } });
    expect(
      (await store.getAiQuotaState({ now: () => T_MAY_10_NOON })).limit,
    ).toBe(2);
    await store.incrementAiUsage({ now: () => T_MAY_10_NOON });
    await store.incrementAiUsage({ now: () => T_MAY_10_NOON });
    expect(await store.canGenerateWithAi({ now: () => T_MAY_10_NOON })).toBe(false);
  });
});
