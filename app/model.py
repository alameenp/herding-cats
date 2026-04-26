import json
import logging
import time
from string import Template
from typing import Optional
from urllib.parse import urlparse

from fastapi import BackgroundTasks

from app import mlflow_logger
from app.config import settings
from app.constants import VALID_LABELS, Classification
from app.llm.base import LLMProvider
from app.llm.factory import get_provider
from app.memory.event import ClassificationEvent
from app.memory.retriever import (
    build_personal_context,
    build_personal_context_from_store,
)
from app.memory.store import MemoryStore
from app.schemas import RecentEvent

log = logging.getLogger(__name__)


class LLMUnavailable(RuntimeError):
    """Raised when the LLM provider's generate() call fails (network, auth,
    rate limit, etc.). Distinct from a parse failure on the LLM's response,
    which is handled inline by returning a NEUTRAL fallback."""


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
        classification = Classification.NEUTRAL.value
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


def _domain_of(url: str) -> str:
    try:
        return urlparse(url).netloc or ""
    except Exception:
        return ""


class FocusLensClassifier:
    def __init__(self):
        self.prompt_version = settings.PROMPT_VERSION
        self.prompt_path = settings.prompt_path_resolved
        self.template: Optional[Template] = None
        self.llm: Optional[LLMProvider] = None
        self.memory: Optional[MemoryStore] = None

    def load(self) -> None:
        mlflow_logger.configure()
        with open(self.prompt_path, "r") as f:
            self.template = Template(f.read())
        self.llm = get_provider()
        if settings.MEMORY_ENABLE:
            try:
                from app.memory.store import ChromaMemoryStore
                self.memory = ChromaMemoryStore()
            except RuntimeError as e:
                # MEMORY_ENABLE=True but chromadb missing — log loudly and
                # continue in no-memory mode rather than failing startup.
                log.error(
                    "Server-side memory enabled but ChromaDB unavailable: %s. "
                    "Continuing without server-side memory.",
                    e,
                )
                self.memory = None

    def is_loaded(self) -> bool:
        return self.template is not None and self.llm is not None

    def check_llm(self) -> bool:
        return self.llm is not None and self.llm.is_available()

    def classify(
        self,
        url: str,
        page_title: str,
        goals: list[str],
        background_tasks: Optional[BackgroundTasks] = None,
        recent_events: Optional[list[RecentEvent]] = None,
    ) -> dict:
        if not self.is_loaded():
            raise RuntimeError("classifier not loaded")

        # Memory priority:
        #   (a) client-supplied recent_events
        #   (b) server-side ChromaDB (when MEMORY_ENABLE and self.memory loaded)
        #   (c) no personal context
        personal_context = ""
        if recent_events:
            personal_context = build_personal_context(recent_events)
        elif settings.MEMORY_ENABLE and self.memory is not None:
            try:
                personal_context = build_personal_context_from_store(
                    self.memory,
                    query=f"{url} {page_title}",
                    k=settings.MEMORY_TOP_K,
                )
            except Exception as e:
                log.warning(
                    "memory_read_failed dep=chromadb op=query exc=%s",
                    type(e).__name__,
                )

        goals_formatted = "\n".join("- " + g for g in goals)
        prompt = self.template.safe_substitute(
            goals=goals_formatted,
            url=url,
            page_title=page_title,
            personal_context=personal_context,
        )

        start = time.perf_counter()
        # 1) LLM call: a failure here is an availability problem and must
        #    propagate so /predict can return 503. Don't log to MLflow on this
        #    path — there's no result to record.
        try:
            raw = self.llm.generate(prompt).text
        except Exception as e:
            log.warning(
                "llm_generate_failed dep=llm op=generate exc=%s",
                type(e).__name__,
            )
            raise LLMUnavailable(str(e)) from e

        # 2) Response-parsing failure is a different problem — the LLM
        #    answered but produced unusable output. Fall back to NEUTRAL so
        #    the user still gets a response.
        succeeded = False
        try:
            result = _normalize(_extract_json(raw))
            succeeded = True
        except Exception as e:
            log.warning(
                "llm_response_parse_failed dep=llm op=parse exc=%s",
                type(e).__name__,
            )
            result = {
                "classification": Classification.NEUTRAL.value,
                "matched_goal": None,
                "confidence": 0.0,
                "reason": f"classifier_error: {type(e).__name__}",
                "prompt_version": settings.PROMPT_VERSION,
            }
        latency_ms = (time.perf_counter() - start) * 1000.0

        # Server-side memory write only happens when the legacy ChromaDB
        # path is active. Client-side mode owns its own storage.
        if (
            succeeded
            and not recent_events
            and settings.MEMORY_ENABLE
            and self.memory is not None
        ):
            try:
                self.memory.add(
                    ClassificationEvent(
                        url=url,
                        domain=_domain_of(url),
                        page_title=page_title,
                        goals=goals,
                        classification=result["classification"],
                        matched_goal=result["matched_goal"],
                        confidence=result["confidence"],
                    )
                )
            except Exception as e:
                log.warning(
                    "memory_write_failed dep=chromadb op=add_event exc=%s",
                    type(e).__name__,
                )

        log_args = (
            {"url": url, "page_title": page_title, "goals": goals},
            result,
            latency_ms,
        )
        # Belt-and-braces: log_classification swallows its own exceptions,
        # but if the function itself can't be invoked (e.g. patched in tests,
        # import-time error in a future refactor), we must not break inference.
        try:
            if background_tasks is not None:
                background_tasks.add_task(mlflow_logger.log_classification, *log_args)
            else:
                mlflow_logger.log_classification(*log_args)
        except Exception as e:
            log.warning(
                "mlflow_log_failed dep=mlflow op=log_classification exc=%s",
                type(e).__name__,
            )
        return result


classifier = FocusLensClassifier()
