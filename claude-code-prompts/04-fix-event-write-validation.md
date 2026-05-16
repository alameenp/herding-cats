# Fix #04 — Serialize writes to the events array and validate at the boundary

## Step 0 — Verify pre-conditions

Before making changes, confirm:

- Fix #02 (`fix/event-page-title-fallback`) HAS LANDED on `main`. This PR builds on the per-event normalisation introduced there. If #02 is not merged, STOP and report — work that prompt first.
- `extension/lib/storage.js` has the `_normalizeEvent` / `_sanitizeStoredEvent` helpers from #02.
- `extension/lib/storage.js` exports the `Storage` class with `addEvent`, `getEvents`.
- `extension/service_worker.js` calls `storage.addEvent` exactly once (in `handleTabUpdate`).

If any of the above pre-conditions fail, STOP — do not recreate prior work, just report the divergence.

## Problem statement

**Audit finding (Category 7, High, #4 in priority list):**

`extension/lib/storage.js:131-138` performs the events read-modify-write pattern without serialisation:

```js
async addEvent(event) {
  const events = await this.getEvents();  // ← read
  events.push(event);                      // ← modify
  while (events.length > MAX_EVENTS) events.shift();
  await this.set(KEYS.EVENTS, events);     // ← write
  return events.length;
}
```

`addEvent` is called from `service_worker.handleTabUpdate` on every successful classification. Triggers that produce concurrent calls:

- Two tabs simultaneously finishing classify (rare but real on multi-tab workflows).
- The user opens a window with many pre-loaded pinned tabs — each fires `chrome.tabs.onUpdated:complete` near-simultaneously.
- A tab updates while a previous classification's `addEvent` await is still pending (the JS-event-loop is single-threaded but `await` yields).

The failure mode is **lost events**: read A and B see the same starting array, both append their event, both write back, only the last write wins. From the user's perspective, events silently disappear — affecting daily-summary completeness, recent_events context for /predict, and any analytics.

This is the most impactful slice of audit finding C7-1 (which also covers `setTabResult`, `setCached`, `recordNudge`, focus-tracker writes, and others). Per the audit's project-shaped flag, **this PR fixes ONLY the events path**. The broader serialisation primitive is a post-demo design decision.

## Fix

Add a per-key write queue to the `Storage` class — every mutation that needs read-modify-write semantics goes through it. Use it for `addEvent` only in this PR.

### File 1: `extension/lib/storage.js`

**What to change:**

1. Add a module-level Map for per-key promise chains. Place near the top of the file, after the `KEYS` export:

   ```js
   // Per-key write queue. Each chrome.storage.local key gets a serialised
   // tail-promise; awaiting it before reading guarantees the previous
   // mutation has committed. Keyed by the actual storage key (KEYS.EVENTS,
   // etc.) so writes to unrelated keys don't block each other.
   const _writeQueues = new Map();

   function _enqueueWrite(storageKey, task) {
     const tail = _writeQueues.get(storageKey) || Promise.resolve();
     const next = tail.then(() => task()).catch((err) => {
       console.warn(`[herding-cats] storage write failed for ${storageKey}`, err);
     });
     _writeQueues.set(storageKey, next);
     next.finally(() => {
       if (_writeQueues.get(storageKey) === next) {
         _writeQueues.delete(storageKey);
       }
     });
     return next;
   }
   ```

2. Refactor `addEvent` (around line 131-138) to route through the queue:

   ```js
   async addEvent(event) {
     return _enqueueWrite(KEYS.EVENTS, async () => {
       const normalised = _normalizeEvent(event);
       if (!normalised) {
         console.warn("[herding-cats] addEvent dropped invalid event");
         const current = await this.getEvents();
         return current.length;
       }
       const events = await this.getEvents();
       events.push(normalised);
       while (events.length > MAX_EVENTS) events.shift();
       await this.set(KEYS.EVENTS, events);
       return events.length;
     });
   }
   ```

   The `getEvents` call inside the queued task already sanitizes on read (from fix #02), so the inside of the queue gets a clean array even if the caller's `event` was the first sanitised value.

3. Export `_writeQueues` and `_enqueueWrite` if they're needed by tests; otherwise leave private.

**What NOT to change in this file:**

- `setTabResult`, `setCached`, `setSettings`, `recordNudge`, `saveEntry`. They have the same race but different consistency needs. Audit C7-1 calls these out — they go in a separate prompt.
- The read methods (`getEvents`, `getGoals`, `getSettings`). Reads don't need queueing as long as writes are serialised.
- The `KEYS` constants.
- The goal-storage methods (different consistency rules).

### File 2: `extension/service_worker.js`

**What to change:**

Nothing. `addEvent` is awaited at the call site (line 994); the new behaviour is identical from the caller's perspective — the returned promise just resolves after the previous writer finishes.

**Verify** there are no places calling `storage.addEvent` without awaiting. Search with `git grep -n "addEvent" extension/`. Every match should be inside an `await` or returned to a caller that awaits.

### File 3: `extension/tests/storage.test.js`

Add the serialisation tests.

## Tests

Add these test cases:

### Concurrent-write tests
- Test that calling `addEvent` 10 times concurrently (kicked off without awaiting individually, then awaited as a group via `Promise.all`) results in `getEvents()` containing exactly 10 events with no duplicates and no losses.
- Test that calling `addEvent` 10 times concurrently AND adjusting `MAX_EVENTS=5` (or mocking the constant) results in `getEvents()` containing the 5 most recent events in insertion order — i.e. the FIFO eviction respects the serialised insertion order.
- Test that throwing inside the inner write task (simulate by mocking `chrome.storage.local.set` to reject once, then succeed) does NOT block subsequent `addEvent` calls — the queue recovers.
- Test that a `console.warn` is emitted when the inner task rejects.

### Queue-isolation tests
- Test that writes to two different storage keys do NOT serialise against each other. (Pseudocode: hold `_enqueueWrite(K1, slowTask)` open, fire `_enqueueWrite(K2, fastTask)`, assert fastTask resolves before slowTask.)

### Boundary tests
- Test that `_enqueueWrite` returns a promise that resolves with the inner task's resolved value.
- Test that `_enqueueWrite` does NOT propagate the inner rejection to the awaiting caller (rejections are logged + swallowed inside the chain so a single bad write doesn't poison the rest).

### Regression tests (carry-over from #02)
- The existing event-shape tests from #02 still pass — `addEvent` rejecting invalid `classification`, truncating long `page_title`, etc.

## Acceptance criteria

1. `_writeQueues` Map is the only new module-level mutable state in `storage.js`.
2. `addEvent` is the only method routed through `_enqueueWrite` in this PR. (Confirm by `git grep "_enqueueWrite" extension/lib/storage.js`.)
3. Concurrent `addEvent(...)` calls produce a final array containing every event the caller appended (no losses).
4. A failing write inside the queue does NOT block subsequent writes.
5. Cross-key writes run in parallel (verified by the queue-isolation test).
6. The PR diff is under 200 lines.
7. The README block at the top of `storage.js` (if present) gets a one-sentence update naming the queue: *"Mutations of the `events` array are serialised through `_enqueueWrite`; other mutations remain last-write-wins."*

## Compatibility notes

No storage shape changes. The events array layout is identical to fix #02.

The first call after this PR is loaded behaves exactly as before — the queue is initialised lazily and empty.

If a user has a long-running tab open during the extension upgrade, their in-flight `addEvent` resolves under the old code; the next one enters the new queue. No special handling needed.

## Out of scope (do NOT touch in this PR)

- Other write-mutating methods in `storage.js` (`setTabResult`, `setSettings`, etc.). Listed in audit C7-1; separate design decision needed.
- Classification cache (`extension/lib/classification-cache.js`). Same root concern; future PR.
- Focus-tracker writes (`extension/lib/focus-tracker.js`). Same root concern.
- Nudge log writes (`extension/lib/nudge.js:54-65`). Same root concern.
- Glossary writes (`extension/content/glossary_popup.js:120-140`). Same root concern.
- Replacing `chrome.storage.local` with a different store. Not the right scope and not on the demo-week budget.

## Do NOT auto-promote to production

Extension-side change. No backend deploy. No `scripts/deploy.sh` modification. User repackages and uploads the extension manually after merge.

## Time budget

This task is scoped for approximately **75 minutes** of focused work. The pattern is small but the test scaffolding for concurrent assertions is fiddly. **Checkpoint required at 60 minutes**: if the queue-isolation test is not passing by then, stop and report — there may be a subtler issue with the chrome.storage.local mock used in existing tests that needs human attention.

## Deliverable

**Branch name:** `fix/event-write-queue`

**PR description must include:**

1. Reference to audit findings C1-3 and the events slice of C7-1.
2. A note explicitly scoping the fix: *"This PR serialises writes to the `events` array only. Other storage keys (tabResults, classification_cache, nudge_log, focus tracker logs, glossary entries) have the same race pattern but distinct consistency requirements — those are deferred to a post-demo design pass."*
3. A pseudocode example of the previous race pattern that this PR closes.
4. The compatibility note.
5. The Do-NOT-auto-promote line.

**Estimated PR diff size:** 150-200 lines.
