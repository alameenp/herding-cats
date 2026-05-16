# Fix #05 — Unify the three different `page_title` length caps

## Step 0 — Verify pre-conditions

Before making changes, confirm:

- Fixes #02 (`fix/event-page-title-fallback`) and #04 (`fix/event-write-queue`) HAVE LANDED on `main`. The normalisation helpers from #02 are the place this fix tightens.
- `extension/lib/config.js` exports `PAGE_TITLE_MAX_CHARS` (currently 80).
- `app/schemas.py` has `RecentEvent.page_title: max_length=500` (around line 16) and `PredictRequest.page_title: max_length=200` (around line 48).
- The `_normalizeEvent` / `_sanitizeStoredEvent` helpers in `extension/lib/storage.js` use the 500-char cap (from fix #02).

If any pre-condition fails, STOP and report.

## Snapshot before editing

`app/schemas.py` is a shared contract surface. Before editing, run:

```
cp app/schemas.py /tmp/schemas.py.snapshot.txt
```

After finishing, diff against the snapshot and confirm:

- Only `page_title` max_length values changed.
- No new fields added or removed.
- No `field_validator` changes outside of what this prompt instructs.

## Problem statement

**Audit finding (Category 2, High, #5 in priority list):**

The same logical field `page_title` has three different caps:

| Location | Constant | Value | What it gates |
|---|---|---|---|
| `extension/lib/config.js:181` | `PAGE_TITLE_MAX_CHARS` | 80 | Outbound payload trim in `buildRequestBody` (live /predict request) |
| `app/schemas.py:48` | `PredictRequest.page_title max_length` | 200 | Backend Pydantic cap on the live request body |
| `app/schemas.py:16` | `RecentEvent.page_title max_length` | 500 | Backend Pydantic cap on stored events being replayed |

The 80 → 200 → 500 progression is logically backwards: the **same** title can appear as the live `page_title` (capped at 80 client-side, validated at ≤200) and as a `recent_events[].page_title` on the next request (validated at ≤500). There is no scenario where the stored title needs to be longer than the live one.

The cap split is what made fix #02 necessary: the client trimmed outbound to 80 but stored without trim, so corrupt entries up to 500+ chars sat in `chrome.storage.local` and only failed at backend validation.

This PR unifies the cap to **200 chars** across both backend fields and adds an explicit comment that 80 is the client's stricter sending-side trim.

## Fix

### File 1: `app/schemas.py`

**What to change:**

1. Change `RecentEvent.page_title` from `max_length=500` to `max_length=200`:

   ```python
   page_title: str = Field(..., max_length=200)
   ```

   Add a comment above the field: *"Cap matches `PredictRequest.page_title` since the same logical content flows through both. Client-side trim in `extension/lib/config.js:PAGE_TITLE_MAX_CHARS` is stricter (80) — the 200 cap here is the safety net, not the target."*

2. Confirm `PredictRequest.page_title` stays at `max_length=200`. Do not change.

3. Add a `field_validator` on `RecentEvent.page_title` that silently truncates rather than rejects (defense-in-depth for residual corruption from older clients):

   ```python
   @field_validator("page_title", mode="before")
   @classmethod
   def _trim_page_title(cls, v: object) -> object:
       if isinstance(v, str) and len(v) > 200:
           return v[:200]
       return v
   ```

   `mode="before"` runs the validator BEFORE max_length, so an over-cap title is truncated before validation, and the request succeeds.

**What NOT to change in this file:**

- `RecentEvent.url` (max_length=2048). Out of scope; URLs have their own cap rationale.
- `RecentEvent.reasoning` (max_length=500). Reasoning text — kept at 500 because it's LLM-generated.
- Any other model.
- The `PredictRequest._check_goal_lengths` validator. Different field.

### File 2: `extension/lib/storage.js`

**What to change:**

The `_normalizeEvent` / `_sanitizeStoredEvent` helpers from fix #02 currently truncate `page_title` at 500. Change both to truncate at 200 to match the new backend cap.

If the helpers reference a constant, update that constant. If they hardcode 500, change to 200. Add a comment:

```js
// Matches backend RecentEvent.page_title cap. Live-request trim is
// stricter (PAGE_TITLE_MAX_CHARS=80 in config.js); this 200-char cap
// is the storage safety net.
const STORED_PAGE_TITLE_MAX = 200;
```

**What NOT to change in this file:**

- `PAGE_TITLE_MAX_CHARS` itself (stays 80 in `extension/lib/config.js`).
- Any other field cap.
- The `_writeQueues` machinery from fix #04.

### File 3: `extension/lib/config.js`

**What to change:**

Update the comment block above `PAGE_TITLE_MAX_CHARS` (around line 178-181) to read:

```js
// Cap on page_title sent to the backend in the live /predict request.
// 80 chars covers every real-world page title we've seen — beyond
// that is auto-appended site name / breadcrumb tail the model doesn't
// need. Stored events use a 200-cap (matches backend RecentEvent
// schema), enforced in extension/lib/storage.js. Two different caps
// are intentional: outbound payload is aggressive; storage is the
// safety net.
```

**What NOT to change in this file:**

- The numeric value 80.
- Any other constant.

### File 4: Tests

Add coverage for the new behaviors.

## Tests

### `tests/test_schemas.py` (or equivalent)
- Test that `RecentEvent(url="https://x.com/", page_title="Y"*201, classification="PRODUCTIVE", timestamp=now)` succeeds and produces a model where `page_title` is exactly 200 chars (truncated by the validator).
- Test that `RecentEvent` with a 199-char `page_title` is accepted unchanged.
- Test that `PredictRequest` still rejects a `page_title` over 200 chars (its `max_length` is unchanged; the truncate validator is only on `RecentEvent`).

### `extension/tests/storage.test.js`
- Test that `addEvent({ page_title: "Y".repeat(250), ... })` persists a `page_title` of length 200 (was 500 in fix #02; this is the tightened cap).
- Test that already-corrupted entries with 500-char `page_title` get truncated to 200 on `getEvents()`.
- Test that valid 80-char titles pass through unchanged.

### Cross-system smoke
- Manually verify (or add an integration test if the harness supports it): post a `/predict` with a `recent_events` entry whose `page_title` is 199 chars — it should succeed. With 201 chars, it should succeed and the recorded value should be 200. With 500 chars, same.

## Acceptance criteria

1. `RecentEvent.page_title` max_length is 200 (changed from 500).
2. `RecentEvent` has a `field_validator` that truncates over-cap titles rather than rejecting them.
3. `PredictRequest.page_title` remains at 200 (unchanged).
4. `extension/lib/storage.js` uses 200 as the stored cap.
5. `extension/lib/config.js:PAGE_TITLE_MAX_CHARS` remains 80, with an updated comment.
6. Existing tests pass.
7. PR diff under 200 lines.

## Compatibility notes

This PR tightens both a backend schema and a storage validation. Pre-existing data and pre-existing clients are affected as follows:

- **Old extension build, new backend**: Old extensions store events with up to 500-char `page_title` and send them in `recent_events`. The new `RecentEvent` validator silently truncates to 200. No 422; users see no change.
- **New extension build, old backend**: New extensions trim to 200 on write. Old backend (max_length=500) accepts them. No issue.
- **Already-corrupted storage (pre-#02)**: First `getEvents` call after upgrade sanitises to ≤200.
- **No bulk migration.** Existing entries stay until they hit `MAX_STORED_EVENTS=200` FIFO eviction or until they're read.

If a user reports an old event suddenly displaying with a truncated title in the dashboard, the answer is "the previous longer title was an artifact of the storage bug; the truncated version is the safe replacement."

## Out of scope (do NOT touch in this PR)

- The `url` field cap.
- The `reasoning` field cap.
- The `nudge` field cap (handled in `app/model.py:84`).
- The 80-char client cap. Stays as the stricter outbound trim.
- Any other Pydantic model.
- Eval dataset.

## Do NOT auto-promote to production

Server-side schema change. Do NOT modify `scripts/deploy.sh`. After merge, re-deploy via the existing pipeline. Both backend and extension changes are in the same PR — the backend deploy and the extension repackage are still two separate human steps. Document both in the PR description.

## Time budget

Scoped for approximately **45 minutes** of focused work. If you exceed **60 minutes** without finishing both `app/schemas.py` and `extension/lib/storage.js`, stop and report.

## Deliverable

**Branch name:** `fix/page-title-cap-unify`

**PR description must include:**

1. Reference to audit finding C2-1 and the three cap-mismatch locations.
2. A "before / after" table showing the three caps:
   - Before: 80 / 200 / 500
   - After: 80 / 200 / 200
3. The compatibility note for old extensions and corrupted storage.
4. Explicit acknowledgement that this is two-component change (backend + extension) and that the user owns both deploys.

**Estimated PR diff size:** 100-180 lines.
