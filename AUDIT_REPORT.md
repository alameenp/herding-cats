# Herding Cats / FocusLens — Pre-Demo Code Audit

**Audit date:** 2026-05-15 (3 days to demo)
**Scope:** `app/` (FastAPI backend), `extension/` (Chrome MV3 client), `prompts/`. Out of scope: MLflow tracking server code, eval dataset, third-party `node_modules`.
**Method:** Read-through of ~22 source files plus targeted grep. Findings are pinned to file path + line range. Severity reflects demo-day risk first, long-term hygiene second.

---

## 1. Vulnerabilities and Bugs

### 🚨 PRIVACY CONTRACT VIOLATIONS (promoted to top per audit brief)

**P-1 — Full URL of every classification is written to Cloud Logging via stderr.** **CRITICAL**
- **File:** `app/main.py:236-241`
- The `/predict` handler emits `log.info("predict_received req=%s url=%s ip=%s", req_id, body.url, _client_ip(request))` on every request. The logging config at `app/main.py:42-63` routes `INFO` from the `app` logger to `sys.stderr`. Cloud Run automatically captures container stderr into Cloud Logging by default and retains it for 30 days.
- **The privacy contract claims:** *"URLs and page titles are sent to the LLM provider but NEVER persisted on Herding Cats infrastructure."* This log line directly persists every classified URL on Herding Cats infrastructure (Google-managed but billed to the project, retained, queryable by anyone with project IAM). The client IP is also written, so the persisted records associate a URL set to a specific browsing fingerprint.
- **Failure mode:** A subpoena, a leaked GCP credential, or a Cloud Logging mis-permission exposes the full browsing history of every user who ever hit /predict.
- **Fix:** Replace with a hashed surrogate or drop the URL entirely. Log `host=` (already public-ish) or `host_sha8=` if you want any correlation key. Same for IP: hash to a daily salt.

**P-2 — `predict failed` extension log echoes server response bodies into the user's local console.** **LOW** (local-only, not server-side, but worth noting).
- **File:** `extension/service_worker.js:1064`
- `console.warn("[herding-cats] predict failed", err)` — when `err` is from `api.predict` and the response was 4xx/5xx, the `_detail(resp)` helper (`extension/lib/api.js:208-215`) reads the response body. Pydantic 422 error bodies include the offending field VALUE. So if `body.url` is the rejected field, the URL ends up in the user's devtools console. Not a server-side leak but contradicts the spirit of "URLs only travel to the LLM".

### Category 1 — Cascading validation failures

**C1-1 — `tab.title || tab.url` writes the raw URL into the stored event's `page_title` field. This IS the bug that triggered the audit.** **CRITICAL**
- **File:** `extension/service_worker.js:994-1000`
- `storage.addEvent({ url: tab.url, page_title: tab.title || tab.url, ... })`. When the page reports no title (loading, hash-routed SPA mid-navigation, blob:/data: URLs that pass `shouldClassifyUrl`), `tab.url` is used as the title. URLs routinely exceed 500 chars (Google search result links can be 1500+).
- The stored entry then ships in subsequent `/predict` calls via `recent_events`. The backend rejects via Pydantic — `app/schemas.py:16` caps `RecentEvent.page_title` at 500 chars — and the request 422s. **Every** future `/predict` that includes this event in its window of 5 is blocked until the corrupt entry rotates out of `MAX_STORED_EVENTS=200` (could be days for a light user).
- **Fix:** At the addEvent call site, either (a) use empty string when title is absent, (b) use `_safeHostname(tab.url)`, or (c) hard-truncate to a tighter local cap (e.g. `PAGE_TITLE_MAX_CHARS` from config.js). Adding validation to `storage.addEvent` is a defense-in-depth follow-up.

**C1-2 — No item-level tolerance in `recent_events` validation.** **HIGH**
- **File:** `app/schemas.py:59-62` and `app/main.py:285-287`
- `PredictRequest.recent_events: Optional[list[RecentEvent]]`. One malformed item makes the entire request 422. There is no try-each-item-and-drop-the-bad-ones path.
- **Fix:** Accept `list[Optional[RecentEvent]]` with a `field_validator` that drops invalid entries and logs a count, OR widen `page_title` to e.g. 2048 to match `url` and rely on server-side trimming downstream.

