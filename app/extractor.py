"""Goal extraction from free-form text.

A focused single-purpose module rather than another method on the
classifier — the prompt and parsing concerns are different and we don't
want to grow `app/model.py` further.
"""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from string import Template
from typing import Optional

from app.config import REPO_ROOT
from app.llm.base import LLMProvider
from app.model import LLMUnavailable

log = logging.getLogger(__name__)

# Mirror PredictRequest.goals constraints so anything we hand back can be
# fed into /predict without further trimming.
_GOAL_MIN = 5
_GOAL_MAX = 200
_MAX_GOALS = 20

_PROMPT_PATH = REPO_ROOT / "prompts" / "extract_goals_v1.txt"
_template_cache: Optional[Template] = None


def _load_template() -> Template:
    """Read the prompt once and cache it. Reset by tests via reset_for_tests."""
    global _template_cache
    if _template_cache is None:
        _template_cache = Template(_PROMPT_PATH.read_text())
    return _template_cache


def reset_for_tests() -> None:
    global _template_cache
    _template_cache = None


def _extract_json(raw: str) -> dict:
    text = raw.strip()
    if text.startswith("```"):
        text = text.split("\n", 1)[1] if "\n" in text else text[3:]
        text = text.rsplit("```", 1)[0].strip()
    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1:
        raise ValueError("no JSON object found in response")
    return json.loads(text[start : end + 1])


_WHITESPACE_RE = re.compile(r"\s+")


def _clean(s: str) -> str:
    """Strip leading bullet/number markers and collapse whitespace.

    The LLM often returns "1. Finish X" or "- Review Y" even when asked
    for a flat list — we normalise rather than reject.
    """
    s = _WHITESPACE_RE.sub(" ", s).strip()
    s = re.sub(r"^[-*•\d.)\s]+", "", s).strip()
    return s


def _validate(goals: list) -> list[str]:
    """Coerce, clean, dedupe, and length-filter. Returns at most _MAX_GOALS."""
    seen: set[str] = set()
    out: list[str] = []
    for g in goals:
        if not isinstance(g, str):
            continue
        cleaned = _clean(g)
        if not (_GOAL_MIN <= len(cleaned) <= _GOAL_MAX):
            continue
        key = cleaned.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(cleaned)
        if len(out) >= _MAX_GOALS:
            break
    return out


def extract_goals_from_text(llm: LLMProvider, text: str) -> list[str]:
    """Run one LLM call to extract goal bullets.

    LLM call failures bubble as `LLMUnavailable` so the caller can return
    503 (same contract as classify). Parse failures degrade to an empty
    list — the user pasted text and got nothing useful, which is annoying
    but not a system error.
    """
    template = _load_template()
    prompt = template.safe_substitute(text=text)

    try:
        raw = llm.generate(prompt, json_mode=True).text
    except Exception as e:
        log.warning(
            "extract_generate_failed dep=llm op=generate exc=%s",
            type(e).__name__,
        )
        raise LLMUnavailable(str(e)) from e

    try:
        parsed = _extract_json(raw)
    except Exception as e:
        log.warning(
            "extract_parse_failed dep=llm op=parse exc=%s",
            type(e).__name__,
        )
        return []

    raw_goals = parsed.get("goals", [])
    if not isinstance(raw_goals, list):
        log.warning("extract_unexpected_shape: goals not a list, got %s", type(raw_goals).__name__)
        return []

    return _validate(raw_goals)
