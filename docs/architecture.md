# Architecture

FocusLens classifies a single browsing event ("am I looking at something on-task?") against the user's daily goals using an LLM. The Chrome extension owns the user's history; the backend is stateless except for an opt-in self-host vector store.

## Data flow

```
                        ┌────────────────────────────────┐
                        │       Chrome extension         │
                        │  (chrome.storage.local cache)  │
                        └──┬─────────────────────────────┘
                           │
                           │ HTTPS POST /predict
                           │ {url, page_title,
                           │  goals?, providers?,
                           │  recent_events?}
                           ▼
   ┌────────────────────────────────────────────────────────────┐
   │                    FastAPI app (app/main.py)               │
   │                                                            │
   │   ┌─────────────────────────────────────────────────────┐  │
   │   │  Middleware: CORS, slowapi (60/min/IP),             │  │
   │   │  prometheus-fastapi-instrumentator (/metrics)       │  │
   │   └─────────────────────────────────────────────────────┘  │
   │                                                            │
   │   ┌─────────────────────────────────────────────────────┐  │
   │   │  /predict handler                                   │  │
   │   │   1. resolve goals (request.goals OR providers)     │  │
   │   │   2. classifier.classify(...)                       │  │
   │   │   3. background MLflow log                          │  │
   │   └──┬──────────────────────────────────────────────┬───┘  │
   │      │                                              │      │
   └──────┼──────────────────────────────────────────────┼──────┘
          │                                              │
          ▼                                              ▼
  ┌──────────────────┐                          ┌──────────────────┐
  │ Goal providers   │                          │  Memory layer    │
  │ (app/goals/)     │                          │  (app/memory/)   │
  │                  │                          │                  │
  │ • static (verb.) │                          │ priority order:  │
  │ • canvas         │                          │  1. recent_events│
  │ • jira           │                          │     (req body,   │
  │ • linear         │                          │      preferred)  │
  │ • google_cal*    │                          │  2. ChromaDB     │
  └──────────────────┘                          │     (self-host,  │
          *stub                                 │      MEMORY_     │
                                                │      ENABLE=True)│
                                                │  3. none         │
                                                └─────────┬────────┘
                                                          │
                                                          │ build_personal_context()
                                                          │ -> "User history: …"
                                                          ▼
                                          ┌──────────────────────────────┐
                                          │  FocusLensClassifier         │
                                          │  (app/model.py)              │
                                          │                              │
                                          │  Renders prompt with         │
                                          │  $goals / $url / $page_title │
                                          │  / $personal_context, calls  │
                                          │  self.llm.generate(prompt).  │
                                          └────────────┬─────────────────┘
                                                       │
                                                       ▼
                                ┌────────────────────────────────────────┐
                                │  LLM provider (app/llm/factory.py)     │
                                │   selected via settings.LLM_PROVIDER:  │
                                │   • ollama   (local)                   │
                                │   • anthropic                          │
                                │   • openai                             │
                                │   • gemini                             │
                                └────────────┬───────────────────────────┘
                                             │
                                             ▼
                                   {classification, matched_goal,
                                    confidence, reason, prompt_version}
                                             │
                                             │ background_tasks.add_task(
                                             │   mlflow_logger.log_classification, …)
                                             ▼
                                ┌────────────────────────────────────────┐
                                │  MLflow tracking server                │
                                │  (app/mlflow_logger.py)                │
                                │  Failures swallowed — never breaks     │
                                │  inference.                            │
                                └────────────────────────────────────────┘
```

## Failure isolation

Only an LLM-provider failure (the `LLMUnavailable` exception in `app/model.py`) propagates to the client as **HTTP 503**. Every other dependency is wrapped:

| Dependency        | Failure handling                                  |
|-------------------|---------------------------------------------------|
| MLflow            | swallowed inside `mlflow_logger.log_classification` and additionally guarded in `classify()` |
| Server-side memory (`ChromaDB`) | `RuntimeError` on missing import; load-time failure logs and falls back to no-memory mode; per-call read/write failures are caught and logged |
| Goal providers    | per-provider `try/except` in `aggregator.collect_goals`; one failing provider doesn't stop the others |
| LLM `is_available()` probe | success-cached for 30 s; failures are **not** cached so a transient blip recovers on the next request |

