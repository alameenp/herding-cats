# Fix #06 — Drop invalid recent_events items instead of 422'ing the whole request

## Step 0 — Verify pre-conditions

Before making changes, confirm:

- Fix #05 (`fix/page-title-cap-unify`) HAS LANDED on `main`. The 200-char `page_title` cap on `RecentEvent` is the assumption this prompt's tolerance logic builds on.
- `app/schemas.py` has `PredictRequest.recent_events: Optional[list[RecentEvent]]` (around line 59-62 in audited revision).
- `app/main.py` predict handler accepts `body.recent_events` and passes it into `classifier.classify(...)`.
- `app/mlflow_logger.py` is reachable from the predict handler (it is — via `log_classification` BackgroundTask).

If any pre-condition fails, STOP and report.

## Snapshot before editing

`app/schemas.py` is a shared contract. Before editing, run:

```
cp app/schemas.py /tmp/schemas.py.snapshot.txt
```

After finishing, diff and confirm only `PredictRequest.recent_events` and related validator/imports changed.

## Problem statement

**Audit finding (Category 1, High, #6 in priority list):**

`app/schemas.py:59-62` declares:

```python
recent_events: Optional[list[RecentEvent]] = Field(
    default=None,
    max_length=20,
)
```

Pydantic's default semantics: one item in the list failing validation rejects the entire request with 422. There is no per-item drop-and-continue path.

This is the cascading-validation root cause from the original incident (handoff doc: corrupt entry blew the cap → every /predict that shipped that event 422'd → user couldn't classify LinkedIn for hours). Fixes #02 (extension-side normalisation) and #05 (backend truncation validator) address the source of the corruption and the size of the safety net, but a different defect class (e.g. a future client bug producing a malformed `classification` value, an unknown extra field, a timestamp that can't parse) would still 422 the whole request.

This PR makes `PredictRequest.recent_events` resilient: when an individual item fails per-item validation, drop it, increment a counter, and continue. The request succeeds with the surviving events. The drop count is logged anonymously (count only — no item content) so we can monitor whether client bugs are leaking through.

## Fix

### File 1: `app/schemas.py`

**What to change:**

1. Replace the `recent_events` field with a version validated through a `mode="before"` validator that filters per-item:

   ```python
   recent_events: Optional[list[RecentEvent]] = Field(
       default=None,
       max_length=20,
   )

   @field_validator("recent_events", mode="before")
   @classmethod
   def _drop_invalid_recent_events(cls, v):
       if v is None:
           return v
       if not isinstance(v, list):
           # Wrong shape entirely — fall through to default Pydantic
           # handling, which will 422. We don't try to recover from a
           # non-list — that's a client contract violation, not a data
           # corruption.
           return v
       valid = []
       dropped = 0
       for item in v:
           try:
               RecentEvent.model_validate(item)
               valid.append(item)
           except Exception:
               dropped += 1
       if dropped > 0:
           import logging
           logging.getLogger("app").warning(
               "predict_recent_events_dropped count=%d kept=%d",
               dropped,
               len(valid),
           )
       return valid
   ```

   **Important:** the log line above must NOT include any item content. Logging only the counts is intentional and matches the privacy contract.

2. Place the validator AFTER the `RecentEvent` class definition (so the reference resolves) but inside `PredictRequest`.

3. **Optional MLflow plumbing** (preferred if time allows): add an internal `_recent_events_dropped: int = 0` field on `PredictRequest` (using `Field(exclude=True)`), set it from the validator, then have the predict handler in `app/main.py` pass it into the `log_classification` BackgroundTask.

   **Decision tree:** if the `Field(exclude=True)` approach takes more than 15 minutes, fall back to logger-only. The primary goal is "request succeeds instead of failing"; observability is nice-to-have.

**What NOT to change in this file:**

- The `RecentEvent` model itself. Its caps and per-field validators stay as #05 left them.
- Any other `Optional` field on `PredictRequest`.
- The `goals` validator (`_check_goal_lengths`).
- `UserProfile` or any other model.

### File 2: `app/main.py`

**What to change (only if you took the `_recent_events_dropped` approach in File 1):**

In the `predict` handler, after the `body` argument is bound, capture `body._recent_events_dropped`. Pass it to the `log_classification` BackgroundTask as a new kwarg.

If you took the logger-only approach in File 1, this file is untouched.

### File 3: `app/mlflow_logger.py`

**What to change (only if you took the MLflow plumbing approach):**

Add a new optional kwarg `n_recent_events_dropped: int = 0` to `log_classification`. Record it as a metric:

```python
mlflow.log_metrics({
    "latency_ms": latency_ms,
    "confidence": float(output.get("confidence", 0.0)),
    "n_recent_events_dropped": float(n_recent_events_dropped),
})
```

This is privacy-safe — it's a count, not content.

**What NOT to change in this file:**

- The privacy contract block.
- Any other log_* function.
- The `_active_model_name` helper.

### File 4: Tests

Add the tolerance tests and the counter tests.

## Tests

### `tests/test_schemas.py`
- Test that `PredictRequest` with `recent_events=[<one valid>, <one invalid>]` parses successfully with `len(body.recent_events) == 1`.
- Test that `PredictRequest` with `recent_events=[<one invalid>]` parses successfully with `body.recent_events == []`.
- Test that `PredictRequest` with `recent_events=None` parses successfully with `body.recent_events is None`.
- Test that `PredictRequest` with `recent_events=[<20 valid>, <5 invalid>]` produces `len(body.recent_events) == 20` (the 5 invalid ones dropped — `max_length=20` is still enforced AFTER the per-item drop).
- Test that `PredictRequest` with `recent_events="not-a-list"` still raises 422.

### `tests/test_predict_logging.py` (or wherever)
- Test that posting a /predict body with one invalid recent_event results in a `predict_recent_events_dropped count=1 kept=N` log line (assert via caplog).
- Test that posting a body with all-valid recent_events does NOT log the drop line.

### `tests/test_mlflow_logger.py` (only if you plumbed the count to MLflow)
- Test that `log_classification` with `n_recent_events_dropped=3` records `n_recent_events_dropped=3.0` in the metrics dict.
- Test that `log_classification` without the kwarg records `0.0` (default).

## Acceptance criteria

1. A /predict request with one bad recent_event among many succeeds with a 200 response. Verify via TestClient.
2. A /predict request with all-bad recent_events succeeds with `recent_events=[]` server-side. The classifier handles the empty list gracefully.
3. A drop event is logged with the count, not the content.
4. The drop count is queryable in MLflow if you took the plumbing path; otherwise it appears only in stderr logs.
5. The `recent_events` validator rejects wrong-type top-level shapes (e.g. a dict) per existing Pydantic behavior.
6. Existing /predict tests pass unchanged.
7. PR diff under 250 lines.

## Compatibility notes

No storage shape changes. No client-side changes (the extension keeps sending its current shape; the backend just becomes tolerant of items that fail).

Pre-existing extension users with corrupted storage benefit immediately on next /predict — they stop seeing 422s even if fix #02 isn't yet installed on their browser. This is intentional: the backend tolerance is a belt-and-braces guarantee.

## Out of scope (do NOT touch in this PR)

- Tolerance on `goals`, `providers`, or any other field. The audit only flagged the cascading-validation issue on `recent_events`. Don't sweep.
- Item-level tolerance inside `RecentEvent` (its sub-fields). Those still validate strictly — we drop the whole item if any sub-field fails.
- Changing the response shape of /predict.
- Adding a `dropped_events_count` field to `PredictResponse`. The client doesn't need to know; the metric is for our analytics.
- Refactoring the validator chain into a separate utility module.

## Do NOT auto-promote to production

Server-side change. Do NOT modify `scripts/deploy.sh`. Manual deploy after merge. Note in the PR description.

## Time budget

Scoped for approximately **45 minutes** of focused work. The validator pattern is straightforward; the time goes into deciding the observability path (logger-only vs MLflow plumbing) and writing the test variants for both.

If you exceed **60 minutes** without finishing `app/schemas.py`, stop and report — the validator-order question (`mode="before"` vs default) may have surprised you and is worth pausing to investigate rather than continuing.

## Deliverable

**Branch name:** `fix/recent-events-item-tolerance`

**PR description must include:**

1. Reference to audit finding C1-2 and the line citation.
2. A clear statement of the new behavior: *"Per-item validation failures inside `recent_events` now drop the offending item rather than failing the entire request. Top-level shape failures (e.g. `recent_events` is a string) still 422 as before."*
3. The note that this is belt-and-braces protection against client bugs we haven't fixed yet — name fixes #02 and #05 as the source-of-truth fixes; this one is the safety net.
4. The Do-NOT-auto-promote line.
5. A privacy-contract reaffirmation: *"The drop log records counts only — no item URL, page_title, or any other content. Verify via `git grep dropped app/schemas.py` and confirm no `body.url` or item-field references."*

**Estimated PR diff size:** 150-250 lines.
