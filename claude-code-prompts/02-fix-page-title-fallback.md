# Fix #02 — Stop using `tab.url` as `page_title` fallback when storing events

## Step 0 — Verify pre-conditions

Before making changes, confirm:

- `extension/service_worker.js` exports a function called `handleTabUpdate` and contains a call to `storage.addEvent(...)` inside the successful-classification branch (around line 994 in the audited revision).
- `extension/lib/storage.js` exports a `Storage` class with an `addEvent` method.
- `extension/lib/config.js` exports `PAGE_TITLE_MAX_CHARS` (currently 80).
- `MAX_STORED_EVENTS` is exported from `extension/lib/config.js` (currently 200) and consumed by `extension/lib/storage.js`.

If `storage.addEvent` no longer takes a `page_title` field, STOP and report — the schema may have already changed.

## Problem statement

**Audit finding (Category 1, Critical, #2 in priority list):**

`extension/service_worker.js:994-1000` writes the page-classification event back to `chrome.storage.local`:

```js
await storage.addEvent({
  url: tab.url,
  page_title: tab.title || tab.url,
  classification: result.classification,
  reasoning: result.reason,
  timestamp: new Date().toISOString(),
});
```

When `tab.title` is empty (the title hasn't loaded yet, the page is mid-SPA-navigation, the page is a blob: or data: URL, or the page simply has no `<title>` element), the `||` fallback writes the FULL URL into the `page_title` field. URLs routinely exceed 500 characters (Google result links, OAuth callback URLs, Slack permalinks).

The stored event then ships in subsequent `/predict` calls via the `recent_events` array. `app/schemas.py:16` caps `RecentEvent.page_title` at 500 chars, so the backend rejects the entire request with 422. Every subsequent `/predict` whose recent_events window includes the corrupt entry fails, until the bad event rotates out of `MAX_STORED_EVENTS=200`. For a light user that can be days.

This is the bug that triggered the audit (per the handoff: "the user couldn't classify LinkedIn for hours").

## Fix

This PR has two layers:

1. **Fix the source** — don't write a URL into `page_title` at the call site.
2. **Sanitize on read** — already-corrupted entries in existing users' `chrome.storage.local` need to gracefully recover. We can't ask every user to clear their storage.

### File 1: `extension/service_worker.js`

**What to change:**

Around line 994-1000, replace the `addEvent` call with a version that constructs a safe `page_title` instead of falling back to the URL.

Specifically:

1. Define a helper near the top of `handleTabUpdate` (or as a module-private function above it):
   ```js
   function _safePageTitle(tab) {
     const raw = (tab.title || "").trim();
     if (raw.length > 0) return raw.slice(0, PAGE_TITLE_MAX_CHARS);
     // No title — fall back to hostname-only, NEVER full URL.
     try {
       return new URL(tab.url).hostname || "";
     } catch {
       return "";
     }
   }
   ```
2. Import `PAGE_TITLE_MAX_CHARS` from `./lib/config.js` if it isn't already imported in this file (it is — line 16 in audited revision).
3. Replace `page_title: tab.title || tab.url` with `page_title: _safePageTitle(tab)`.

**What NOT to change in this file:**

- The `setTabResult` call on lines 987-992. It uses `tab.title || ""` (empty fallback, NOT URL fallback) — already safe.
- The `setCached` call on line 993. Cached value is the LLM result, not user title text.
- The `buildRequestBody` function (lines 95-122). It already trims via `PAGE_TITLE_MAX_CHARS` for the outbound payload and is unaffected by this fix.
- Any other `addEvent` callers (search for them but the audit found only this one).

### File 2: `extension/lib/storage.js`

**What to change:**

The `addEvent` method (lines 131-138 in audited revision) should defensively sanitize on write so a future caller bug can't repeat this incident.

Replace the current body:

```js
async addEvent(event) {
  const events = await this.getEvents();
  events.push(event);
  while (events.length > MAX_EVENTS) events.shift();
  await this.set(KEYS.EVENTS, events);
  return events.length;
}
```

with a version that:

1. Calls a new private `_normalizeEvent(event)` helper that:
   - Returns `null` if `event` is not a plain object.
   - Coerces `url` to a string and truncates at 2048 chars.
   - Coerces `page_title` to a string and truncates at 500 chars. If after truncation it equals the full URL (suggesting the caller used a URL-as-title fallback we missed), replace with the hostname-only via `new URL(url).hostname` inside a try/catch.
   - Coerces `classification` to a string, uppercases, validates against `["PRODUCTIVE", "NEUTRAL", "UNPRODUCTIVE", "ESSENTIAL"]`. Returns `null` if unrecognised.
   - Coerces `reasoning` to a string and truncates at 500 chars, or `null`.
   - Coerces `timestamp` to a string; if the input isn't a string, set to `new Date().toISOString()`.
2. If `_normalizeEvent` returns `null`, log `console.warn("[herding-cats] addEvent dropped invalid event")` and return the current length without writing.
3. Otherwise push the normalised event and proceed with the existing FIFO eviction.

**Also add a read-side sanitizer.** Modify `getEvents` (line 127-129) so it filters already-corrupted entries from existing storage:

```js
async getEvents() {
  const raw = await this.get(KEYS.EVENTS, []);
  if (!Array.isArray(raw)) return [];
  const sanitized = raw
    .map((e) => _sanitizeStoredEvent(e))
    .filter((e) => e !== null);
  // If sanitisation dropped or modified anything, persist the cleaned array
  // so subsequent calls don't pay the cost.
  if (sanitized.length !== raw.length) {
    await this.set(KEYS.EVENTS, sanitized);
  }
  return sanitized;
}
```

`_sanitizeStoredEvent` is the same logic as `_normalizeEvent` but tolerant of the wider variety of corruptions already in users' storage (URL-as-title, missing timestamp, etc.). Where `_normalizeEvent` rejects (returns `null`), `_sanitizeStoredEvent` truncates and recovers.

**What NOT to change in this file:**

- The goal-storage methods (`getGoals`, `setGoals`, `updateGoal`, `markGoalCompleted`, `markGoalActive`, `deleteGoal`). Different consistency requirements; separate concern.
- The `setTabResult`, `getTabResult`, `clearTabResult` methods. Per-tab volatile cache; not the event log.
- The settings/profile/summary-quota methods.
- The `KEYS` constants or `DEFAULT_SETTINGS`.

### File 3: `extension/tests/storage.test.js` (or wherever existing Vitest specs for storage live)

Add tests covering both the write-side normalisation and the read-side sanitisation.

## Tests

Add the following test cases. Each describes the behavior to assert; do not write the test boilerplate beyond what existing storage tests in this codebase already use:

### Write-side (`addEvent`)
- Test that `addEvent({ url: "https://x.com/", page_title: "Y".repeat(700), ... })` persists a `page_title` of length 500 (truncated, not rejected).
- Test that `addEvent({ url: "https://x.com/very-long-path", page_title: "https://x.com/very-long-path", ... })` persists `page_title: "x.com"` (the hostname), not the URL.
- Test that `addEvent({ url: "not-a-url", page_title: "not-a-url", ... })` persists `page_title: ""` (empty when URL is unparseable).
- Test that `addEvent({ classification: "FOO", ... })` returns the unchanged length and does NOT add the event (rejected because classification is unknown).
- Test that a missing `timestamp` is replaced with the current ISO string rather than rejected.
- Test that `addEvent` with a fully valid event behaves exactly as before.

### Read-side (`getEvents`)
- Test that `getEvents` sanitizes pre-existing storage where a single event has `page_title` of length 700 — returns that event with `page_title` truncated to 500.
- Test that `getEvents` drops a pre-existing event whose `classification` is `"FOO"`.
- Test that `getEvents` writes the sanitized array back when sanitisation changed any entry.
- Test that `getEvents` on an empty array returns `[]` without writing.
- Test that `getEvents` on `null`/`undefined` storage returns `[]`.

### Cross-file (`handleTabUpdate` ↔ `addEvent`)
- Test that calling `handleTabUpdate` with `tab.title === ""` and `tab.url === "https://x.com/path"` results in `getEvents()` returning an event with `page_title === "x.com"` (the hostname).
- Test that calling `handleTabUpdate` with `tab.title === "Real Title"` results in `getEvents()` returning an event with `page_title === "Real Title"` (unchanged).

## Acceptance criteria

1. `extension/service_worker.js` no longer references `tab.url` inside `addEvent` arguments. Verify via `git grep "tab.url" extension/service_worker.js` — matches should NOT be inside the `addEvent` call.
2. `extension/lib/storage.js:addEvent` rejects events with invalid `classification` and truncates `page_title` over 500 chars.
3. `extension/lib/storage.js:getEvents` sanitizes pre-existing corrupted entries on read.
4. The sanitized array is persisted back so subsequent reads don't re-pay the cost.
5. All new Vitest specs pass.
6. The existing Vitest suite still passes without modification.
7. `addEvent` returning `null`-on-invalid logs a `console.warn` so silent drops are debuggable.
8. PR diff is under 300 lines total.

## Compatibility notes

This PR touches `chrome.storage.local` event shape. Backward compatibility guarantees:

1. **Existing valid events are preserved unchanged.** Read-side sanitisation only modifies entries that fail validation.
2. **Already-corrupted entries (URL-in-title) are recovered on first read** — they don't crash the extension; they get re-written with hostname-only titles.
3. **No destructive migration.** No bulk delete of historical data. The FIFO eviction at `MAX_STORED_EVENTS=200` continues to age out old data on its normal schedule.
4. **The event schema is unchanged** — same keys (`url`, `page_title`, `classification`, `reasoning`, `timestamp`). Only the field-level validation is new.

If any user reports lost events after this PR, the answer is "lost = removed because invalid; the previous behavior was to crash the backend with them instead." Document that trade-off in the PR description.

## Out of scope (do NOT touch in this PR)

- The concurrency race on `addEvent` (audit C7-1). That's a separate prompt #04 with a different fix shape (per-key promise chain). Don't add locking here.
- Schema unification (audit C2-1). Different prompt #05.
- Other `chrome.storage.local` writers (`setTabResult`, `setCached`, `setSettings`). Same root concern but different consistency requirements; one fix at a time.
- The `buildRequestBody` path. Already trims to `PAGE_TITLE_MAX_CHARS=80` before sending to backend; not affected by this change.
- The backend `RecentEvent` schema. Even after this PR ships, the backend still caps at 500 — that's the safety net.
- Any change to `MAX_STORED_EVENTS`.

## Do NOT auto-promote to production

Extension-side change. No backend deploy needed. Do NOT modify `scripts/deploy.sh` or push a new extension build automatically. After merge, the user manually packages and uploads the extension to the Chrome Web Store (or sideloads for the beta cohort). Document in the PR description.

## Time budget

This task is scoped for approximately **45 minutes** of focused work — most of it is the test cases. If you exceed **60 minutes** without finishing `extension/lib/storage.js`, stop and report status. Don't continue refactoring; the prompt is intentionally narrow.

## Deliverable

**Branch name:** `fix/event-page-title-fallback`

**PR description must include:**

1. Reference to audit findings C1-1 (call site) and C1-3 (storage validation).
2. A reproduction note: *"Before this PR, a navigation to a page with no `<title>` element while `recent_events` was non-empty caused all `/predict` calls including that event to 422 until the bad event rotated out."*
3. The compatibility note about already-corrupted entries being recovered on read.
4. Out-of-scope statement: *"Concurrency-race fix is deferred to a follow-up PR; this lands the data-shape fix only."*
5. A note that no Chrome Web Store push is included; user repackages manually.

**Estimated PR diff size:** 200-300 lines (heavy on tests).
