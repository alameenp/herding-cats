// Canonicalize a URL so that variants which describe the same page collapse
// to one cache key. Drops:
//   - The fragment (`#section`) — fragments are anchor positions, never
//     identity.
//   - Tracking / per-session params from URL_CANONICAL_TRACKING_PARAMS.
// Keeps semantic params (`q=`, `v=`, `id=`, `page=` etc.) so that two
// different YouTube videos / two different search queries stay distinct.
//
// On a malformed URL, returns the input unchanged. The classifier still
// works on the literal URL — canonicalization is a cache-key optimisation,
// not a correctness boundary.

import { URL_CANONICAL_TRACKING_PARAMS } from "./config.js";

const TRACKING_PARAMS = new Set(
  URL_CANONICAL_TRACKING_PARAMS.map((p) => p.toLowerCase()),
);

export function canonicalizeUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return rawUrl;
  try {
    const u = new URL(rawUrl);
    u.hash = "";

    const kept = new URLSearchParams();
    for (const [k, v] of u.searchParams) {
      if (!TRACKING_PARAMS.has(k.toLowerCase())) {
        kept.append(k, v);
      }
    }
    u.search = kept.toString();
    return u.toString();
  } catch {
    return rawUrl;
  }
}
