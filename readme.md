# HerdingCats

Herding Cats is a Chrome extension that quietly notices when you've drifted from what you said you'd focus on, and gently nudges you back. It's positioned as **intentionally minimalist** — no streaks, no notification spam, no guilt-tripping. Just one signal when you drift.

**For who:** students, researchers, knowledge workers who set goals and lose hours to YouTube, Twitter, and rabbit holes.

**Differentiator:** every productivity tool blocks "distracting" sites globally. Ours is **goal-aware** — Twitter is unproductive when your goal is "finish ML midterm" but productive when your goal is "grow audience." We use an LLM to understand the user's actual goals, not a static blocklist.

See [`docs/architecture.md`](docs/architecture.md) for the data-flow diagram and failure-isolation table.

## Demo Video



https://github.com/user-attachments/assets/bbc0d128-5155-469e-be5a-5b73b39b9b7c


## Run locally

```bash
git clone https://github.com/To-B-Decided/mlops_project-.git
cd mlops_project-
conda create -n focuslens python=3.11
conda activate focuslens
pip install -r requirements-dev.txt
cp .env.example .env   # then edit the API keys you actually need
uvicorn app.main:app --reload
```

API at `http://localhost:8000`. Interactive docs at `http://localhost:8000/docs`.

## Run with Docker

```bash
docker build -t focuslens .
docker run --rm -p 8000:8000 --env-file .env focuslens
```

