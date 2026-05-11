"""Goal extraction from free-form text.

Two prompt versions:
  v1 — single-person mode. Returns goals: list[str], no attribution.
  v2 — multi-person mode. Returns items with assignee + is_user + due_date.

Selection is automatic: a non-empty `user_name` triggers v2; otherwise
the extractor falls back to v1 (preserves backward compatibility for any
caller that hasn't started passing a user identity).
"""

from __future__ import annotations

import json
import logging
import re
from string import Template
from typing import Optional

from app.config import REPO_ROOT
from app.llm.base import LLMProvider
from app.model import LLMUnavailable
from app.schemas import ActionItem

log = logging.getLogger(__name__)

# Mirror PredictRequest.goals constraints so anything we hand back can be
# fed into /predict without further trimming.
_GOAL_MIN = 5
_GOAL_MAX = 200
_MAX_GOALS = 20

_PROMPT_PATH_V1 = REPO_ROOT / "prompts" / "extract_goals_v1.txt"
_PROMPT_PATH_V2 = REPO_ROOT / "prompts" / "extract_goals_v2.txt"
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_template_cache: dict[str, Template] = {}


def _load_template(version: str) -> Template:
    if version not in _template_cache:
        path = _PROMPT_PATH_V2 if version == "v2" else _PROMPT_PATH_V1
        _template_cache[version] = Template(path.read_text())
    return _template_cache[version]


def reset_for_tests() -> None:
    _template_cache.clear()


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
    """Strip leading bullet/number markers and collapse whitespace."""
    s = _WHITESPACE_RE.sub(" ", s).strip()
    s = re.sub(r"^[-*•\d.)\s]+", "", s).strip()
    return s


def _validate_goals(goals: list) -> list[str]:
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


def _coerce_date(value) -> Optional[str]:
    """Accept a YYYY-MM-DD string or null. Anything else (including the
    literal "null" or "ASAP" the LLM might emit when it didn't find a
    date) gets normalised to None so the schema doesn't reject the
    whole response."""
    if value is None:
        return None
    if not isinstance(value, str):
        return None
    s = value.strip()
    if not s or s.lower() in {"null", "none", "asap", "soon", "tbd"}:
        return None
    if not _DATE_RE.match(s):
        return None
    return s


def _validate_items(raw_items: list) -> list[ActionItem]:
    """Clean + length-filter + cap at _MAX_GOALS. Drops items with bad
    text but tolerates missing assignee / due_date / is_user (defaults
    apply). Output items are guaranteed to satisfy the ActionItem
    schema so the response can serialise without a validation error."""
    seen: set[str] = set()
    out: list[ActionItem] = []
    for raw in raw_items:
        if not isinstance(raw, dict):
            continue
        text = _clean(str(raw.get("text", "")))
        if not (_GOAL_MIN <= len(text) <= _GOAL_MAX):
            continue
        key = text.lower()
        if key in seen:
            continue
        seen.add(key)
        assignee = raw.get("assignee")
        if isinstance(assignee, str):
            assignee = assignee.strip()[:80] or None
        else:
            assignee = None
        out.append(
            ActionItem(
                text=text,
                assignee=assignee,
                is_user=bool(raw.get("is_user", False)),
                due_date=_coerce_date(raw.get("due_date")),
            )
        )
        if len(out) >= _MAX_GOALS:
            break
    return out


def _call_llm(llm: LLMProvider, prompt: str) -> dict:
    """Generate + JSON-parse, raising LLMUnavailable on generate failure
    and returning {} on parse failure (callers turn that into an empty
    response — annoying but not a 500)."""
    try:
        raw = llm.generate(prompt, json_mode=True).text
    except Exception as e:
        log.warning(
            "extract_generate_failed dep=llm op=generate exc=%s",
            type(e).__name__,
        )
        raise LLMUnavailable(str(e)) from e
    try:
        return _extract_json(raw)
    except Exception as e:
        log.warning(
            "extract_parse_failed dep=llm op=parse exc=%s",
            type(e).__name__,
        )
        return {}


def extract_goals_from_text(
    llm: LLMProvider,
    text: str,
    *,
    user_name: Optional[str] = None,
    user_aliases: Optional[list[str]] = None,
    today: Optional[str] = None,
) -> tuple[list[str], list[ActionItem]]:
    """Run one LLM call to extract goals.

    Returns `(goals, all_items)`:
      * `goals` — the user's items as plain strings, ready to feed
        /predict. In v1 this is every extracted item; in v2 it's only
        items where is_user=true.
      * `all_items` — the full attributed list (v2 only). Empty list in
        the v1 fallback path so the extension's "Also extracted" panel
        renders nothing rather than the user's own items twice.

    LLM call failures bubble as LLMUnavailable so the endpoint can
    return 503 (same contract as classify). Parse failures degrade to
    empty results.
    """
    if user_name and user_name.strip():
        return _extract_v2(llm, text, user_name, user_aliases or [], today)
    return _extract_v1(llm, text)


def _extract_v1(
    llm: LLMProvider, text: str
) -> tuple[list[str], list[ActionItem]]:
    template = _load_template("v1")
    prompt = template.safe_substitute(text=text)
    parsed = _call_llm(llm, prompt)
    raw_goals = parsed.get("goals", [])
    if not isinstance(raw_goals, list):
        log.warning(
            "extract_unexpected_shape: goals not a list, got %s",
            type(raw_goals).__name__,
        )
        return [], []
    return _validate_goals(raw_goals), []


def _extract_v2(
    llm: LLMProvider,
    text: str,
    user_name: str,
    user_aliases: list[str],
    today: Optional[str],
) -> tuple[list[str], list[ActionItem]]:
    template = _load_template("v2")
    prompt = template.safe_substitute(
        text=text,
        user_name=user_name.strip(),
        # Comma-join for the prompt — empty list renders as "" which is
        # the right "no aliases" signal to the model.
        user_aliases=", ".join(a for a in user_aliases if a and a.strip()),
        today=today or "(unknown)",
    )
    parsed = _call_llm(llm, prompt)
    raw_items = parsed.get("items", [])
    if not isinstance(raw_items, list):
        log.warning(
            "extract_unexpected_shape: items not a list, got %s",
            type(raw_items).__name__,
        )
        return [], []
    items = _validate_items(raw_items)
    # `goals` is the v1-shaped subset for /predict — only the user's
    # items, deduped, in their extracted order.
    goals = [it.text for it in items if it.is_user]
    return goals, items