`/health` returns **200** when the LLM probe succeeds and the model is loaded; **503** otherwise. Body shape is the same for both codes (`status`, `llm_available`, `llm_status`, `model_loaded`, …) so clients can read either signal.

`/healthz` is a liveness probe with zero dependencies — it always returns 200.

## Privacy guarantees

MLflow logs only anonymous metrics — classification distribution, latency, confidence, prompt version, and the count of goals supplied. URL and page title are never persisted to MLflow or any other server-side store (no DB, no logs, no hashed proxy). They are sent to the LLM provider over HTTPS for the duration of one classification call and discarded as soon as the response is returned. The eval-harness scripts under [`scripts/`](../scripts/) are the only exception: they run against a labelled dataset of URLs we own (not user data) and log full inputs to a separate `focuslens_eval` experiment for prompt comparison.

## Endpoints

| Path        | Method | Description                                                                                  |
|-------------|--------|----------------------------------------------------------------------------------------------|
| `/`         | GET    | Service info + endpoint list.                                                                |
| `/health`   | GET    | Readiness probe. 200 / 503 based on LLM availability.                                        |
| `/healthz`  | GET    | Liveness probe. Always 200.                                                                  |
| `/predict`  | POST   | Classify a browsing event against goals.                                                     |
| `/goals`    | GET    | Resolve goals from configured providers (preview for the extension popup).                   |
| `/compact`  | POST   | Summarise a list of `RecentEvent`s into one summary per `(domain, classification)` group.    |
| `/metrics`  | GET    | Prometheus metrics (request counts, latency histograms by handler).                          |

## Production deployment

Two Cloud Run services in `mlops-group-project / us-central1`:

| Service | What | URL | Auth |
|---|---|---|---|
| `herding-cats-api` | FastAPI backend | assigned at first deploy (see `scripts/deploy.sh`) | `--allow-unauthenticated` (extension calls it directly) |
| `herding-cats-mlflow` | MLflow tracking server | assigned at first deploy (see `scripts/deploy_mlflow.sh`) | `--no-allow-unauthenticated` (gcloud proxy or IAM grant) |

MLflow is backed by Cloud SQL Postgres (`mlflow-db`) for metadata and
GCS bucket `gs://herding-cats-mlflow-artifacts` for artifacts — both
survive Cloud Run revisions. FastAPI authenticates to MLflow via
service-to-service ID tokens fetched in [`app/mlflow_auth.py`](../app/mlflow_auth.py).

Full setup walkthrough in [`docs/deploy.md`](deploy.md).

## Config knobs

See [`.env.example`](../.env.example) and [`app/config.py`](../app/config.py). Notable groups:

- `LLM_PROVIDER` + per-provider keys/models.
- `MEMORY_ENABLE` (off by default) — server-side ChromaDB. Client-side `recent_events` always wins.
- `RATE_LIMIT` (default `60/minute` per IP; empty disables).
- `LLM_TIMEOUT_S` / `OLLAMA_TIMEOUT_S` / `HTTP_DEFAULT_TIMEOUT_S` — every external call has a timeout.

## Chrome extension

Source lives in [`extension/`](../extension/) — vanilla MV3, no build step.
Setup and dev workflow are in the extension's own [README](../extension/README.md).

