// Single source of truth for every URL, magic number, and tunable in the
// Chrome extension. Never hardcode in another file — if you find yourself
// adding a literal somewhere else under extension/, move it here first.
//
// The runtime override path is the options page (Settings tab → Backend
// URL / X-User-API-Key), which writes into chrome.storage.local. Constants
// in this file are the *defaults* for anything the user can override and
// the *only* values for anything they can't (timeouts, throttle window,
// denylists). The backend mirror of any cross-process constant
// (BYO_KEY_HEADER) is in app/config.py — keep them in sync by hand for now;
// a build-time check is a future PR.

// ---------------------------------------------------------------------------
// Backend URLs
// ---------------------------------------------------------------------------

// Production deployment. Cloud Run assigns the URL on first deploy and
// it stays stable for the lifetime of the service. Update this constant
// (and bump the date below) any time the service is renamed or migrated
// to a new region/project.
//
// Last verified: 2026-05-09 — smoke_test.sh against this URL hit /health,
// /predict, /metrics all 200.
export const BACKEND_URL_PROD =
  "https://herding-cats-api-llm7s7oyra-uc.a.run.app";

// Local FastAPI when running the backend on your laptop.
export const BACKEND_URL_LOCAL = "http://localhost:8000";

// What the API client falls back to when the user hasn't set a custom URL.
export const DEFAULT_BACKEND_URL = BACKEND_URL_PROD;

// ---------------------------------------------------------------------------
// Networking
// ---------------------------------------------------------------------------

// AbortController deadline for any single backend request. Generous so
// cold-start Cloud Run revisions (~3-5 s) and slow LLM calls don't cause
// false failures, but tight enough that a hung server doesn't lock the
// service worker forever.
export const REQUEST_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Service worker throttle
// ---------------------------------------------------------------------------

// How long to skip re-classifying the same (tab, URL) pair after a
// successful predict. Stops one tab from re-spamming /predict on every
// SPA route change.
export const THROTTLE_WINDOW_MS = 30_000;

// Debounce window for chrome.tabs.onUpdated. SPAs (LinkedIn, Instagram,
// Twitter) fire onUpdated multiple times per page load with subtly
// different URLs — each canonicalises differently and misses the cache,
// producing several /predict calls per real page open. We wait this
// long after the most recent fire before running handleTabUpdate; if
// another onUpdated for the same tab arrives within the window, the
// timer resets so only the final state is classified.
// Previously 3_000 → 1_500 → 500 (May 18 demo). 500 ms is the floor
// for SPA debouncing: shorter and LinkedIn/Twitter route shuffles
// re-fire /predict; longer and demo navigation feels sluggish. DEMO-
// WEEK: revert to 1_500 post-demo (or 3_000 if SPA re-classifies
// become annoying again).
export const TAB_UPDATE_DEBOUNCE_MS = 500;

// Threshold (seconds) before chrome.idle reports the user as idle.
// Used both as the queryState window and the setDetectionInterval.
// 5 minutes catches "stepped away from desk" without firing on the
// micro-pauses every typist takes between sentences.
export const IDLE_THRESHOLD_S = 5 * 60;

// ---------------------------------------------------------------------------
// Focus tracking — positive reinforcement + break suggestions
// ---------------------------------------------------------------------------

// Minutes of accumulated active dwell on a single PRODUCTIVE goal in one
// day before the celebration toast fires. 25 min is a Pomodoro; long
// enough to feel earned, short enough that most users hit it daily.
export const FOCUS_CELEBRATION_THRESHOLD_MIN = 25;

// Minutes before the break-suggestion toast fires for the same goal.
// Roughly 2x the celebration mark — far enough out that the two don't
// fire together; close enough that an over-focused user gets a nudge to
// rest before the long-hours fatigue sets in.
export const FOCUS_BREAK_SUGGESTION_MIN = 60;

