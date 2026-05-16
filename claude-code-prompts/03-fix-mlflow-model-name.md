# Fix #03 — Log the actual model used by each /predict call, not the settings default

## Step 0 — Verify pre-conditions

Before making changes, confirm:

- `app/llm/base.py` defines `LLMResponse` with a `model: str` field.
- `app/llm/gemini.py:217` (approximate) constructs `LLMResponse(text=text, model=self.model, ...)` — i.e. the actual model name IS available at the provider boundary.
- `app/model.py` has a `_call_llm` method that calls `self.llm.generate(...)` and currently captures only `.text`.
- `app/model.py` has a `_log_mlflow_async` method that passes `(inputs, result, latency_ms)` to `mlflow_logger.log_classification`.
- `app/mlflow_logger.py` has `_active_model_name()` reading `settings.GEMINI_MODEL` (line 35-55 in audited revision).
- `app/config.py` has both `GEMINI_MODEL` (the shared default) and `GEMINI_MODEL_PREDICT` (the /predict-specific override).

If `LLMResponse.model` no longer exists, STOP and report — the protocol may have changed.

## Snapshot before editing

`app/mlflow_logger.py` is privacy-sensitive code. Before editing, run:

```
cp app/mlflow_logger.py /tmp/mlflow_logger.py.snapshot.txt
cp app/model.py /tmp/model.py.snapshot.txt
```

After finishing, diff against snapshots and confirm:

- No new user-content fields (URL, page_title, goal text, nudge text) flow into MLflow params/tags/metrics.
- The only material change in `mlflow_logger.py` is that `model_name` now reads from the per-call input rather than `_active_model_name()`.

## Problem statement

