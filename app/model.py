import json
import logging
import time
from string import Template
from typing import Optional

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
from app.schemas import RecentEvent, UserProfile
from app.utils.url import domain_of

# Defaults for the prompt's $user_name / $tone slots when the request
# omits a UserProfile. Keeps unauthenticated extension calls working.
_DEFAULT_USER_NAME = "you"
_DEFAULT_TONE = "gentle"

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
    # Defaults to False so an old prompt that omits the field still gives
    # a valid response. essentiality_source is None unless the LLM
    # actually said is_essential=true.
    is_essential = bool(parsed.get("is_essential", False))
    # Nudge is only meaningful for UNPRODUCTIVE classifications. We don't
    # nudge on goal-aligned (PRODUCTIVE) or normal-admin (NEUTRAL) pages,
    # so we strip any nudge the LLM produces in those cases — even a
    # well-meaning prompt might generate one and we want the contract to
    # hold regardless.
    raw_nudge = parsed.get("nudge")
    if raw_nudge in (None, "", "null", "None"):
        nudge: Optional[str] = None
    else:
        nudge = str(raw_nudge).strip()[:300] or None
    if classification != Classification.UNPRODUCTIVE.value:
        nudge = None
    return {
        "classification": classification,
        "matched_goal": matched,
        "confidence": confidence,
        "reason": str(parsed.get("reason", "")).strip(),
        "is_essential": is_essential,
        "essentiality_source": "llm" if is_essential else None,
        "nudge": nudge,
        "prompt_version": settings.PROMPT_VERSION,
    }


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
        user_profile: Optional[UserProfile] = None,
    ) -> dict:
        if not self.is_loaded():
            raise RuntimeError("classifier not loaded")

        personal_context = self._build_personal_context(url, page_title, recent_events)
        prompt = self._render_prompt(
            url, page_title, goals, personal_context, user_profile
        )
        raw, latency_ms = self._call_llm(prompt)
        result, succeeded = self._parse_result(raw)
        self._write_memory_if_legacy_mode(
            url, page_title, goals, result, succeeded, recent_events
        )
        self._log_mlflow_async(
            background_tasks, url, page_title, goals, result, latency_ms
        )
        return result

    # ------------------------------------------------------------------ #
    # Helpers. Each one does one thing and is independently unit-testable.
    # ------------------------------------------------------------------ #

    def _build_personal_context(
        self,
        url: str,
        page_title: str,
        recent_events: Optional[list[RecentEvent]],
    ) -> str:
        """Resolve the `$personal_context` block sent to the LLM.

        Priority: (a) client-supplied recent_events, (b) server-side ChromaDB
        when MEMORY_ENABLE and a store is loaded, (c) empty string.
        Memory-read failures are swallowed — no context is better than 503.
        """
        if recent_events:
            return build_personal_context(recent_events)
        if settings.MEMORY_ENABLE and self.memory is not None:
            try:
                return build_personal_context_from_store(
                    self.memory,
                    query=f"{url} {page_title}",
                    k=settings.MEMORY_TOP_K,
                )
            except Exception as e:
                log.warning(
                    "memory_read_failed dep=chromadb op=query exc=%s",
                    type(e).__name__,
                )
        return ""

    def _render_prompt(
        self,
        url: str,
        page_title: str,
        goals: list[str],
        personal_context: str,
        user_profile: Optional[UserProfile] = None,
    ) -> str:
        goals_formatted = "\n".join("- " + g for g in goals)
        # safe_substitute leaves unknown $name placeholders intact, so an
        # older v2 prompt without $user_name / $tone slots still renders.
        # When the request omits user_profile we fall back to "you" +
        # gentle so any v3 prompt's nudge instruction has values to use.
        user_name = user_profile.name if user_profile else _DEFAULT_USER_NAME
        tone = user_profile.tone if user_profile else _DEFAULT_TONE
        return self.template.safe_substitute(
            goals=goals_formatted,
            url=url,
            page_title=page_title,
            personal_context=personal_context,
            user_name=user_name,
            tone=tone,
        )

    def _call_llm(self, prompt: str) -> tuple[str, float]:
        """Run one LLM round-trip. Returns (raw_text, latency_ms).

        A failure here is an availability problem — propagate as
        LLMUnavailable so /predict can return 503. Parse failures are a
        different concern, handled in `_parse_result`.
        """
        start = time.perf_counter()
        try:
            raw = self.llm.generate(prompt, temperature=settings.LLM_TEMPERATURE).text
        except Exception as e:
            log.warning(
                "llm_generate_failed dep=llm op=generate exc=%s",
                type(e).__name__,
            )
            raise LLMUnavailable(str(e)) from e
        latency_ms = (time.perf_counter() - start) * 1000.0
        return raw, latency_ms

    def _parse_result(self, raw: str) -> tuple[dict, bool]:
        """Parse the LLM's response. Returns (result_dict, succeeded).

        On failure, returns a NEUTRAL fallback so the user still gets a
        response — the LLM did its job (it answered), it just answered badly.
        """
        try:
            return _normalize(_extract_json(raw)), True
        except Exception as e:
            log.warning(
                "llm_response_parse_failed dep=llm op=parse exc=%s",
                type(e).__name__,
            )
            fallback = {
                "classification": Classification.NEUTRAL.value,
                "matched_goal": None,
                "confidence": 0.0,
                "reason": f"classifier_error: {type(e).__name__}",
                "is_essential": False,
                "essentiality_source": None,
                "nudge": None,
                "prompt_version": settings.PROMPT_VERSION,
            }
            return fallback, False

    def _write_memory_if_legacy_mode(
        self,
        url: str,
        page_title: str,
        goals: list[str],
        result: dict,
        succeeded: bool,
        recent_events: Optional[list[RecentEvent]],
    ) -> None:
        """Persist the classification to server-side memory only when the
        legacy ChromaDB path is active. Client-side mode owns its own
        storage and skips this entirely."""
        if not succeeded:
            return
        if recent_events:
            return
        if not (settings.MEMORY_ENABLE and self.memory is not None):
            return
        try:
            self.memory.add(
                ClassificationEvent(
                    url=url,
                    domain=domain_of(url),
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

    def _log_mlflow_async(
        self,
        background_tasks: Optional[BackgroundTasks],
        url: str,
        page_title: str,
        goals: list[str],
        result: dict,
        latency_ms: float,
    ) -> None:
        """Hand the classification to MLflow without ever breaking inference.
        log_classification swallows its own errors; this extra try is for the
        rarer failure mode of not even being able to invoke the function."""
        log_args = (
            {"url": url, "page_title": page_title, "goals": goals},
            result,
            latency_ms,
        )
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


classifier = FocusLensClassifier()
