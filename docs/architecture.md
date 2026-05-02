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
  popup/                 360px popup, vanilla CSS, design-system colours
                         (cream + sage). Reactive to storage changes.
  options/               Goals (textarea), backend URL + BYO key, recent
                         activity list. Tab routing via ?tab=... so the
                         popup links can deep-link to a section.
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