**Audit finding (Category 8, High, #3 in priority list):**

The handoff doc claims a fix was already landed: *"MLflow logger fix: per-call `model_used` field now logged from the LLMResponse instead of `settings.GEMINI_MODEL`, so /predict correctly reports Flash-Lite instead of Flash."* The code does NOT match that claim.

- `app/mlflow_logger.py:67` calls `_active_model_name()`.
- `_active_model_name()` at lines 35-55 reads `settings.GEMINI_MODEL` for the Gemini path — regardless of whether the actual call routed through `settings.GEMINI_MODEL_PREDICT` (the per-/predict override, currently `gemini-2.5-flash-lite` in production).
- In `app/model.py:_call_llm` (lines 233-270), the `LLMResponse` returned by `self.llm.generate(...)` is consumed only for its `.text` (line 262). The `LLMResponse.model` field — which IS the actual model the request hit — is discarded.

**Failure mode:** Every MLflow row for `/predict` records `model_name="gemini-2.5-flash"` when production is actually running `gemini-2.5-flash-lite`. Cost dashboards, model-vs-model accuracy comparisons, and the eval audit trail are all wrong for the /predict experiment. /summary and /extract-goals are correctly logged (they use `GEMINI_MODEL`).

## Fix

The actual model name needs to flow from `LLMResponse.model` → through `_call_llm` → into the `result` dict → into `log_classification` → into the MLflow `model_name` param.

### File 1: `app/model.py`

**What to change:**

1. In `_call_llm` (around line 233-270), capture the LLM response object rather than just its `.text`. Specifically, change line 258-262 from:

   ```python
   raw = self.llm.generate(
       suffix,
       temperature=settings.LLM_TEMPERATURE,
       prompt_prefix=prefix,
   ).text
   ```

   to:

   ```python
   response = self.llm.generate(
       suffix,
       temperature=settings.LLM_TEMPERATURE,
       prompt_prefix=prefix,
   )
   raw = response.text
   ```

   And widen the function's return type from `tuple[str, float]` to `tuple[str, float, str]`, returning `(raw, latency_ms, response.model)` at line 270. Update the docstring on line 234-244 to reflect the new return shape.

2. In `_normalize` (around line 59-96), accept and pass through a `model_used` field. Add a new keyword arg `model_used: str = ""` to the function signature, and add `"model_used": model_used` to the returned dict.

3. In the `classify` method (around line 151-175), unpack the new third element:

   ```python
   raw, latency_ms, model_used = self._call_llm(prompt)
   result, succeeded = self._parse_result(raw, model_used)
   ```

4. In `_parse_result` (around line 272-295), accept `model_used` as a new arg and pass it through to `_normalize` on the success branch. On the fallback (parse-failure) branch, the fallback dict needs `"model_used": model_used` added so logging still records what was attempted.

5. In `_log_mlflow_async` (around line 333-359), no behavior change is needed — the `result` dict it forwards now contains `model_used` automatically.

**What NOT to change in this file:**

- The cache prefix sentinel logic at line 245-254.
- The memory write path (`_write_memory_if_legacy_mode`).
- The `LLMUnavailable` wrapping.
- The personal-context building (`_build_personal_context`).
- The `safe_substitute` template rendering.

### File 2: `app/mlflow_logger.py`

**What to change:**

1. In `log_classification` (around line 58-104), change line 67 from:

   ```python
   "model_name": _active_model_name(),
   ```

   to:

   ```python
   "model_name": output.get("model_used") or _active_model_name(),
   ```

   The `or` fallback preserves correctness if a caller (e.g. an existing test) hands in a dict without `model_used` — they fall back to the old settings-based behavior rather than getting an empty string.

2. Update the comment block above `_active_model_name` (lines 35-45) to clarify that it is now a **fallback only**, used when the per-call `model_used` is unavailable (e.g. legacy callers, error paths). Add: *"Production /predict path now passes `model_used` through `output` so the recorded model matches the model the request actually hit. This helper handles the fallback path only."*

3. Keep `_active_model_name()` in place for `log_compact`, `log_summary`, `log_glossary_generate`. Those endpoints don't route through `GEMINI_MODEL_PREDICT` so the settings value IS the correct model.

**What NOT to change in this file:**

- The privacy contract block (line 29-34). Comments only; no behavior change needed.
- Any field in `mlflow.log_params`, `mlflow.set_tags`, or `mlflow.log_metrics` beyond `model_name`.
- The `try/except` swallow at the end of each log_* function — that's privacy-safe (logs only `type(e).__name__`).
- The experiment-name handling.

### File 3: Tests

Find the existing `tests/test_mlflow_logger.py` (or wherever `log_classification` is exercised). If it doesn't exist, create it.

Find the existing `tests/test_model.py` or `tests/test_classifier.py` for the `_call_llm` plumbing test.

## Tests

Add the following test cases:

### `tests/test_mlflow_logger.py`
- Test that `log_classification(inputs, output, latency_ms)` where `output["model_used"] == "gemini-2.5-flash-lite"` results in the MLflow client receiving `model_name="gemini-2.5-flash-lite"` (mock `mlflow.log_params` and capture the call).
- Test that `log_classification` where `output["model_used"]` is missing falls back to `_active_model_name()` (settings-derived).
- Test that `log_classification` where `output["model_used"] == ""` (empty string) also falls back to the settings path.

### `tests/test_model.py`
- Test that `_call_llm` returns a 3-tuple `(text, latency_ms, model_used)` and that `model_used` equals the `LLMResponse.model` field from the mocked provider.
- Test that `classify` populates `result["model_used"]` with the model from the LLM response.
- Test that on parse failure, the fallback result dict still includes `result["model_used"]` (so logging still records what was attempted).
- Test that `classify` end-to-end with a mocked Gemini provider configured for the `GEMINI_MODEL_PREDICT` override produces a result where `model_used` reflects the override, NOT `settings.GEMINI_MODEL`.

## Acceptance criteria

1. `app/llm/gemini.py` is NOT modified by this PR (the model name was already correctly populated in `LLMResponse` before this fix; we're plumbing the existing field through, not changing the provider).
2. `_call_llm` returns a 3-tuple including the actual model name.
3. The result dict produced by `_normalize` contains a `model_used` key.
4. `log_classification` records `model_name = output["model_used"]` when present, and falls back to `_active_model_name()` when absent.
5. Mocked /predict against `GEMINI_MODEL_PREDICT="gemini-2.5-flash-lite"` produces MLflow params containing `model_name="gemini-2.5-flash-lite"`.
6. /compact, /summary, /extract-goals, /glossary/generate continue to log via `_active_model_name()` — unaffected by this PR.
7. Existing tests continue to pass without modification.
8. PR diff under 250 lines total.

## Compatibility notes

No storage shape changes. No request/response API shape changes (the new `model_used` field stays internal to the result dict; it's stripped before `PredictResponse` is constructed in `app/main.py:298-307` because `PredictResponse` schema doesn't include it — verify this).

If `PredictResponse` is constructed via `**result` somewhere, adding `model_used` to result could break Pydantic. **It's not** — `main.py:298-307` constructs `PredictResponse` field-by-field, so unknown keys in `result` are ignored. Confirm during the fix; if a caller anywhere does `PredictResponse(**result)`, replace with explicit field passing or strip the key before construction.

MLflow rows produced AFTER this PR will report the correct model. MLflow rows from BEFORE the PR keep their (incorrect) settings-default values. Optional: a one-line note in the PR description saying *"Pre-PR /predict rows in MLflow may report model_name=gemini-2.5-flash even when the actual call routed through gemini-2.5-flash-lite. Cost-vs-model analyses should filter by run start_time > <merge-date>."*

## Out of scope (do NOT touch in this PR)

- The duplicated `_active_model_name` between `app/main.py` and `app/mlflow_logger.py` (audit C8-2). Different prompt. Resist consolidation here.
- The `GEMINI_MODEL_PREDICT` env var handling in `app/llm/gemini.py`. Already correct.
- `usage` token tracking. Out of scope.
- /compact, /summary, /extract-goals, /glossary/generate model-name logging. They use the shared model intentionally.
- Changing the eval harness in `scripts/evaluate_*.py`.

## Do NOT auto-promote to production

Server-side code change. Do NOT modify `scripts/deploy.sh`. After merge, manually re-deploy via the existing pipeline. Document in the PR description: *"After merge: run `./scripts/deploy.sh` (no env var changes needed)."*

## Time budget

This task is scoped for approximately **45 minutes** of focused work. The mechanical edits are small; the test scaffolding (mocking the Gemini provider and the MLflow client) is what takes time. If you exceed **60 minutes** without finishing the `app/model.py` edit, stop and report.

## Deliverable

**Branch name:** `fix/mlflow-record-actual-model`

**PR description must include:**

1. Reference to audit finding C8-1 and the cited lines (`app/mlflow_logger.py:67`, `app/model.py:258-262, 333-352`).
2. The note from **Compatibility notes** about historical MLflow rows being wrong.
3. The note from **Do NOT auto-promote** about manual re-deploy.
4. A one-liner verification step: *"After deploy, fire a /predict and confirm the new MLflow row shows `model_name=gemini-2.5-flash-lite` if `GEMINI_MODEL_PREDICT` is set."*

**Estimated PR diff size:** 150-250 lines.
