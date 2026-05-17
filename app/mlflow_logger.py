import logging
import os

import mlflow

from app import mlflow_auth
from app.config import settings
from app.constants import compute_actual_cost_usd

log = logging.getLogger(__name__)


def configure() -> None:
    # MLflow's HTTP client honours these env vars for per-request timeouts.
    # Without them an unreachable tracking server can hang the whole request.
    # MLFLOW_HTTP_REQUEST_TIMEOUT must parse as int (mlflow 2.22+ stopped
    # accepting floats), so cast HTTP_DEFAULT_TIMEOUT_S=5.0 down to "5".
    os.environ.setdefault(
        "MLFLOW_HTTP_REQUEST_TIMEOUT", str(int(settings.HTTP_DEFAULT_TIMEOUT_S))
    )
    os.environ.setdefault("MLFLOW_HTTP_REQUEST_MAX_RETRIES", "1")
    mlflow.set_tracking_uri(settings.MLFLOW_TRACKING_URI)
    # Service-to-service auth for the hosted (HTTP) tracking server. No-op
    # for file:// URIs, which is the local-dev path. Must run BEFORE the
    # set_experiment call below — set_experiment hits the server.
    mlflow_auth.configure_auth_for_tracking_uri(settings.MLFLOW_TRACKING_URI)
    mlflow.set_experiment(settings.MLFLOW_EXPERIMENT_NAME)


# Privacy contract: this module logs ONLY anonymous metrics about the
# classification call. URL, page_title, and any hash derived from them are
# deliberately NOT logged here. URL/title leave the device only to reach the
# LLM; they are never persisted on our infrastructure (no MLflow, no DB, no
# logs). Eval-harness scripts under scripts/evaluate_*.py are a separate path
# — those run against a labelled dataset of URLs we own, not user data.
def _active_model_name() -> str:
    """Fallback resolution for the model name when the LLM response
    doesn't carry it. The primary source is now
    `output["model_used"]`, populated by `app/model.py` from the
    provider's own response. This function is the secondary path for
    legacy outputs (parse-failure fallbacks, older callers) where
    `model_used` is empty.

    `settings.MODEL_NAME` is the Ollama-era default (`llama3.2:3b`)
    that pre-dates the multi-provider abstraction; reading it directly
    means MLflow misreports "llama3.2:3b" on every Cloud-Run call
    served by Gemini, because production sets `LLM_PROVIDER=gemini`
    and `GEMINI_MODEL` but never overrides `MODEL_NAME`. Resolve via
    the provider switch so the model recorded matches the model that
    actually answered the request.
    """
    provider = (settings.LLM_PROVIDER or "ollama").lower()
    if provider == "gemini":
        return settings.GEMINI_MODEL or settings.MODEL_NAME
    if provider == "anthropic":
        return settings.ANTHROPIC_MODEL or settings.MODEL_NAME
    if provider == "openai":
        return settings.OPENAI_MODEL or settings.MODEL_NAME
    # ollama (default) and any unknown provider fall through to the
    # MODEL_NAME setting — the historical behaviour for the Ollama path.
    return settings.MODEL_NAME


def log_classification(inputs: dict, output: dict, latency_ms: float) -> None:
    try:
        # Cheap when the cached token is fresh; refreshes ~10 min before
        # the 1-hour ID-token expiry. No-op on local file:// tracking.
        mlflow_auth.refresh_token_if_needed()
        nested = mlflow.active_run() is not None
        with mlflow.start_run(nested=nested):
            mlflow.log_params(
                {
                    "model_name": output.get("model_used") or _active_model_name(),
                    # `llm_provider` is logged alongside so the MLflow UI
                    # makes the provider switch explicit — without it,
                    # "model_name=gemini-2.5-flash" alone leaves you
                    # guessing whether it came via Vertex / native API /
                    # something else.
                    "llm_provider": (settings.LLM_PROVIDER or "ollama").lower(),
                    "prompt_version": output.get(
                        "prompt_version", settings.PROMPT_VERSION
                    ),
                    "num_goals": len(inputs["goals"]),
                }
            )
            mlflow.set_tags(
                {
                    "classification": output.get("classification", "UNKNOWN"),
                    # Boolean presence flag — never the goal text itself,
                    # which can echo the user's project names.
                    "matched_goal_present": str(
                        bool(output.get("matched_goal"))
                    ).lower(),
                    # Essentiality tags so we can analyse how often each
                    # path fires in production. `essentiality_source` is
                    # "static_list" / "llm" / "none" (no nulls — MLflow
                    # tag values must be strings).
                    "is_essential": str(bool(output.get("is_essential", False))).lower(),
                    "essentiality_source": output.get("essentiality_source") or "none",
                    # Orthogonal boolean — distraction quality of the
                    # page regardless of classification. Boolean only,
                    # no user content; same privacy posture as the
                    # essentiality flags above.
                    "is_distracting": str(bool(output.get("is_distracting", False))).lower(),
                }
            )
            mlflow.log_metrics(
                {
                    "latency_ms": latency_ms,
                    "confidence": float(output.get("confidence", 0.0)),
                }
            )
            usage = output.get("usage")
            if usage:
                token_metrics: dict[str, float] = {}
                input_tokens = usage.get("input_tokens")
                output_tokens = usage.get("output_tokens")
                cached_tokens = usage.get("cached_input_tokens")
                if input_tokens is not None:
                    token_metrics["input_tokens"] = float(input_tokens)
                if output_tokens is not None:
                    token_metrics["output_tokens"] = float(output_tokens)
                if cached_tokens is not None:
                    token_metrics["cached_input_tokens"] = float(cached_tokens)
                if input_tokens:
                    token_metrics["cache_hit_rate"] = (
                        float(cached_tokens or 0) / float(input_tokens)
                    )
                if token_metrics:
                    mlflow.log_metrics(token_metrics)
                model_for_cost = output.get("model_used") or _active_model_name()
                cost = compute_actual_cost_usd(model_for_cost, usage)
                if cost is not None:
                    mlflow.log_metrics({"actual_cost_usd": float(cost)})
    except Exception as e:
        # MLflow being unreachable must not break inference
        log.warning("mlflow log failed: %s", e)


