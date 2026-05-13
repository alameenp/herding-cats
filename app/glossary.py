"""LLM-backed term definition for the in-page glossary popup.

Mirrors app/extractor.py in shape — one LLM call per request, JSON-only
output, parse failures degrade to an empty response so a single bad LLM
reply doesn't 500 the endpoint. The endpoint in app/main.py owns abuse
checks, rate limiting, and MLflow logging; this module is the pure
"build prompt, call LLM, validate response" layer.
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
from app.schemas import GenerateDefinitionRequest, GenerateDefinitionResponse

log = logging.getLogger(__name__)

_PROMPT_PATH = REPO_ROOT / "prompts" / "define_term_v1.txt"
_template_cache: dict[str, Template] = {}

_DEFINITION_MAX = 1500
_EXAMPLE_MAX = 400
_SYNONYM_MAX = 60
_MAX_SYNONYMS = 3


def reset_for_tests() -> None:
    _template_cache.clear()


def _load_template() -> Template:
    if "v1" not in _template_cache:
        _template_cache["v1"] = Template(_PROMPT_PATH.read_text())
    return _template_cache["v1"]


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
    return _WHITESPACE_RE.sub(" ", s or "").strip()


def _call_llm(llm: LLMProvider, prompt: str) -> dict:
    """Generate + JSON-parse. Raises LLMUnavailable on generate failure
    so the endpoint can 503. Parse failure returns {} — the caller
    surfaces that as an empty definition rather than a 500."""
    try:
        raw = llm.generate(prompt, json_mode=True).text
    except Exception as e:
        log.warning(
            "glossary_generate_failed dep=llm op=generate exc=%s",
            type(e).__name__,
        )
        raise LLMUnavailable(str(e)) from e
    try:
        return _extract_json(raw)
    except Exception as e:
        log.warning(
            "glossary_parse_failed dep=llm op=parse exc=%s",
            type(e).__name__,
        )
        return {}


def _validate_synonyms(raw: object) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for s in raw:
        if not isinstance(s, str):
            continue
        cleaned = _clean(s)
        if not cleaned or len(cleaned) > _SYNONYM_MAX:
            continue
        key = cleaned.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(cleaned)
        if len(out) >= _MAX_SYNONYMS:
            break
    return out


def _validate_optional_str(value: object, max_len: int) -> Optional[str]:
    if value is None:
        return None
    if not isinstance(value, str):
        return None
    cleaned = _clean(value)
    if not cleaned:
        return None
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip()
    return cleaned


def generate_definition(
    llm: LLMProvider, req: GenerateDefinitionRequest
) -> GenerateDefinitionResponse:
    """Run one LLM call to define `req.term` given `req.context` and
    `req.goals`. Returns a response with the user-supplied term preserved
    (we never trust the LLM to echo it back — it's already been
    schema-validated) plus the model's definition/example/synonyms."""
    template = _load_template()
    goals_line = (
        " | ".join(g for g in req.goals if isinstance(g, str) and g.strip())
        or "(none)"
    )
    prompt = template.safe_substitute(
        term=_clean(req.term),
        context=_clean(req.context) or "(no surrounding context provided)",
        goals=goals_line,
    )
    parsed = _call_llm(llm, prompt)

    raw_definition = parsed.get("definition", "")
    if not isinstance(raw_definition, str):
        raw_definition = ""
    definition = _clean(raw_definition)
    if len(definition) > _DEFINITION_MAX:
        definition = definition[:_DEFINITION_MAX].rstrip()

    return GenerateDefinitionResponse(
        # Echo the user's term verbatim — `parsed["term"]` is informational
        # only and we don't trust the LLM to keep capitalisation/spelling.
        term=req.term.strip()[:100],
        definition=definition,
        example=_validate_optional_str(parsed.get("example"), _EXAMPLE_MAX),
        synonyms=_validate_synonyms(parsed.get("synonyms")),
    )
