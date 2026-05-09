import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";

import {
  _allEntries,
  clearCache,
  getCached,
  setCached,
} from "../lib/classification-cache.js";
import { CLASSIFICATION_CACHE_TTL_MS } from "../lib/config.js";
import { Storage } from "../lib/storage.js";

// Same fake-chrome-storage helper as the storage tests use. Inlining here
// to keep the test file self-contained.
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

const RESULT = {
  classification: "PRODUCTIVE",
  matched_goal: "g",
  confidence: 0.9,
  reason: "r",
  prompt_version: "v2",
};

describe("classification-cache", () => {
  let storage;
  beforeEach(() => {
    storage = new Storage(fakeChromeStorage());
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-04T10:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("cache miss returns null", async () => {
    expect(await getCached(storage, "https://x.com/")).toBeNull();
  });

  it("cache hit returns the stored result", async () => {
    await setCached(storage, "https://x.com/", RESULT);
    expect(await getCached(storage, "https://x.com/")).toEqual(RESULT);
  });

  it("entries past the TTL return null", async () => {
    await setCached(storage, "https://x.com/", RESULT);
    vi.advanceTimersByTime(CLASSIFICATION_CACHE_TTL_MS + 1);
    expect(await getCached(storage, "https://x.com/")).toBeNull();
  });

  it("entries inside the TTL still hit", async () => {
    await setCached(storage, "https://x.com/", RESULT);
    vi.advanceTimersByTime(CLASSIFICATION_CACHE_TTL_MS - 1);
    expect(await getCached(storage, "https://x.com/")).toEqual(RESULT);
  });

  it("setCached evicts expired entries from other URLs", async () => {
    await setCached(storage, "https://old.com/", RESULT);
    // Roll clock past TTL — old entry is now stale.
    vi.advanceTimersByTime(CLASSIFICATION_CACHE_TTL_MS + 1);
    await setCached(storage, "https://new.com/", RESULT);

    const entries = await _allEntries(storage);
    expect(entries["https://new.com/"]).toBeDefined();
    expect(entries["https://old.com/"]).toBeUndefined();
  });

  it("setCached overwrites an existing entry for the same URL", async () => {
    await setCached(storage, "https://x.com/", RESULT);
    const RESULT2 = { ...RESULT, classification: "NEUTRAL" };
    await setCached(storage, "https://x.com/", RESULT2);
    expect(await getCached(storage, "https://x.com/")).toEqual(RESULT2);
  });

  it("clearCache empties everything", async () => {
    await setCached(storage, "https://a.com/", RESULT);
    await setCached(storage, "https://b.com/", RESULT);
    await clearCache(storage);
    expect(await getCached(storage, "https://a.com/")).toBeNull();
    expect(await getCached(storage, "https://b.com/")).toBeNull();
  });

  it("two distinct URLs each get their own entry", async () => {
    const A = { ...RESULT, reason: "A" };
    const B = { ...RESULT, reason: "B" };
    await setCached(storage, "https://a.com/", A);
    await setCached(storage, "https://b.com/", B);
    expect(await getCached(storage, "https://a.com/")).toEqual(A);
    expect(await getCached(storage, "https://b.com/")).toEqual(B);
  });
});
