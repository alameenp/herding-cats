"""End-of-day summary builder. The extension POSTs a SummaryRequest to
/summary at 8 PM local; we build a 3-paragraph honest review using the
LLM, with a `quiet day` short-circuit when there's no activity to review.

Kept deliberately stateless — no MLflow, no memory, no DB. The endpoint
in app/main.py owns logging and abuse checks; this module just turns the
request into the response.
"""

from __future__ import annotations

import json
import logging
from collections import Counter
from pathlib import Path
from string import Template
from typing import Optional
from urllib.parse import urlparse

from app.constants import Classification
from app.llm.base import LLMProvider
from app.schemas import SummaryRequest, SummaryResponse

log = logging.getLogger(__name__)

_DEFAULT_USER_NAME = "you"
_DEFAULT_TONE = "gentle"

_PROMPT_PATH = (
    Path(__file__).resolve().parent.parent / "prompts" / "summarize_day_v1.txt"
)
_PROMPT_VERSION = "summarize_day_v1"

# Cached at import; tests can clear via _reload_template_for_tests().
_template: Optional[Template] = None


def _load_template() -> Template:
    global _template
    if _template is None:
        _template = Template(_PROMPT_PATH.read_text(encoding="utf-8"))
    return _template


def _reload_template_for_tests() -> None:
    global _template
    _template = None


def _domain(url: str) -> str:
    try:
        host = urlparse(url).hostname or ""
        return host.lower()
    except Exception:
        return ""


def _off_track_summary(events) -> str:
    """Counter of UNPRODUCTIVE-event domains, one per line, descending.
    Returns 'none' when there are no off-track visits — the prompt
    relies on a literal-readable string here, not a Python repr."""
    counts = Counter(
        _domain(e.url)
        for e in events
        if e.classification == Classification.UNPRODUCTIVE.value and _domain(e.url)
    )
    if not counts:
        return "none"
    return "\n".join(
        f"- {domain}: {n}" for domain, n in counts.most_common()
    )


def _focus_log_summary(focus_log: dict) -> str:
    if not focus_log:
        return "none"
    # Sort by minutes desc so the most-focused goal leads.
    items = sorted(focus_log.items(), key=lambda kv: -float(kv[1] or 0))
    return "\n".join(f"- {goal}: {round(float(mins), 1)} min" for goal, mins in items)


def _active_goals_summary(goals: list[str]) -> str:
    if not goals:
        return "none"
    return "\n".join(f"- {g}" for g in goals)


def _extract_json(raw: str) -> dict:
    """Same pattern as app.model._extract_json — strips a markdown fence
    if present, then finds the first `{` and last `}` and json.loads what's
    between. Duplicated here (8 lines) so summarizer doesn't reach into
    a private helper from another module.
    """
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


def _normalize(parsed: dict) -> SummaryResponse:
    """Coerce the LLM's JSON into SummaryResponse, applying the same
    field caps the schema enforces so a verbose LLM doesn't 422 on us."""
    summary = str(parsed.get("summary", "")).strip()[:2000]
    wins_raw = parsed.get("wins") or []
    gaps_raw = parsed.get("gaps") or []
    wins = [str(w).strip()[:200] for w in wins_raw if str(w).strip()][:5]
    gaps = [str(g).strip()[:200] for g in gaps_raw if str(g).strip()][:3]
    suggestion = parsed.get("tomorrow_suggestion")
    if suggestion in (None, "", "null", "None"):
        suggestion = None
    else:
        suggestion = str(suggestion).strip()[:300] or None
    return SummaryResponse(
        summary=summary or "Quiet day — no review available.",
        wins=wins,
        gaps=gaps,
        tomorrow_suggestion=suggestion,
    )


def _quiet_day_response() -> SummaryResponse:
    return SummaryResponse(
        summary="Quiet day — no browsing activity recorded.",
        wins=[],
        gaps=[],
        tomorrow_suggestion=None,
    )


def summarize_day(llm: LLMProvider, request: SummaryRequest) -> SummaryResponse:
    """Build the daily review.

    Empty events → skip the LLM call entirely. There's nothing to
    summarise and the LLM would either hallucinate progress or produce
    awkward "your day was..." filler.

    LLM parse failure → fallback response with `summary` set to a
    generic note. We log the parse error but don't raise — the user
    gets a degraded review rather than a 500.
    """
    if not request.events:
        return _quiet_day_response()

    profile = request.user_profile
    user_name = profile.name if profile else _DEFAULT_USER_NAME
    tone = profile.tone if profile else _DEFAULT_TONE

    template = _load_template()
    prompt = template.safe_substitute(
        user_name=user_name,
        tone=tone,
        active_goals=_active_goals_summary(request.active_goals),
        focus_log=_focus_log_summary(request.focus_log),
        off_track_summary=_off_track_summary(request.events),
    )

    try:
        raw = llm.generate(prompt).text
    except Exception as e:
        log.warning(
            "summarizer_llm_failed dep=llm op=generate exc=%s",
            type(e).__name__,
        )
        return SummaryResponse(
            summary=(
                f"{user_name.capitalize()}'s day couldn't be reviewed — "
                "the LLM was unavailable. Try again later."
            ),
            wins=[],
            gaps=[],
            tomorrow_suggestion=None,
        )

    try:
        parsed = _extract_json(raw)
    except Exception as e:
        log.warning(
            "summarizer_parse_failed dep=llm op=parse exc=%s",
            type(e).__name__,
        )
        return SummaryResponse(
            summary=(
                f"{user_name.capitalize()}'s day was logged but the review "
                "couldn't be formatted. Raw summary unavailable."
            ),
            wins=[],
            gaps=[],
            tomorrow_suggestion=None,
        )

    return _normalize(parsed)