**C1-3 — `storage.addEvent` performs no validation before persisting.** **HIGH**
- **File:** `extension/lib/storage.js:131-138`
- Whatever the caller pushes is stored. The schema contract is enforced only at request-build time. A buggy call site (like C1-1) poisons the events array for hundreds of future requests.
- **Fix:** Validate the event shape on write: `url` is a string ≤2048, `page_title` is a string ≤500 (truncate if longer), `classification` is in the known enum, `timestamp` parses as ISO. Drop malformed entries with a console warn.

### Category 2 — Truncation / limit inconsistencies

**C2-1 — `page_title` has three different caps for the same logical field.** **HIGH**
- `extension/lib/config.js:181` — `PAGE_TITLE_MAX_CHARS = 80` (used only for the OUTBOUND payload trim in `buildRequestBody`, not for stored events).
- `app/schemas.py:48` — `PredictRequest.page_title: max_length=200`.
- `app/schemas.py:16` — `RecentEvent.page_title: max_length=500`.
- A title 81-200 chars passes the live request but, when stored and replayed, may be fine. A title 201-500 chars passes the stored shape but fails the live shape on a fresh /predict (extension trims to 80 before sending, so this is masked but fragile). A title 501+ chars fails both. **No single source of truth.**
- **Fix:** Pick one cap (200 is the most plausible), apply at the storage-write boundary, drop the multiple definitions.

**C2-2 — Goal-list caps disagree across schemas.** **MEDIUM**
- `PredictRequest.goals max_length=20` (schemas.py:50).
- `ExtractGoalsResponse.goals max_length=50` (schemas.py:164).
- `extractor.py:31 _MAX_GOALS=20`.
- The extractor caps at 20 anyway, so the schema's `max_length=50` is dead. The mismatch reads as an unfinished refactor.
- **Fix:** Bring all three to 20 (or document why extract may produce more than predict can accept).

**C2-3 — `_GOAL_MIN=5` in extractor drops valid 1-4 char items.** **MEDIUM**
- `extractor.py:29` rejects items shorter than 5 chars, but `schemas.py:153 ActionItem.text min_length=1` accepts them. A legitimate action item "Eat" (3 chars) silently disappears from the extractor's output.
- **Fix:** Either align both to 1 or document the asymmetry in extractor.py.

**C2-4 — `_DEFINITION_MAX` is duplicated in glossary.py rather than read from schemas.** **LOW**
- `app/glossary.py:28-31` defines `_DEFINITION_MAX = 1500`, `_EXAMPLE_MAX = 400`, `_SYNONYM_MAX = 60`, `_MAX_SYNONYMS = 3`. These shadow `schemas.py:194-196` constants. Two places to update if the schema moves.

### Category 3 — Cache poisoning

**C3-1 — Poisoned `events` array IS the cache here.** **HIGH**
- See C1-1 / C1-3. The events array is read by `runDailySummary` and posted to /summary; a bad event corrupts the daily summary too. Same root cause; listed under cat 3 because the array functions as a long-lived cache.