```
extension/
  manifest.json          MV3 manifest (with stable dev `key` so the
                         extension ID doesn't drift across reloads)
  service_worker.js      tabs.onUpdated -> /predict; throttles same
                         (tab, url) for 30 s; caches the latest result
                         per tab in chrome.storage.local
  lib/
    api.js               HerdingCatsAPI client. Throws QuotaExceededError
                         on 429 and ServiceDegradedError on 503 so the
                         popup can render the right empty state.
    storage.js           chrome.storage.local wrapper. Caps the events
                         array at 200 entries (oldest evicted) so the
                         recent_events sent to /predict stays bounded.
  popup/                 360px popup, vanilla CSS pulling from the brand
                         palette (amber on dark navy, color-blind safe)
                         defined in extension/styles/brand.css. Reactive
                         to storage changes.
  options/               Three-column dashboard: settings (left),
                         goals (center), stats + summary (right). Pie
                         chart of today's category split + stacked-bar
                         chart of the last N days, period selector
                         switches between Today / 5d / 2w. Stacks to a
                         single column under 1024 px.
  vendor/                Bundled third-party JS (Chart.js). MV3 CSP
                         blocks CDN <script src> at runtime, so anything
                         we'd otherwise CDN-load lives here.
  tests/                 Vitest unit tests against pure logic (URL filter,
                         throttle, request builder, storage round-trips).
```

The extension owns the user's history (in `chrome.storage.local`) and sends
the last five events as `recent_events` on every `/predict` call. The backend
stays stateless — the only persistence on the server side is the opt-in
ChromaDB self-host mode (`MEMORY_ENABLE=true`).

Per-IP daily quota and the `$5/day` budget cap on the backend mean the
extension can ship without auth: an anonymous user gets ~50 classifications/day
before being asked to plug in their own key via `X-User-API-Key`.

### Goal model (client-side)

Each goal in `chrome.storage.local["goals"]` is an object:

```
{
  id:          uuid v4 generated client-side
  text:        the goal text shown to the LLM
  startDate:   "YYYY-MM-DD" or null (active from creation)
  endDate:     "YYYY-MM-DD" or null (open-ended)
  createdAt:   ISO timestamp
  completedAt: ISO timestamp; null = not yet done
}
```

A goal is **active today** iff `completedAt` is null AND today falls
inside `[startDate, endDate]` (either bound omitted = unbounded on
that side). `service_worker.js` only sends `g.text` for active goals to
`/predict` — the backend contract stays `goals: list[str]`. Completed
goals stay in storage so the user can un-complete them, but they never
appear in a classification request.

Legacy `string[]` goals are auto-migrated to objects on first read by
`storage.getGoals()` and persisted back, so this PR is non-breaking
for users with existing storage.

### Strict mode (opt-in redirect)

When `settings.strictModeEnabled` is true, `service_worker.js` hijacks
the tab on any UNPRODUCTIVE classification that isn't flagged
`is_essential`:

1. Compute the page's hostname.
2. If `strict_cooldown_<hostname>` exists and hasn't expired → stay on
   the page, but fire a higher-frequency nudge throttled by
   `strict_last_nudge_<hostname>` (default 90 s vs the regular 1 hr).
3. Otherwise → `chrome.tabs.update(tabId, { url:
   chrome-extension://…/strict/strict.html?return=<encoded URL> })`.

The strict page reads `?return`, renders the user's active goals
(each linked via the optional `workingUrl`), and exposes "Take me back
for 5 minutes" → writes `strict_cooldown_<hostname> = now + 5 min`
then navigates back. Cooldown duration + nudge frequency live on
`settings` (`strictModeCooldownMs` / `strictModeNudgeFrequencyMs`) so
they can be tuned per user without a rebuild.

Off by default. Essential pages (banking, healthcare, government)
short-circuit before the strict-mode branch via the static essential
filter in `extension/lib/essential-domains.js` AND the LLM's
`is_essential` flag — both must agree the page is non-essential before
strict mode redirects.

### Dashboard + on-demand summary

The options page is laid out as a three-column dashboard rather than a
tabbed form so the user can take in their state at a glance. Layout:

* **Left** — settings (profile + tone, backend URL/key, toggles for
  strict mode, audio nudges, nudge delivery, and the auto-summary time
  picker). Single Save button at the bottom.
* **Center** — goals (add form, active list, extract-from-notes).
* **Right** — stats: doughnut chart of today's category split (productive
  / neutral / off-track / essential), period selector + stacked-bar
  chart for the last N days (1 / 5 / 14), today's summary panel, and
  a collapsible recent-activity list at the bottom.

