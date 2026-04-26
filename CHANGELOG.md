# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- CI workflow (`.github/workflows/ci.yml`) running `pytest -m "not integration"` on push + PR against `main` on Python 3.11, plus advisory `ruff check` / `ruff format --check`.
- `pyproject.toml` with `[tool.ruff]` and `[tool.mypy]` sections; pre-commit config with ruff, ruff-format, and (non-strict) mypy hooks.
- `slowapi` rate limiting (default 60 req/min per IP, configurable via `RATE_LIMIT`); 429 responses on exceed.
- `prometheus-fastapi-instrumentator` exposing `/metrics`.
- `docs/architecture.md` with a data-flow diagram and failure-isolation table.

### Changed

- `readme.md` expanded with environment-variable table, provider-switch examples, RAG enable instructions, plugin guide pointer, and a troubleshooting section.

## [0.6.0]

### Added

- Failure-isolation guarantees: only an LLM-call failure surfaces as `503`. MLflow, server-side memory writes, and individual goal providers are wrapped so a single dependency dying never takes down `/predict`.
- New `/healthz` liveness probe (always 200).
- `LLM_TIMEOUT_S`, `HTTP_DEFAULT_TIMEOUT_S` settings; cloud LLM SDK calls and MLflow now have explicit timeouts.
- `tests/test_failure_isolation.py` — 7 scenarios proving each dependency can fail without affecting others, plus a 50-call concurrency test.

### Changed

- `app/model.py`: new `LLMUnavailable` exception. `classify()` raises it on LLM connectivity failure instead of silently returning a `NEUTRAL` fallback. Parse failures still fall back to `NEUTRAL`.
- `/health`: now returns `200` (`status="healthy"`) or `503` (`status="degraded"`) based on the LLM probe; new `llm_available: bool` field. Old string fields preserved for back-compat.

### Fixed

- W4: `/health` previously returned 200 even when the LLM was unreachable.
- W7: `test_classify_mlflow_log_failure_does_not_break_inference` — name and assertion were contradictory; assertion flipped to match the name now that the call site is wrapped.
- W6: tightened `assert r.status_code in (200, 422)` style assertions.

## [0.5.0]

### Added

- Client-side memory: `recent_events` field on `PredictRequest`. Personal context is built from the request body when present.
- New `POST /compact` endpoint that summarises a list of `RecentEvent`s into one summary per `(domain, classification)` group.
- `requirements-memory.txt` for self-hosters who want server-side ChromaDB.
- `tests/test_chromadb_optional.py` proving the server boots and serves `/predict` without `chromadb` installed.

### Changed

- `app/memory/retriever.py`: `build_personal_context(events)` is the new primary signature; `build_personal_context_from_store(store, query)` is the legacy server-side path.
- `app/memory/compactor.py`: new `compact_events(llm, events)` is what `/compact` uses; legacy `compact(store, days, llm)` internally calls the same summarization helper.
- ChromaDB telemetry disabled (W2).
- Dockerfile no longer installs `chromadb` (W3).

### Removed

- `chromadb` from `requirements.txt`. Self-hosters install it via `requirements-memory.txt`.

## [0.4.0]

### Added

- Google Gemini as a third cloud LLM provider (`GeminiProvider` in `app/llm/gemini.py`).
- Provider matrix test in `tests/test_llm_factory.py`.
- `tests/conftest.py` shim for the `google.genai` SDK so unit tests pass without it installed.

### Fixed

- W5: `is_available()` cache in Anthropic / OpenAI / Gemini providers now caches success only. A transient outage no longer locks the provider as down for the full TTL.

## [0.3.0]

### Added

- `app/goals/` package: pluggable goal-source providers (`static`, `canvas`, `jira`, `linear`, `google_calendar` stub) with `aggregator.collect_goals()` deduping by `(source, external_id)` and isolating per-provider failures.
- `GET /goals?providers=...` endpoint.
- `CONTRIBUTING-PLUGINS.md` for adding a new provider.

### Changed

- `PredictRequest.goals` is now optional. When omitted, goals are resolved via `request.providers` or `settings.DEFAULT_GOAL_PROVIDERS`.

## [0.2.0]

### Added

- RAG personalization layer behind `MEMORY_ENABLE` (off by default): `ChromaMemoryStore`, `compactor`, `scripts/compact_memory.py`.
- Tests covering store, retriever, compactor, and an integration test against a real ChromaDB.

## [0.1.0]

### Added

- Project hygiene + config: `.gitignore`, `.dockerignore`, `.env.example`, multi-stage `Dockerfile`, `pydantic-settings`-based config.
- `Classification` enum, `string.Template` prompt rendering, request validation.
- `dictConfig` logging in lifespan, `BackgroundTasks`-based MLflow logging.
- LLM provider abstraction (`OllamaProvider`, `AnthropicProvider`, `OpenAIProvider`).
- Initial test suite: unit, functional, concurrency.

[Unreleased]: https://github.com/To-B-Decided/mlops_project-/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/To-B-Decided/mlops_project-/releases/tag/v0.6.0
[0.5.0]: https://github.com/To-B-Decided/mlops_project-/releases/tag/v0.5.0
[0.4.0]: https://github.com/To-B-Decided/mlops_project-/releases/tag/v0.4.0
[0.3.0]: https://github.com/To-B-Decided/mlops_project-/releases/tag/v0.3.0
[0.2.0]: https://github.com/To-B-Decided/mlops_project-/releases/tag/v0.2.0
[0.1.0]: https://github.com/To-B-Decided/mlops_project-/releases/tag/v0.1.0