The image installs `requirements-cloud.txt` (FastAPI + Anthropic / OpenAI / Gemini SDKs). Server-side memory (ChromaDB) is **not** in the image; install separately for self-host (see [§ enable RAG](#enable-rag-self-host-server-side-memory)).

## Endpoints

| Path        | Method | Description                                                                                  |
|-------------|--------|----------------------------------------------------------------------------------------------|
| `/`         | GET    | Service info + endpoint list.                                                                |
| `/health`   | GET    | Readiness probe. **200** when LLM up + model loaded, **503** otherwise. Body shape identical for both codes. |
| `/healthz`  | GET    | Liveness probe. Always **200** as long as the process is running.                            |
| `/predict`  | POST   | Classify a browsing event against goals. Rate-limited per IP.                                |
| `/goals`    | GET    | Resolve goals from configured providers — preview for the extension popup.                   |
| `/compact`  | POST   | Summarise a list of `RecentEvent`s into one summary per `(domain, classification)` group.    |
| `/metrics`  | GET    | Prometheus metrics (request counts + latency histograms by handler).                         |

### Example `/predict` request

```bash
curl -X POST http://localhost:8000/predict \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://youtube.com/watch?v=abc",
    "page_title": "SARIMA Tutorial - YouTube",
    "goals": ["Finish ARIMA homework", "Review ML paper"]
  }'
```

```json
{
  "classification": "PRODUCTIVE",
  "matched_goal": "Finish ARIMA homework",
  "confidence": 0.92,
  "reason": "Page title matches ARIMA study goal",
  "prompt_version": "v1"
}
```

## Environment variables

Documented in [`.env.example`](.env.example) — copy to `.env` and edit. Summary:

| Var                            | Default                                              | Notes |
|--------------------------------|------------------------------------------------------|-------|
| `LLM_PROVIDER`                 | `ollama`                                             | `ollama` \| `anthropic` \| `openai` \| `gemini` |
| `OLLAMA_URL`                   | `http://localhost:11434`                             | Local Ollama server |
| `MODEL_NAME`                   | `llama3.2:3b`                                        | Ollama model tag |
| `OLLAMA_TIMEOUT_S`             | `60.0`                                               | Per-call timeout |
| `OLLAMA_HEALTH_TIMEOUT_S`      | `2.0`                                                | `/api/tags` probe |
| `ANTHROPIC_API_KEY` / `MODEL`  | empty / `claude-haiku-4-5-20251001`                  | Required when `LLM_PROVIDER=anthropic` |
| `OPENAI_API_KEY` / `MODEL`     | empty / `gpt-4o-mini`                                | Required when `LLM_PROVIDER=openai` |
| `GEMINI_API_KEY` / `MODEL`     | empty / `gemini-2.0-flash`                           | Required when `LLM_PROVIDER=gemini` |
| `LLM_TIMEOUT_S`                | `60.0`                                               | Cloud LLM SDK timeout |
| `HTTP_DEFAULT_TIMEOUT_S`       | `5.0`                                                | Non-LLM external calls (MLflow, etc.) |
| `MLFLOW_TRACKING_URI`          | `file:./mlruns`                                      | Set to your tracking server URL for shared runs |
| `PROMPT_VERSION` / `PROMPT_PATH` | `v1` / `prompts/classify_v1.txt`                   | Prompt template file |
| `CORS_ALLOWED_ORIGINS`         | `chrome-extension://*,http://localhost:*`            | CSV of origins (wildcards supported) |
| `MEMORY_ENABLE`                | `false`                                              | Server-side ChromaDB on/off (see [§ RAG](#enable-rag-self-host-server-side-memory)) |
| `MEMORY_DB_PATH`               | `./memory_db`                                        | ChromaDB persistent path |
| `MEMORY_TOP_K`                 | `3`                                                  | Hits per retrieval |
| `MEMORY_RETENTION_DAYS`        | `30`                                                 | Used by the compactor |
| `DEFAULT_GOAL_PROVIDERS`       | `static`                                             | CSV; what `/predict` and `/goals` use when no `providers` is supplied |
| `CANVAS_BASE_URL` / `CANVAS_TOKEN` | empty                                            | Required when `canvas` is in providers |
| `JIRA_BASE_URL` / `JIRA_EMAIL` / `JIRA_API_TOKEN` / `JIRA_JQL` | empty / default JQL | Required when `jira` is in providers |
| `LINEAR_API_KEY`               | empty                                                | Required when `linear` is in providers |
| `RATE_LIMIT`                   | `60/minute`                                          | Per-IP. Empty disables. |

## Switching LLM providers

Just set `LLM_PROVIDER`. The factory in [`app/llm/factory.py`](app/llm/factory.py) lazily imports the provider, so users on Ollama don't pay the cloud-SDK import cost.

```bash
# Ollama (local, default)
LLM_PROVIDER=ollama uvicorn app.main:app

# Anthropic
LLM_PROVIDER=anthropic ANTHROPIC_API_KEY=sk-ant-… uvicorn app.main:app

# OpenAI
LLM_PROVIDER=openai OPENAI_API_KEY=sk-… uvicorn app.main:app

# Gemini (cheapest cloud option as of late 2025)
LLM_PROVIDER=gemini GEMINI_API_KEY=… uvicorn app.main:app
```

A wrong API key surfaces as `RuntimeError` at startup (so misconfig fails fast). A network failure during `/predict` returns `503` with `LLM unavailable: …` — `/predict` will not silently degrade to `NEUTRAL` on connectivity errors.

## Enable RAG (self-host server-side memory)

Personal context can come from two places. **Client-side memory is the default** for hosted deployments — the Chrome extension caches recent classifications in `chrome.storage.local` and ships relevant ones in the `recent_events` field of `/predict`. No server-side state, multi-tenant friendly.

If you self-host and want a server-side vector store too:

```bash
pip install -r requirements-memory.txt   # adds chromadb
# .env:
MEMORY_ENABLE=true
MEMORY_DB_PATH=./memory_db
MEMORY_TOP_K=3
```

`/predict` priority: `recent_events` from the request body wins; otherwise ChromaDB is queried; otherwise no personal context. Compaction (collapse old events into per-(domain, classification) summaries) is exposed as `POST /compact` for the extension and as a CLI:

```bash
python -m scripts.compact_memory --days 7
```

## Adding a goal provider

`app/goals/` is a tiny plugin system. To wire up a new source (e.g. Notion, GitHub Issues), see [`CONTRIBUTING-PLUGINS.md`](CONTRIBUTING-PLUGINS.md). Short version:

1. Create `app/goals/<name>.py`. Decorate the class with `@register("<name>")`. Implement `is_configured() -> bool` and `fetch(user_ctx: UserContext) -> list[Goal]`.
2. Add the import to `app/goals/__init__.py` so the decorator runs.
3. Add any required env vars to `app/config.py` and `.env.example`.
4. Mirror the existing per-provider tests under `tests/test_goals_<name>.py` (HTTP fully mocked).

The aggregator catches every per-provider failure (unknown name, init error, unconfigured, fetch raise) and just skips with a warning — a flaky Jira can never take down a request that also asked for `static`.

## Troubleshooting

**`/predict` returns 503 with "LLM provider not available"**
- Check `LLM_PROVIDER` and the matching API key / Ollama URL.
- For Ollama, hit `http://localhost:11434/api/tags` directly to confirm it's up.
- For cloud, hit `/health` — body's `llm_status` is `"connected"` or `"disconnected"`.

**`/predict` returns 422 "no goals available"**
- Either pass `goals` in the request body, or set `providers` (or `DEFAULT_GOAL_PROVIDERS`) to a configured provider that returns goals.

**`/predict` returns 429 "rate limit exceeded"**
- Default is 60/min per IP. Bump `RATE_LIMIT` (slowapi syntax, e.g. `120/minute`) or set `RATE_LIMIT=""` to disable.

**Tests fail with `ModuleNotFoundError: No module named 'chromadb'`**
- Don't install `requirements-memory.txt` for the unit-test run. ChromaDB-requiring tests are marked `@pytest.mark.integration` and excluded by default. If you want to run them: `pip install -r requirements-memory.txt && pytest -m integration`.

**Tests fail with `ModuleNotFoundError: No module named 'anthropic'` (or openai/google)**
- The conftest shim should handle this. If you've recently added a new test that imports a provider directly, make sure the shim in `tests/conftest.py` covers it.

**MLflow is unreachable but `/predict` works fine**
- That's intentional. MLflow logging is best-effort; failures are swallowed and logged at WARNING. Look for `mlflow_log_failed` in the server logs.

**Docker image is too big**
- Confirm `requirements-memory.txt` isn't being installed in the image. The runtime should only install `requirements.txt` + `requirements-cloud.txt`.

## Development

```bash
pip install -r requirements-dev.txt
pre-commit install                # optional but recommended
pytest                            # default options skip integration tests
pytest -m "not integration and not functional"   # explicit
pytest -m integration             # requires requirements-memory.txt + a real Ollama
```

CI runs the same `pytest -m "not integration"` on Python 3.11 against every PR. See [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

Pushes to `main` auto-deploy the FastAPI backend to Cloud Run after CI passes — see [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) and [`docs/deploy.md` § Automatic deploys](docs/deploy.md#automatic-deploys-cd) for the smoke-test + rollback flow and the required repo secrets.
