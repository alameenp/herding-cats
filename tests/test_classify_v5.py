"""Acceptance tests for the v5 production classify prompt.

These don't drive a real LLM — they pin the *shape* of the prompt file
itself plus the rendering path so a future edit that accidentally drops
the nudge field or reintroduces $personal_context fails fast in CI.
"""

from pathlib import Path
from string import Template
from unittest.mock import MagicMock, patch

import pytest

from app.model import FocusLensClassifier

PROMPT_PATH = Path("prompts/classify_v5.txt")


@pytest.fixture(scope="module")
def prompt_text() -> str:
    return PROMPT_PATH.read_text()


@pytest.fixture
def loaded_v5_classifier():
    """A FocusLensClassifier pointed at prompts/classify_v5.txt with a
    fake LLM. Bypasses the global PROMPT_PATH setting so the test
    doesn't depend on .env / runtime config.
    """
    clf = FocusLensClassifier()
    clf.prompt_path = PROMPT_PATH
    with patch("app.model.get_provider", return_value=MagicMock()), patch(
        "app.model.mlflow_logger.configure"
    ):
        clf.load()
    return clf


# ---------------------------------------------------------------------------
# Prompt file shape — invariants that callers downstream depend on. If any
# of these change, the production /predict contract has changed and the
# eval methodology should be re-run.
# ---------------------------------------------------------------------------


def test_prompt_has_nudge_in_output_schema(prompt_text: str):
    # The closing JSON spec at the bottom of the prompt must include the
    # nudge field. If a refactor drops it, every UNPRODUCTIVE
    # classification silently loses its one-line message.
    assert '"nudge"' in prompt_text
    assert prompt_text.rstrip().endswith('}'), "JSON spec line should close the prompt"
    # Be explicit about the field appearing in the final spec block (not
    # just somewhere upstream in an example).
    final_block = prompt_text.rsplit("Respond with ONLY a JSON object", 1)[-1]
    assert '"nudge"' in final_block


def test_prompt_drops_personal_context_placeholder(prompt_text: str):
    # MEMORY_ENABLE is False in production, so $personal_context is dead
    # weight. v5 retired it; this asserts nothing slipped it back in.
    assert "$personal_context" not in prompt_text
    assert "Relevant history" not in prompt_text


def test_prompt_keeps_required_substitution_slots(prompt_text: str):
    # These slots are how _render_prompt parameterises each request.
    # Losing any one of them means the rendered prompt has a stray $name
    # token where data should be.
    for slot in ("$goals", "$url", "$page_title", "$user_name", "$tone"):
        assert slot in prompt_text, f"{slot} missing from v5 prompt"


def test_prompt_contains_three_new_heuristic_blocks(prompt_text: str):
    # The whole reason v5 exists. If one of these is dropped, the eval
    # regressions v5 was built to fix come back.
    assert "SOCIAL MEDIA HEURISTIC" in prompt_text
    assert "SKILL-BUILDING HEURISTIC" in prompt_text
    assert "LOGIN-PAGE RULE" in prompt_text


def test_prompt_carries_all_four_new_few_shot_examples(prompt_text: str):
    # Pin each example by a distinctive phrase from its body — the
    # numbering may shift if examples are reordered, but the URL/title
    # in each output block is unique.
    assert "linkedin.com/feed/" in prompt_text  # LinkedIn home feed
    assert "neetcode.io/practice" in prompt_text  # coding practice
    assert "leetcode.com/problems/two-sum" in prompt_text  # skill-building NEUTRAL
    assert "instagram.com/accounts/login" in prompt_text  # login-page rule


def test_every_few_shot_example_carries_a_nudge_field(prompt_text: str):
    # The output block of every EXAMPLE must include the nudge key —
    # even if its value is null. The LLM keys on shape; an example
    # without `"nudge"` would teach it that nudge is sometimes optional.
    example_lines = [
        line for line in prompt_text.splitlines() if line.startswith("Output:")
    ]
    assert example_lines, "no example outputs found — has the file shape changed?"
    for line in example_lines:
        assert '"nudge"' in line, f"example missing nudge field: {line}"


def test_design_notes_prefix_is_present(prompt_text: str):
    # Padding that lifts the static prefix above Gemini's 1,024-token
    # context-caching threshold. Removing it silently breaks caching.
    assert prompt_text.startswith("--- DESIGN NOTES (PROMPT v5) ---")
    assert "--- END DESIGN NOTES ---" in prompt_text


def test_prefix_sentinel_is_present_for_cache_split(prompt_text: str):
    # The classifier splits the prompt on the `$goals` placeholder
    # literal (see _PROMPT_PREFIX_SENTINEL in app/model.py). The
    # placeholder must appear exactly once so the split is unambiguous;
    # everything before it is the cacheable static prefix.
    sentinel = "$goals"
    assert prompt_text.count(sentinel) == 1


# ---------------------------------------------------------------------------
# Rendering path — proves _render_prompt + the new prefix-cache split
# work end-to-end against the real v5 file.
# ---------------------------------------------------------------------------


def test_rendered_v5_prompt_substitutes_all_slots(loaded_v5_classifier):
    rendered = loaded_v5_classifier._render_prompt(
        url="https://example.com/x",
        page_title="example title",
        goals=["finish midterm", "review paper"],
        personal_context="",  # v5 doesn't read this; passing for back-compat
        user_profile=None,
    )
    # No raw $name tokens leak out — every slot consumed.
    assert "$goals" not in rendered
    assert "$url" not in rendered
    assert "$page_title" not in rendered
    assert "$user_name" not in rendered
    assert "$tone" not in rendered
    # The data we passed actually lands in the rendered text.
    assert "finish midterm" in rendered
    assert "https://example.com/x" in rendered
    assert "example title" in rendered


def test_loaded_v5_classifier_captures_static_prefix(loaded_v5_classifier):
    # The classifier must populate _prompt_prefix from the file at
    # load(). Caching is wired to this attribute; if it's None the
    # whole optimisation no-ops.
    assert loaded_v5_classifier._prompt_prefix is not None
    # The prefix ends right before the `$goals` placeholder — i.e. the
    # prefix is everything UP TO the variable section.
    assert "$goals" not in loaded_v5_classifier._prompt_prefix


def test_call_llm_passes_prefix_to_provider(loaded_v5_classifier):
    # Drive _call_llm with a rendered prompt that starts with the
    # captured prefix; the provider should receive the suffix in
    # `prompt` and the prefix in `prompt_prefix`. Faithful to the
    # contract the Gemini provider relies on.
    prefix = loaded_v5_classifier._prompt_prefix
    fake_response = MagicMock()
    fake_response.text = '{"classification":"NEUTRAL","matched_goal":null,"confidence":0.5,"reason":"x","is_essential":false,"nudge":null}'
    loaded_v5_classifier.llm.generate = MagicMock(return_value=fake_response)

    rendered_prompt = prefix + "SUFFIX BODY HERE"
    loaded_v5_classifier._call_llm(rendered_prompt)

    loaded_v5_classifier.llm.generate.assert_called_once()
    call_kwargs = loaded_v5_classifier.llm.generate.call_args
    # Positional: the suffix-only goes as the bare prompt.
    assert call_kwargs.args[0] == "SUFFIX BODY HERE"
    # Keyword: the prefix gets routed via prompt_prefix=...
    assert call_kwargs.kwargs["prompt_prefix"] == prefix