**C3-2 — Classification cache stores the full `result` including LLM-generated `nudge` text.** **LOW**
- `extension/lib/classification-cache.js:36-44` caches the response object for 30 minutes per canonical URL. Nothing validates the cached nudge before re-serving it. If a future LLM bug emits a malformed nudge (or one that's >300 chars before the server-side `_normalize` trim, hypothetically), it persists for the TTL.
- Currently `app/model.py:84` enforces `[:300]` on nudge, so the practical risk is low. Worth a comment.

**C3-3 — Classification cache has no entry-count bound, only TTL eviction.** **LOW**
- `extension/lib/classification-cache.js:41-43` evicts only-by-age on write. A heavy browsing session inside a 30-minute window can accumulate hundreds of entries. `chrome.storage.local` has a 10 MB quota that this could approach but not hit in normal use.

### Category 4 — External response handling

**C4-1 — `getattr(resp, "text", None) or ""` does NOT suppress `.text` raising.** **MEDIUM**
- **File:** `app/llm/gemini.py:204`
- The google-genai SDK exposes `.text` as a computed property that joins candidate parts. When a response is blocked by Gemini's safety filter (or has no candidates for any reason), `resp.text` raises `ValueError`. `getattr` only suppresses `AttributeError`. The exception propagates out of `GeminiProvider.generate` → wrapped to `LLMUnavailable` in `model.py:264-268` → endpoint 503s.
- The code path works by accident through the `LLMUnavailable` wrapper. Document this contract loudly or replace with an explicit try/except inside `generate()`.

**C4-2 — Two-block JSON responses get concatenated and fail to parse.** **LOW**
- **File:** `app/model.py:46-56`, mirrored in `app/glossary.py:44-53`, `app/summarizer.py:88-103`, `app/extractor.py:50-59`.
- `_extract_json` finds the first `{` and the last `}` and `json.loads` everything between. If the LLM emits two JSON blocks (e.g. one in a markdown fence and one outside, or a chain-of-thought that leaks a brace), the slice is malformed and parsing fails. The fallback path is correct (NEUTRAL response, parse-failed log) — low impact, recoverable.

**C4-3 — `mlflow_logger._active_model_name` reads settings, not the actual model used.** **HIGH** (analytics correctness, also a schema-drift finding)
- **File:** `app/mlflow_logger.py:35-55`. See **C8-1** below for full detail.

### Category 5 — Edge content

**C5-1 — `extension/content/glossary_popup.js:_collectContext` swallows whitespace but not control chars.** **LOW**
- Line 619-636: collapses whitespace, but a page containing null bytes or zero-width chars in the surrounding text gets that included in the LLM request `context`. Pydantic doesn't reject control chars. Probably the LLM handles it.

**C5-2 — `goalHash` uses deprecated `unescape`.** **LOW**
- `extension/lib/focus-tracker.js:98-104`. Works today; flagged by ESLint and some bundlers. Replace with `TextEncoder` if dropping legacy runtimes.

**C5-3 — IDN domains (non-ASCII hostnames) silently collapse to "" in `_domain`.** **LOW**
- `app/summarizer.py:50-55` uses `urlparse(url).hostname`. URLs with internationalised domain names (xn-- punycode) work; raw unicode hostnames may not. Practical impact: counts get dropped on a tiny minority of pages.

**C5-4 — `data:`/`blob:` URLs pass `shouldClassifyUrl` for `data:` only if they start with http; OK** — but the URL itself, when used as a fallback title via C1-1, can be megabytes (data: URLs). Compounds C1-1.

### Category 6 — Lifecycle and persistence (MV3 + Cloud Run)

**C6-1 — `await sleep(NUDGE_DELAY_MS)` inside a service worker is fragile.** **MEDIUM**
- **File:** `extension/lib/nudge.js:220`
- The MV3 service worker can be evicted after ~30 seconds of inactivity. A 2-second `setTimeout`-backed sleep usually completes, but if the user navigates and the SW lifecycle hands off, the nudge silently never fires. `pending_nudge_<tabId>` is already persisted (line 229), but the OS notification / banner injection that follows the sleep can be skipped.
- **Fix:** Use `chrome.alarms.create(name, { when: Date.now() + NUDGE_DELAY_MS })` and finish the nudge in an alarm handler — that survives SW eviction.

**C6-2 — `debouncedTabUpdate` timer lives only in memory.** **MEDIUM**
- `extension/service_worker.js:133, 139-154`. If the SW is evicted during the 1.5s debounce, the pending classification is lost. Next navigation will trigger another classify. Acceptable trade-off but document.

**C6-3 — Abuse counters reset on Cloud Run cold start; not shared across instances.** **MEDIUM, documented**
- `app/abuse.py:11-21` calls this out explicitly. Cloud Run autoscale means each container has its own counters. Real risk in a budget-burn scenario: 10 instances each with their own $5 cap = $50 actual cap. Either accept and document on the public site, or wire to Redis/Cloud SQL.

**C6-4 — Strict-mode schedule alarm and storage-onChanged listener can race.** **LOW**
- `extension/service_worker.js:709-727` and `:755-770`. Both call `applySchedulesNow` + `wireUpScheduleAlarms`. If the alarm fires while a `chrome.storage.onChanged` handler is mid-execution, two concurrent passes contend on `chrome.storage.local`. The functions are idempotent enough that the worst case is one wasted recomputation.

**C6-5 — Context menus re-installed on every SW boot AND every `onInstalled`.** **LOW**
- `extension/service_worker.js:823-826`. The `removeAll` → `create` dance handles this, but in a fast install→update→install sequence the listener could race. Acceptable.

### Category 7 — Concurrency races

**C7-1 — Every `chrome.storage.local` mutation is read-modify-write with no lock.** **HIGH (collectively)**
- These sites all share the pattern `const x = await storage.get(k); x[...] = ...; await storage.set(k, x)`. Two concurrent firers can lose writes:
  - `extension/lib/storage.js:131-138` — `addEvent` (highest-frequency caller)
  - `extension/lib/storage.js:275-279` — `setTabResult`
  - `extension/lib/storage.js:209-235` — `setGoals` / `updateGoal` / `deleteGoal`
  - `extension/lib/classification-cache.js:36-44` — `setCached`
  - `extension/lib/nudge.js:54-65` — `recordNudge`
  - `extension/lib/focus-tracker.js:172-187, 205-210` — time_log and focus_log updates
  - `extension/content/glossary_popup.js:120-140` — `saveEntry`
- Triggers: two simultaneous tab updates, tab close + focus change, content script + service worker writing to overlapping keys.
- **Failure mode:** Lost events, undercounted minutes, silently dropped goal updates.
- **Fix (one place):** Wrap `chrome.storage.local` writes in a per-key promise chain so each mutation serialises after the previous one.

**C7-2 — `add_to_budget` is non-reserving — budget can be overshot.** **MEDIUM, documented**
- `app/abuse.py:98-115`. `check_budget` returns true/false but doesn't reserve the cost. Concurrent /predict calls can all pass the check and collectively blow past the cap. The comment in `abuse.py:11-21` acknowledges this. Practical impact: budget overshoot proportional to concurrency.

**C7-3 — `endSession`'s `_activeSession = null` defends against double-credit, but the time_log write is still racy.** **MEDIUM**
- `extension/lib/focus-tracker.js:157` sets `_activeSession = null` immediately, so a concurrent second `endSession` returns the no-session shape early — good. BUT lines 175-180 do the time_log get-modify-write without a lock, so another concurrent storage writer (a parallel `setTabResult` from a different tab) can lose the time bucket update. Fix is the same as C7-1.

### Category 8 — Schema / version drift

**C8-1 — MLflow records `settings.GEMINI_MODEL` even when `/predict` uses `GEMINI_MODEL_PREDICT`.** **HIGH**
- **Files:** `app/mlflow_logger.py:35-55, 67`, `app/model.py:333-352`.
- `_log_mlflow_async` passes `(inputs, result, latency_ms)` to `log_classification`. The result dict (from `model._normalize`) does not include the actual `model_used` field. `log_classification` calls `_active_model_name()` which reads `settings.GEMINI_MODEL` — the same value for every call, regardless of whether the Gemini provider routed via the predict override.
- The handoff doc claims "MLflow logger fix: per-call `model_used` field now logged from the LLMResponse instead of `settings.GEMINI_MODEL`, so /predict correctly reports Flash-Lite instead of Flash." **The code does not match this claim.** `LLMResponse.model` is available at `_call_llm` line 258 but is discarded — only `.text` is read.
- **Failure mode:** Every MLflow row for /predict says model=Flash when production is actually Flash-Lite. Eval analyses comparing models are wrong; cost dashboards are wrong.
- **Fix:** Plumb `LLMResponse.model` through the result dict (or pass it as a fourth arg to `log_classification`), and read it in the logger instead of `_active_model_name`.

**C8-2 — `_active_model_name` is duplicated in `main.py` and `mlflow_logger.py`.** **MEDIUM**
- `app/main.py:167-183` (for /health) and `app/mlflow_logger.py:35-55` (for log_classification). Two near-identical switches over `LLM_PROVIDER`. They will drift.

**C8-3 — Default `PROMPT_VERSION` in code is "v3" but the deployed prompt is v4.** **MEDIUM**
- `app/config.py:43-44` defaults `PROMPT_VERSION="v3"` and `PROMPT_PATH="prompts/classify_v3_with_nudge.txt"`. The handoff doc states the production prompt is `classify_v4_with_nudge.txt`. This means the deploy pipeline must set these env vars; if the deploy YAML is ever regenerated without the override, prod silently reverts to v3 with no test alert.

**C8-4 — `glossary_popup.js` inlines copies of `lib/glossary.js` helpers.** **MEDIUM**
- `extension/content/glossary_popup.js:707-727` (`_tooltipDescriptor`) and `:744-784` (`_buildMatcher`). Comments explicitly call out: *"Keep IDENTICAL to the lib copy — tests cover the lib version; drift between the two shows up as inline highlights silently disagreeing with the glossary review page."* Honest but fragile — Vitest cannot guard against drift.

**C8-5 — `KEYS.CACHE` is duplicated as a literal in `classification-cache.js`.** **LOW**
- `extension/lib/storage.js:14-32` documents the duplication. Drift risk if either renames.

**C8-6 — Goal-list migration only detects "first element is string" as legacy.** **LOW**
- `extension/lib/storage.js:155-164`. A storage state with a mix of string and object goals would only migrate if the first element is a string. Defensive fix: migrate any element that isn't a valid object.

**C8-7 — `essentialityResult` shape `classification: "ESSENTIAL"` is not in the backend's `Classification` enum.** **LOW**
- `extension/service_worker.js:49-59` writes a synthetic result with `classification: "ESSENTIAL"` to the per-tab cache only. The static-essential path returns BEFORE `addEvent` (line 921), so this synthetic value never enters the persisted events array — good. But `focus-tracker.categoryForClassification` (line 79-91) handles "ESSENTIAL" explicitly, so the shape is real internally even though it's not a backend-recognised label.

---

## 2. Engineering Practices Observations

### Error handling

Generally well-structured. The pattern `log.warning("op_failed dep=X op=Y exc=%s", type(e).__name__)` in the backend gives consistent, grep-able failure events without leaking content. Examples worth keeping: `app/model.py:202-206, 263-268, 327-331`; `app/glossary.py:69-82`.

Weak patterns:
- **Bare swallow comments.** `extension/lib/storage.js:301`, `extension/service_worker.js:493, :528, :532, :539, :548, :561, :573`. Most are defensible, but the blanket pattern means a real bug — say, `chrome.storage` returning a quota error — is silently dropped.
- **`api.js` does not differentiate 422 from other non-2xx.** `extension/lib/api.js:92-95` collapses every non-{200,429,503} into `new Error("predict {status}: {detail}")`. The caller in `service_worker.js:1061-1065` then `console.warn`s without taking the 422 case into account.

### Logging

Backend uses Python `logging` with a uvicorn-formatted handler — good. Structured-ish key=value events make Cloud Logging queries practical.

Critical issue: **the predict_received line at `app/main.py:236-241` violates the privacy contract**. See P-1. Beyond that, the logger does not write URLs/titles/goal text anywhere else.

Extension logging is `console.warn` only — fine for a debug surface. There is no telemetry path back to the backend, which is intentional and privacy-aligned.

### Type safety

Backend Pydantic coverage is comprehensive — every request and response is typed, with `field_validator`s where the schema can't express the rule. The `LLMResponse` model and `LLMProvider` Protocol give the provider boundary a static contract.

Extension uses pure JS with neither JSDoc nor TypeScript. Type expectations are conveyed by docstrings. Risky spots: `buildRequestBody` takes loose inputs; `Storage.set` takes any.

Recommendation: add JSDoc `@param {string}` to the 5-10 highest-traffic functions. Lightweight; doesn't require a build step.

### Test coverage

Could not enumerate test bodies in this audit pass. Visible signals: many functions document being "exported for tests"; content script inlines duplicates with a comment that "tests cover the lib version" — meaning the content-script copies are untested.

The 8 bug categories the audit was framed around suggest much of the existing test suite is happy-path. Recommend adding adversarial tests for: oversized `page_title`, malformed `recent_events[]` element, LLM safety-blocked response, concurrent `addEvent` calls.

### Dependency hygiene

Backend uses standard, mature libraries (FastAPI, Pydantic v2, slowapi, prometheus_fastapi_instrumentator, mlflow, google-genai). No deprecated APIs spotted.

Extension `package.json` not reviewed, but `node_modules` contains Vitest, esbuild, vite — modern. No deprecated browser APIs except `unescape` (C5-2).

### Code organization

Clean separation backend-side: `llm/`, `goals/`, `memory/`, `model.py`, `mlflow_logger.py`, `abuse.py`. Same pattern on the extension: `lib/api.js`, `lib/storage.js`, `lib/nudge.js`, etc.

`service_worker.js` is the integration point (~1000 lines). Well-structured given the constraint, but the request flow inside `handleTabUpdate` (903-1067) is a 160-line procedure. Splitting it into a `classify(tab) → result` pure step and an `applyResult(tab, result)` side-effects step would help future testability.

### Magic numbers / strings

`config.py` and `config.js` are the discipline points and they hold. Violations: `glossary.py:28-31`, `extractor.py:29-31`, `service_worker.js:43-44, :247-248`. Most are local module storage keys — defensible idiom.

### Comments and rationale

One of the codebase's strengths. Non-obvious decisions are extensively documented. Dead code generally either removed or labelled.

Dead code that ISN'T labelled: `extension/content/glossary_popup.js:1179-1196` — `escapeHtml`, `escapeAttr`, `hostnameOf`. The first two are no longer used.

### Async hygiene — extension

Promise rejections mostly handled with `.catch()`. Several places catch and discard. MV3 lifecycle: respected via alarms for daily summary and strict schedules; vulnerable for `await sleep` (C6-1) and debounce timers (C6-2).

### Async hygiene — backend

FastAPI routes are sync `def` and rely on FastAPI's thread-pool wrapping. `BackgroundTasks` used appropriately. No obvious blocking calls in async paths.

### Security

- **Origin guard** (`main.py:119-135`) is defense-in-depth.
- **CORS** uses regex from config.
- **BYO-key forwarding** is read but not logged or persisted.
- **Prompt injection** is NOT mitigated. User-controlled `url`, `page_title`, `goals` flow into `safe_substitute` (`model.py:209-231`). A crafted page title could attempt to subvert the classifier. Low severity for demo.
- **No SQL, no shell exec** in the code path.
- **`MLFLOW_TRACKING_TOKEN`** is written to `os.environ` (`mlflow_auth.py:113`). If a future feature ever shells out, the token would be inherited.

### Privacy contract

Primary violation is **P-1**. Everything else is clean: MLflow logs stick to counts/latency/flags; chrome.storage.local stays on-device; BYO-key forwards only.

Removing P-1 brings the system into contract compliance.

---

## 3. Prioritized Fix List (Top 13)

Ordered by impact-to-effort ratio.

1. **Fix P-1: Stop logging full URL + IP to stderr (Critical)** — `app/main.py:236-241` — Replace `body.url` with `host=`; hash the IP. **Effort: ~15 min** plus a test. This is the brand-promise fix.

2. **Fix C1-1: Stop using `tab.url` as `page_title` fallback (Critical)** — `extension/service_worker.js:996` — Change to `(tab.title || "").slice(0, 200)` or hostname. **Effort: 5 min code + 10 min testing.** The bug that broke classification for hours.

3. **Fix C8-1: Pass actual model name to MLflow (High)** — `app/model.py:255-262, 333-352` and `app/mlflow_logger.py:35-79` — Add `model_used` to the result dict. **Effort: 30 min.**

4. **Fix C1-3 + C7-1 (events): Validate + serialize event writes (High)** — `extension/lib/storage.js:131-138` — Truncate, validate, serialize via per-key promise chain. **Effort: 1-2 hr.** Kills the root cause AND highest-frequency race.

5. **Fix C2-1: Pick one `page_title` cap (High)** — Pick 200, apply at storage write boundary. **Effort: 30 min.**

6. **Fix C1-2: Make `recent_events` tolerant (High)** — `app/schemas.py:9-19, 38-65` — `field_validator` that drops invalid items. **Effort: 30 min.**

7. **Fix C6-1: Replace `await sleep` with `chrome.alarms` (Medium)** — `extension/lib/nudge.js:220`. **Effort: 1 hr.**

8. **Fix C4-1: Make `gemini.generate()` defensive on `resp.text` (Medium)** — `app/llm/gemini.py:196-217`. **Effort: 15 min.**

9. **Fix C8-3: Align `PROMPT_VERSION` code default with deploy (Medium)** — `app/config.py:43-44`. **Effort: 10 min.**

10. **Fix C7-1 (broader): Serialize all storage writes (Medium)** — Extend the events queue from #4 to cover all sites in C7-1. **Effort: 1-2 hr** as a follow-up. Likely deferred; needs design pass on the primitive.

11. **Fix C8-4: Add a CI check that inline glossary helpers stay identical (Medium)** — Compare function bodies in CI. **Effort: 30 min.**

12. **Fix C8-2: Consolidate `_active_model_name` (Medium)** — Move to `app/llm/factory.py`. **Effort: 15 min.** Best done alongside #3.

13. **Sweep: Delete dead code (Low)** — `extension/content/glossary_popup.js:1179-1196` `escapeHtml`/`escapeAttr` (unused). **Effort: 30 min.**

---

### Demo-day priority cut

If only three fixes ship before May 18: **#1 (privacy), #2 (event-write fallback), #3 (MLflow model name).**

### What I deliberately did NOT recommend

- Rewrites or framework swaps.
- Adding TypeScript to the extension.
- Restructuring `service_worker.js`.
- Touching prompts or eval datasets.
- Stylistic / naming changes.