// Rotated deterministically by day-of-year, so all users get the same
// suggestion on the same calendar day (debuggable, predictable). No
// multi-armed bandit — the data is too thin to learn from.
export const BREAK_SUGGESTIONS = [
  "Walk for 5 min",
  "20-20-20 eye rule",
  "Hydrate",
  "Stretch",
];

// Cap on how many recent client-side events the service worker ships in
// each /predict request body. Backend pydantic schema also caps at 20;
// keep this ≤ that.
export const RECENT_EVENTS_FOR_REQUEST = 5;

// ---------------------------------------------------------------------------
// Classification cache
// ---------------------------------------------------------------------------

// How long a classification stays valid for a given canonical URL.
// Within this window, repeat visits don't hit the backend at all. After
// it expires, the next visit re-classifies. 30 minutes balances "free"
// (no quota burn while bouncing between tabs) against "stale" (the goal
// list a user set this morning is probably still valid at lunch).
export const CLASSIFICATION_CACHE_TTL_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Nudge notifications
// ---------------------------------------------------------------------------

// Delay between an UNPRODUCTIVE classification landing and the OS
// notification firing. The window gives the user a chance to leave the
// page on their own — many drift moments are quick "oh shoot, wrong tab"
// corrections that don't need a nudge.
// Previously 5_000 → 2_000 → 500 (May 18 demo). Navigation-to-overlay
// total budget at 500 ms is roughly: 500 ms tab debounce + ~1 s LLM
// call (cached) + 500 ms nudge delay ≈ 2 s end-to-end. DEMO-WEEK:
// revert to 2_000 post-demo so users get a real grace window to
// course-correct before the overlay interrupts.
export const NUDGE_DELAY_MS = 500;

// Per-domain rate limit on nudges. DEMO-WEEK: 30 s instead of 1 hr so
// the presenter can re-demo the overlay on the same site without
// waiting between takes. Revert to 60 * 60 * 1000 post-demo —
// otherwise real users get nudged every 30 s on Twitter, which is
// hostile UX.
export const NUDGE_THROTTLE_MS = 30 * 1000;

// Where the nudge surfaces:
//   "os"       — chrome.notifications only (relies on the OS allowing them)
//   "in_page"  — content-script-injected banner inside the page only
//   "both"     — fire both. The OS one survives if the user tabs away;
//                the in-page banner is the loud version while they're
//                still on the page.
//
// OS notifications were retired from the options UI in chore/options-
// ui-cleanup — they depend on per-OS notification permissions that
// the user has to configure outside Chrome, and the in-page banner is
// the only delivery that worked reliably everywhere. The code paths
// for "os" and "both" stay in lib/nudge.js so a power user who flips
// the value via storage manipulation keeps the old behavior.
// In-page is now the canonical default.
export const NUDGE_DELIVERY_DEFAULT = "in_page";
export const NUDGE_DELIVERY_OPTIONS = ["os", "in_page", "both"];

// How long the in-page banner stays visible if the user doesn't dismiss
// it. We want "loud and unmissable", so the default is generous. Set to
// 0 to disable the auto-fade (banner persists until clicked).
export const IN_PAGE_BANNER_LINGER_MS = 30_000;

// Default countdown for the new overlay nudge. 7 seconds is the sweet
// spot: long enough for the user to read the message + see the video,
// short enough that they don't feel held hostage. Read by lib/nudge.js
// when injecting the overlay.
export const NUDGE_OVERLAY_COUNTDOWN_SECONDS = 7;

// Kill switch for the new blur-overlay nudge. When `false` (default),
// the in-page surface renders the new overlay (cats-herded video,
// countdown, intervene button). When `true`, lib/nudge.js falls back
// to the original banner code path (nudge_banner.js / nudge_banner.css).
// Flip to `true` if the overlay misbehaves in production; the old
// banner code stays dormant but reachable for exactly this rollback.
export const NUDGE_USE_LEGACY_BANNER = false;

