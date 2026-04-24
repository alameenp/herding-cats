import logging

import mlflow

from app.config import settings

EXPERIMENT_NAME = "focuslens_classify"

log = logging.getLogger(__name__)


def configure() -> None:
    mlflow.set_tracking_uri(settings.MLFLOW_TRACKING_URI)
    mlflow.set_experiment(EXPERIMENT_NAME)


def log_classification(inputs: dict, output: dict, latency_ms: float) -> None:
    try:
        with mlflow.start_run():
            mlflow.log_params(
                {
                    "model_name": settings.MODEL_NAME,
                    "prompt_version": output.get(
                        "prompt_version", settings.PROMPT_VERSION
                    ),
                    "url": inputs["url"],
                    "page_title": inputs["page_title"],
                    "num_goals": len(inputs["goals"]),
                }
            )
            mlflow.set_tags(
                {
                    "classification": output.get("classification", "UNKNOWN"),
                    "matched_goal": output.get("matched_goal") or "none",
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