Time data lives in `chrome.storage.local["time_log_<YYYY-MM-DD>"]` —
written by `focus-tracker.endSession()` whenever any session ends, with
the bucket selected by `categoryForClassification()`. `focus_log_<date>`
still tracks per-goal PRODUCTIVE minutes (drives the celebration / break
notifications); `time_log_<date>` is the per-category total that the
charts read via `lib/stats.js`.

The summary panel exposes a **Summarize my day** button. Manual
invocations are capped at `SUMMARY_QUOTA_PER_DAY` (= 2) per local day
via `summary_quota_<date>` records (`{used, manual, auto}`); the auto
fallback alarm has its own slot tracked in the same record. Defaults:

* If the user clicks the button before the auto time → alarm sees
  `last_summary.date === today` on fire and skips.
* If the alarm fires twice in a day for any reason → the second call
  sees `quota.auto > 0` and skips (defense-in-depth against duplicate
  alarms during worker eviction + restart).
* If the manual call fails (network / 5xx / 429) → quota is **not**
  bumped — the user shouldn't lose a slot to a server error.

The auto-summary fire time is user-configurable via
`settings.autoSummaryTime` (HH:MM, default `AUTO_SUMMARY_DEFAULT_TIME`
= 20:00). Saving the setting sends `{type: "reschedule_daily_summary"}`
to the service worker so the existing `chrome.alarms` entry is
overwritten with the new `nextSummaryTime()`.

### Extract-from-notes (multi-person)

`POST /extract-goals` has two modes selected automatically by whether
`user_name` is supplied:

- **v1 (no `user_name`)** — `prompts/extract_goals_v1.txt`, returns
  every action item as a goal. The original behaviour, kept as a
  fallback so an extension that hasn't read settings can still call
  the endpoint.
- **v2 (`user_name` + optional `user_aliases`)** —
  `prompts/extract_goals_v2.txt`, the multi-person prompt. The LLM
  attributes each action item to a person, flags the user's items via
  `is_user`, and resolves relative-date phrasing ("Friday", "EOM",
  "May 15") against a server-computed `today_iso`.

The response shape is the same in both modes: `{goals: list[str],
all_items: list[ActionItem]}`. `goals` is the user-only subset (fed
into `/predict` unchanged); `all_items` is the full attributed list
(rendered in the options page's "Also extracted" section, empty in v1).
`ActionItem` items carry `due_date`, which the extension uses to
populate the new goal's `endDate` when the user adds it.

## Configuration sources of truth

There are three centralised config files. Anything tunable lives in one of
them; nothing should be hardcoded elsewhere.

| File | What goes here | Examples |
|------|----------------|----------|
| [`app/config.py`](../app/config.py) | Backend settings — every value an operator can override via env var. Reads `.env` via `pydantic-settings`. | `LLM_PROVIDER`, `RATE_LIMIT`, `MLFLOW_EXPERIMENT_NAME`, `MEMORY_COLLECTION_NAME`, `BYO_KEY_HEADER`. |
| [`app/constants.py`](../app/constants.py) | Backend pure-code constants — values that aren't env-tunable: enums, look-up tables, infrastructure paths the framework needs to know about. | `Classification`, `LLM_PER_CALL_COST_USD`, `GUARDED_ORIGIN_PATH_SKIP`. |
| [`extension/lib/config.js`](../extension/lib/config.js) | Every URL, magic number, and tunable in the Chrome extension. Defaults for user-overridable things; only values for things the user can't override (timeouts, throttle, denylists). | `DEFAULT_BACKEND_URL`, `THROTTLE_WINDOW_MS`, `MAX_STORED_EVENTS`, `BYO_KEY_HEADER`. |

Cross-process constants (the BYO-key header is the prominent example) are
duplicated in `app/config.py` and `extension/lib/config.js`; we keep them
in sync by hand and a build-time check is a future PR. Likewise
`app/utils/url.py` holds shared backend helpers (currently `domain_of`)
that more than one module needs.
