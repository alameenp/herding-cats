"""End-to-end test for the evaluate_prompt CLI with a mocked LLM.

The point: prove the harness wires up correctly (loads the prompt, runs
classify per record, computes metrics, doesn't blow up) without spending
real LLM time.
"""

from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from app.llm.base import LLMResponse


TOY = Path(__file__).parent / "fixtures" / "toy_dataset.jsonl"


@pytest.fixture
def fake_llm_provider():
    """Provider that always returns a parseable PRODUCTIVE response."""
    fake = MagicMock()
    fake.generate.return_value = LLMResponse(
        text='{"classification":"PRODUCTIVE","matched_goal":"g","confidence":0.9,"reason":"r"}',
        model="fake",
        latency_ms=1.0,
    )
    fake.is_available.return_value = True
    return fake


def test_evaluate_prompt_runs_end_to_end_with_mocked_llm(
    fake_llm_provider, monkeypatch, capsys
):
    from scripts import evaluate_prompt

    with patch("app.model.get_provider", return_value=fake_llm_provider), patch(
        "app.model.mlflow_logger.configure"
    ), patch("app.model.mlflow_logger.log_classification"):
        rc = evaluate_prompt.main(
            [
                "--prompt",
                "v1",
                "--temperature",
                "0.0",
                "--dataset",
                str(TOY),
                "--no-mlflow",
            ]
        )

    assert rc == 0
    out = capsys.readouterr().out
    assert "Loaded 5 records" in out
    assert "eval_v1_t0.0" in out
    # Mocked LLM always says PRODUCTIVE; the toy fixture is 5 PRODUCTIVE
    # examples, so we expect 100% accuracy.
    assert "accuracy=1.000" in out


def test_evaluate_prompt_handles_unknown_prompt(monkeypatch, capsys):
    from scripts import evaluate_prompt

    fake_llm = MagicMock()
    fake_llm.is_available.return_value = True
    with patch("app.model.get_provider", return_value=fake_llm), patch(
        "app.model.mlflow_logger.configure"
    ):
        with pytest.raises(FileNotFoundError):
            evaluate_prompt.main(
                [
                    "--prompt",
                    "vNOPE",
                    "--dataset",
                    str(TOY),
                    "--no-mlflow",
                ]
            )


def test_evaluate_prompt_skips_records_when_classifier_raises(
    fake_llm_provider, capsys
):
    """If a single record blows up, the eval keeps going — broken examples
    must not abort the whole run."""
    from scripts import evaluate_prompt

    call_count = {"n": 0}

    def flaky_generate(*args, **kwargs):
        call_count["n"] += 1
        if call_count["n"] == 2:
            raise RuntimeError("simulated transient failure")
        return LLMResponse(
            text='{"classification":"PRODUCTIVE","matched_goal":"g","confidence":0.9,"reason":"r"}',
            model="fake",
            latency_ms=1.0,
        )

    fake_llm_provider.generate.side_effect = flaky_generate

    with patch("app.model.get_provider", return_value=fake_llm_provider), patch(
        "app.model.mlflow_logger.configure"
    ), patch("app.model.mlflow_logger.log_classification"):
        rc = evaluate_prompt.main(
            [
                "--prompt",
                "v1",
                "--dataset",
                str(TOY),
                "--no-mlflow",
            ]
        )

    assert rc == 0
    out = capsys.readouterr().out
    # 5 records, 1 failed -> n=4
    assert "n=4" in out
