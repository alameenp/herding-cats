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

import { URL_CANONICAL_TRACKING_PARAMS, URL_LLM_ALLOWED_PARAMS } from "./config.js";

const TRACKING_PARAMS = new Set(
  URL_CANONICAL_TRACKING_PARAMS.map((p) => p.toLowerCase()),
);

const LLM_ALLOWED_PARAMS = new Set(
  URL_LLM_ALLOWED_PARAMS.map((p) => p.toLowerCase()),
);

// Number of path segments kept when shrinking a URL for the LLM. Two is
// enough to disambiguate sub-pages (e.g. `/jobs/view`, `/r/funny`) while
// killing long ticket slugs, hashed asset paths, and per-session tokens
// that have no classification signal.
const LLM_PATH_SEGMENTS = 2;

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

// Aggressively shrink a URL before sending it to the LLM:
//   - Keep hostname + first two path segments only.
//   - Drop the fragment.
//   - Drop every query param except a tiny allowlist (`q`, `v`, `id`,
//     `page`, `keywords`, `search`) so search-style URLs still carry the
//     query term but tracking junk doesn't blow the input tokens.
// The classification-cache keyer (`canonicalizeUrl` above) stays a
// separate, gentler transform — losing path depth in the cache key would
// collapse distinct pages, defeating the cache. Only the per-request
// payload to the model uses this trim.
export function trimForLLM(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return rawUrl;
  try {
    const u = new URL(rawUrl);
    u.hash = "";

    const segments = u.pathname.split("/").filter(Boolean).slice(0, LLM_PATH_SEGMENTS);
    u.pathname = segments.length === 0 ? "/" : "/" + segments.join("/");

    const kept = new URLSearchParams();
    for (const [k, v] of u.searchParams) {
      if (LLM_ALLOWED_PARAMS.has(k.toLowerCase())) {
        kept.append(k, v);
      }
    }
    u.search = kept.toString();
    return u.toString();
  } catch {
    return rawUrl;
  }
}
