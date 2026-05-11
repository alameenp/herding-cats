// Pure helpers for reading per-day per-category time accumulations out
// of chrome.storage.local. The writes happen in focus-tracker.endSession;
// this module is the read side that the options dashboard renders from.
//
// All functions take a `storage` (Storage wrapper) and an optional
// `deps.now` so tests can drive day rollover deterministically. No
// chrome.* access; the storage shim in tests is enough.

import { timeLogKey, todayKey } from "./focus-tracker.js";

// Empty bucket — frozen so callers can't accidentally mutate the shared
// reference and corrupt downstream reads.
export const EMPTY_BUCKET = Object.freeze({
  productive: 0,
  neutral: 0,
  unproductive: 0,
  essential: 0,
});

// Today's minutes per category. Missing keys (no browsing yet today) → all
// zeros so callers can render an empty-state without a null check.
export async function getTodayCategoryMinutes(storage, deps = {}) {
  const dateKey = todayKey((deps.now || Date.now)());
  const raw = (await storage.get(timeLogKey(dateKey))) || {};
  return _normalize(raw);
}

// Last `n` calendar days, OLDEST FIRST. Index 0 is the oldest day,
// index n-1 is today — matches reading direction (left → right) on the
// stacked bar chart. Days with no data appear as zero-buckets so the
// chart x-axis always has `n` slots.
export async function getLastNDaysCategoryMinutes(storage, n, deps = {}) {
  if (!Number.isInteger(n) || n < 1) return [];
  const now = (deps.now || Date.now)();
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const ts = now - i * 86_400_000;
    const dateKey = todayKey(ts);
    const raw = (await storage.get(timeLogKey(dateKey))) || {};
    out.push({ date: dateKey, ...EMPTY_BUCKET, ..._normalize(raw) });
  }
  return out;
}

// Sum across all buckets — used for the pie chart's center label.
export function totalMinutes(bucket) {
  return (
    Number(bucket.productive || 0) +
    Number(bucket.neutral || 0) +
    Number(bucket.unproductive || 0) +
    Number(bucket.essential || 0)
  );
}

// Empty-state predicates. Pulled out as helpers so the rendering code
// can stay declarative and the rules can be unit-tested without the DOM.
//
// "Empty" means the user has nothing to look at — show the placeholder
// text instead of (or alongside) a chart that's all zeros. Negative
// values would be a corruption case; treat them as "not real data" too.

export function shouldShowTodayEmpty(bucket) {
  if (!bucket || typeof bucket !== "object") return true;
  return totalMinutes(bucket) <= 0;
}

export function shouldShowPeriodEmpty(periodBuckets) {
  if (!Array.isArray(periodBuckets) || periodBuckets.length === 0) return true;
  return !periodBuckets.some((b) => totalMinutes(b) > 0);
}

function _normalize(raw) {
  // Coerce any field that might have been written as a string (legacy /
  // user-edited storage) into a number. Unknown fields pass through to
  // EMPTY_BUCKET — we don't drop them, but we don't surface them either.
  return {
    productive: Number(raw.productive || 0),
    neutral: Number(raw.neutral || 0),
    unproductive: Number(raw.unproductive || 0),
    essential: Number(raw.essential || 0),
  };
}
