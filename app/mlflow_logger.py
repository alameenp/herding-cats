import hashlib
import logging

import mlflow

from app.config import settings

EXPERIMENT_NAME = "focuslens_classify"
URL_PARAM_MAX_CHARS = 400

log = logging.getLogger(__name__)


def configure() -> None:
    mlflow.set_tracking_uri(settings.MLFLOW_TRACKING_URI)
    mlflow.set_experiment(EXPERIMENT_NAME)


def _truncate(s: str, n: int) -> str:
    return s if len(s) <= n else s[: n - 1] + "…"


def log_classification(inputs: dict, output: dict, latency_ms: float) -> None:
    try:
        url_full = str(inputs.get("url", ""))
        url_param = _truncate(url_full, URL_PARAM_MAX_CHARS)
        url_hash = hashlib.sha256(url_full.encode("utf-8")).hexdigest()
        nested = mlflow.active_run() is not None
        with mlflow.start_run(nested=nested):
            mlflow.log_params(
                {
                    "model_name": settings.MODEL_NAME,
                    "prompt_version": output.get(
                        "prompt_version", settings.PROMPT_VERSION
                    ),
                    "url": url_param,
                    "page_title": inputs["page_title"],
                    "num_goals": len(inputs["goals"]),
                }
            )
            mlflow.set_tags(
                {
                    "classification": output.get("classification", "UNKNOWN"),
                    "matched_goal": output.get("matched_goal") or "none",
                    "url_sha256": url_hash,
                }
            )
            mlflow.log_metrics(
                {
                    "latency_ms": latency_ms,
                    "confidence": float(output.get("confidence", 0.0)),
                }
            )
    except Exception as e:
        # MLflow being unreachable must not break inference
        log.warning("mlflow log failed: %s", e)