// Query parameters stripped during URL canonicalization. These are
// tracking / per-session / view-state params that don't change what the
// page is *about*. Semantic params like `q=` (search), `v=` (YouTube
// video id), `id=`, `page=` are intentionally NOT here — those make
// example.com/x?id=1 and example.com/x?id=2 different pages.
export const URL_CANONICAL_TRACKING_PARAMS = [
  // YouTube position / playlist / autoplay metadata
  "t", "list", "index", "feature", "ab_channel", "si", "pp",
  // UTM analytics
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
  // Click identifiers
  "fbclid", "gclid", "msclkid", "yclid", "twclid",
  // Generic referer markers
  "ref", "ref_src", "ref_url", "source",
];

// Query params kept in the URL when it is shrunk for the LLM payload
// (see trimForLLM in lib/url-canonical.js). This is a tighter list than
// the canonicalisation pass above: it's an allowlist, not a denylist,
// because the LLM doesn't need most of what canonicalize keeps. `q`
// covers Google/Bing/DuckDuckGo searches; `v` covers YouTube videos;
// `id`, `page`, `keywords`, `search` cover the other common cases.
export const URL_LLM_ALLOWED_PARAMS = [
  "q", "v", "id", "page", "keywords", "search",
];

// Cap on page_title sent to the backend. The full title is preserved
// locally in chrome.storage.local for event-log purposes; this is only
// the payload trim. 80 chars covers every real-world page title we've
// seen — beyond that is auto-appended site name / breadcrumb tail
// the model doesn't need.
export const PAGE_TITLE_MAX_CHARS = 80;

// ---------------------------------------------------------------------------
// Daily summary
// ---------------------------------------------------------------------------

// Free-tier cap on how many times /summary may be called per local day,
// counting manual button clicks only (auto-fire has its own slot). Bump
// for paid tiers in a follow-up. Sized at 2 so a user who hits "summarize"
// at 4 PM still has a slot left for an end-of-day re-run.
export const SUMMARY_QUOTA_PER_DAY = 2;

// HH:MM (local) the auto-summary alarm fires at when the user hasn't
// manually summarized yet today. User-overridable via settings.
// 20:00 = 8 PM, the original "end of workday" default.
export const AUTO_SUMMARY_DEFAULT_TIME = "20:00";

// ---------------------------------------------------------------------------
// Storage caps
// ---------------------------------------------------------------------------

// Hard cap on the chrome.storage.local events array. Oldest entries are
// evicted FIFO so the array never grows unbounded.
export const MAX_STORED_EVENTS = 200;

// ---------------------------------------------------------------------------
// URL classification rules
// ---------------------------------------------------------------------------

// Schemes the extension should never try to classify. Browser-internal
// pages and local files don't have user-meaningful "topics" and shouldn't
// burn quota.
export const SCHEME_DENYLIST = [
  "chrome://",
  "chrome-extension://",
  "edge://",
  "about:",
  "file://",
  "view-source:",
  "devtools://",
];

// Hosts to skip even when the scheme is http(s). The Chrome Web Store is
// here because clicking around it shouldn't hit our backend.
// (Previously contained "newtab" — removed because the chrome:// scheme
// filter already catches it.)
export const HOST_DENYLIST = [
  "chrome.google.com",
  "chromewebstore.google.com",
];

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

// Badge shown on the toolbar icon when the user has no goals set so the
// extension can't classify anything. Matches the brand accent so the
// badge doesn't look like an error state. KEEP IN SYNC with
// --brand-accent in extension/styles/brand.css — this hex literal is
// the one place outside brand.css where a brand color is hardcoded
// because chrome.action.setBadgeBackgroundColor takes a string, not a
// CSS variable.
export const BADGE_COLOR_NEEDS_GOAL = "#F5B841";
export const BADGE_TEXT_NEEDS_GOAL = "!";

// ---------------------------------------------------------------------------
// Cross-process constants
// ---------------------------------------------------------------------------

// Header that flags BYO-key requests. MUST match settings.BYO_KEY_HEADER
// on the backend (app/config.py). Out-of-sync values silently route
// users into the rate-limited free tier.
export const BYO_KEY_HEADER = "X-User-API-Key";
