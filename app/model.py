import json
import logging
import time

from app import mlflow_logger, ollama_client
from app.config import settings

log = logging.getLogger(__name__)

VALID_LABELS = {"PRODUCTIVE", "NEUTRAL", "UNPRODUCTIVE"}


def _extract_json(raw: str) -> dict:
    text = raw.strip()
    if text.startswith("```"):
        text = text.split("\n", 1)[1] if "\n" in text else text[3:]
        text = text.rsplit("```", 1)[0]
        text = text.strip()
    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1:
        raise ValueError("no JSON object found in response")
    return json.loads(text[start : end + 1])


def _normalize(parsed: dict) -> dict:
    classification = str(parsed.get("classification", "")).upper()
    if classification not in VALID_LABELS:
        classification = "NEUTRAL"
    matched = parsed.get("matched_goal")
    if matched in ("", "null", "None"):
        matched = None
    try:
        confidence = float(parsed.get("confidence", 0.0))
    except (TypeError, ValueError):
        confidence = 0.0
    confidence = max(0.0, min(1.0, confidence))
    return {
        "classification": classification,
        "matched_goal": matched,
        "confidence": confidence,
        "reason": str(parsed.get("reason", "")).strip(),
        "prompt_version": settings.PROMPT_VERSION,
    }


class FocusLensClassifier:
    def __init__(self):
        self.model_version = settings.PROMPT_VERSION
        self.prompt_path = settings.PROMPT_PATH
        self.template: str | None = None

    def load(self) -> None:
        mlflow_logger.configure()
        with open(self.prompt_path, "r") as f:
            self.template = f.read()

    def is_loaded(self) -> bool:
        return self.template is not None

    def check_ollama(self) -> bool:
        return ollama_client.is_available()

    def classify(self, url: str, page_title: str, goals: list[str]) -> dict:
        if not self.is_loaded():
            raise RuntimeError("classifier not loaded")

        goals_formatted = "\n".join("- " + g for g in goals)
        prompt = self.template.format(
            goals=goals_formatted, url=url, page_title=page_title
        )

        start = time.perf_counter()
        try:
            raw = ollama_client.generate(prompt)
            result = _normalize(_extract_json(raw))
        except Exception as e:
            log.warning("classification failed: %s", e)
            result = {
                "classification": "NEUTRAL",
                "matched_goal": None,
                "confidence": 0.0,
                "reason": f"classifier_error: {type(e).__name__}",
                "prompt_version": settings.PROMPT_VERSION,
            }
        latency_ms = (time.perf_counter() - start) * 1000.0

        mlflow_logger.log_classification(
            inputs={"url": url, "page_title": page_title, "goals": goals},
            output=result,
            latency_ms=latency_ms,
        )
        return result


classifier = FocusLensClassifier()