# Same privacy contract as log_classification: counts and latency only, no
# event content (no URLs, titles, summary text).
def log_compact(n_events: int, n_summaries: int, latency_ms: float) -> None:
    try:
        mlflow_auth.refresh_token_if_needed()
        nested = mlflow.active_run() is not None
        with mlflow.start_run(nested=nested):
            mlflow.log_params({"endpoint": "compact"})
            mlflow.log_metrics(
                {
                    "n_events": float(n_events),
                    "n_summaries": float(n_summaries),
                    "latency_ms": float(latency_ms),
                }
            )
    except Exception as e:
        log.warning("mlflow log_compact failed: %s", e)


_GLOSSARY_EXPERIMENT_NAME = "glossary_runs"


# Same privacy contract as the other endpoint loggers: counts and
# latency only. NEVER the term itself, the context window, or the LLM's
# definition output — those are personal browsing context. The
# `defined`/`synonyms_count` metrics are deliberately bounded shapes
# (0/1, small int) that don't leak content.
def log_glossary_generate(
    *,
    term_len: int,
    context_len: int,
    n_goals: int,
    defined: bool,
    synonyms_count: int,
    latency_ms: float,
) -> None:
    try:
        mlflow_auth.refresh_token_if_needed()
        client = mlflow.tracking.MlflowClient()
        exp = client.get_experiment_by_name(_GLOSSARY_EXPERIMENT_NAME)
        exp_id = (
            exp.experiment_id
            if exp is not None
            else client.create_experiment(_GLOSSARY_EXPERIMENT_NAME)
        )
        with mlflow.start_run(experiment_id=exp_id):
            mlflow.log_params({"endpoint": "glossary_generate"})
            mlflow.log_metrics(
                {
                    "term_len": float(term_len),
                    "context_len": float(context_len),
                    "n_goals": float(n_goals),
                    "defined": 1.0 if defined else 0.0,
                    "synonyms_count": float(synonyms_count),
                    "latency_ms": float(latency_ms),
                }
            )
    except Exception as e:
        log.warning("mlflow log_glossary_generate failed: %s", e)


_SUMMARY_EXPERIMENT_NAME = "summary_runs"


def log_summary(
    n_events: int,
    n_active_goals: int,
    total_focus_minutes: float,
    latency_ms: float,
    *,
    skipped: bool = False,
) -> None:
    """Log a /summary call to its own MLflow experiment so daily-summary
    runs don't clutter the per-classification experiment. The experiment
    is created lazily on first use."""
    try:
        mlflow_auth.refresh_token_if_needed()
        client = mlflow.tracking.MlflowClient()
        exp = client.get_experiment_by_name(_SUMMARY_EXPERIMENT_NAME)
        exp_id = (
            exp.experiment_id
            if exp is not None
            else client.create_experiment(_SUMMARY_EXPERIMENT_NAME)
        )
        # `experiment_id=` keeps the active-experiment global out of it —
        # the inference path's set_experiment("focuslens_classify") still
        # owns that pointer and isn't disturbed.
        with mlflow.start_run(experiment_id=exp_id):
            mlflow.log_params({"endpoint": "summary"})
            mlflow.set_tags({"skipped": str(bool(skipped)).lower()})
            mlflow.log_metrics(
                {
                    "n_events": float(n_events),
                    "n_active_goals": float(n_active_goals),
                    "total_focus_minutes": float(total_focus_minutes),
                    "latency_ms": float(latency_ms),
                }
            )
    except Exception as e:
        log.warning("mlflow log_summary failed: %s", e)
