// Global classification cache keyed by canonical URL. Distinct from the
// per-tab throttle in service_worker.js: the throttle prevents rapid-fire
// re-classification of the same (tab, url) within 30 s; this cache
// prevents re-classification of the same canonical URL across *any* tab
// within CLASSIFICATION_CACHE_TTL_MS.
//
// Storage key: "classification_cache". This key is the canonical name
// for the cache and is ALSO referenced (as the literal string and via
// `KEYS.CACHE`) by lib/storage.js's setGoals() and setSettings()
// invalidation paths. If you rename it here, rename it there too —
// they're kept in sync by hand to avoid a circular import.
//
// Storage shape:
//   { "<canonical-url>": { result: <PredictResponse>, ts: <ms-epoch> }, ... }
//
// Bound on memory growth: every write evicts entries older than the TTL
// before persisting, so the cache size is roughly proportional to the
// number of distinct URLs visited within one TTL window.

import { CLASSIFICATION_CACHE_TTL_MS } from "./config.js";

const CACHE_KEY = "classification_cache";

function _expired(entry, now) {
  return now - entry.ts > CLASSIFICATION_CACHE_TTL_MS;
}

export async function getCached(storage, canonicalUrl) {
  const cache = (await storage.get(CACHE_KEY)) || {};
  const entry = cache[canonicalUrl];
  if (!entry) return null;
  if (_expired(entry, Date.now())) return null;
  return entry.result;
}

export async function setCached(storage, canonicalUrl, result) {
  const cache = (await storage.get(CACHE_KEY)) || {};
  const now = Date.now();
  cache[canonicalUrl] = { result, ts: now };
  // Evict-on-write keeps the dict bounded without a separate sweep.
  for (const [url, entry] of Object.entries(cache)) {
    if (_expired(entry, now)) delete cache[url];
  }
  await storage.set(CACHE_KEY, cache);
}

export async function clearCache(storage) {
  await storage.set(CACHE_KEY, {});
}

// Read-only — for inspection / dev tooling. Tests use this to assert
// eviction without touching internals.
export async function _allEntries(storage) {
  return (await storage.get(CACHE_KEY)) || {};
}
