#!/usr/bin/env python3
"""Run the LLM-backed classifier against the eval dataset and log to MLflow.

Usage:
    python scripts/evaluate_prompt.py --prompt v1
    python scripts/evaluate_prompt.py --prompt v2 --temperature 0.2

The script loads the prompt named `prompts/classify_<version>.txt`, configures
the classifier with the requested temperature, and runs every record through
`classify()`. Errors are swallowed per-record so one bad LLM response doesn't
abort the whole eval.

Each invocation produces a single MLflow run named
`eval_<version>_t<temperature>` under the `focuslens_eval` experiment.
"""

from __future__ import annotations

import argparse
import logging
import sys
import tempfile
from pathlib import Path

# Make the project root importable when running this file directly.
_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_ROOT))

import mlflow

from app.config import settings
from app.model import FocusLensClassifier
from eval.runner import (
    evaluate,
    load_dataset,
    print_summary,
    write_predictions_csv,
)

log = logging.getLogger(__name__)

EXPERIMENT = "focuslens_eval"


def _build_classifier(version: str, temperature: float) -> FocusLensClassifier:
    """Patch a fresh classifier to use the requested prompt + temperature.

    We mutate `settings` in place because that's how the rest of the app
    reads its config; the eval is the only thing running in this process so
    no other consumer is affected.
    """
    prompt_path = _ROOT / "prompts" / f"classify_{version}.txt"
    if not prompt_path.exists():
        raise FileNotFoundError(f"prompt not found: {prompt_path}")

    settings.PROMPT_VERSION = version
    settings.PROMPT_PATH = str(prompt_path)
    # Per-provider temperature is read at provider construction time. The
    # generic knob lives on settings; provider implementations honour it.
    settings.LLM_TEMPERATURE = temperature

    clf = FocusLensClassifier()
    clf.load()
    return clf


def _classify_fn(clf: FocusLensClassifier):
    """Adapter to the (url, page_title, goals) signature `evaluate` expects."""
    def fn(url: str, page_title: str, goals: list[str]) -> dict:
        return clf.classify(url, page_title, goals)
    return fn


def _log_to_mlflow(
    run_name: str,
    version: str,
    temperature: float,
    summary: dict,
    predictions,
) -> None:
    mlflow.set_experiment(EXPERIMENT)
    with mlflow.start_run(run_name=run_name):
        mlflow.set_tag("kind", "prompt_eval")
        mlflow.set_tag("prompt_version", version)
        mlflow.log_param("prompt_version", version)
        mlflow.log_param("temperature", temperature)
        mlflow.log_param("llm_provider", settings.LLM_PROVIDER)
        mlflow.log_metric("accuracy", summary["accuracy"])
        mlflow.log_metric("macro_f1", summary["macro_f1"])
        mlflow.log_metric("n", summary["n"])
        if predictions:
            avg_latency = sum(p["latency_ms"] for p in predictions) / len(predictions)
            mlflow.log_metric("avg_latency_ms", avg_latency)

        for label, m in summary["per_class"].items():
            mlflow.log_metric(f"precision_{label}", m["precision"])
            mlflow.log_metric(f"recall_{label}", m["recall"])
            mlflow.log_metric(f"f1_{label}", m["f1"])
            mlflow.log_metric(f"support_{label}", m["support"])
        for slice_, m in summary["per_slice"].items():
            mlflow.log_metric(f"slice_acc_{slice_}", m["accuracy"])
            mlflow.log_metric(f"slice_n_{slice_}", m["n"])

        with tempfile.TemporaryDirectory() as tmp:
            csv_path = Path(tmp) / "predictions.csv"
            write_predictions_csv(predictions, csv_path)
            mlflow.log_artifact(str(csv_path))
            prompt_path = _ROOT / "prompts" / f"classify_{version}.txt"
            mlflow.log_artifact(str(prompt_path))


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--prompt", default=settings.PROMPT_VERSION,
                   help="Prompt version (looks for prompts/classify_<version>.txt). "
                        f"Default: {settings.PROMPT_VERSION}.")
    p.add_argument("--temperature", type=float, default=0.0,
                   help="LLM temperature. Default 0.0 for repeatability.")
    p.add_argument("--dataset", type=Path, default=_ROOT / "eval" / "dataset.jsonl")
    p.add_argument("--no-mlflow", action="store_true",
                   help="Skip MLflow logging (useful for tests).")
    args = p.parse_args(argv)

    if not args.dataset.exists():
        print(f"dataset not found: {args.dataset}", file=sys.stderr)
        return 2

    dataset = load_dataset(args.dataset)
    print(f"Loaded {len(dataset)} records from {args.dataset}")
    print(f"Prompt: {args.prompt}, temperature: {args.temperature}, "
          f"provider: {settings.LLM_PROVIDER}")

    clf = _build_classifier(args.prompt, args.temperature)
    predictions, summary = evaluate(dataset, _classify_fn(clf))
    run_name = f"eval_{args.prompt}_t{args.temperature}"
    print_summary(run_name, summary)

    if not args.no_mlflow:
        _log_to_mlflow(run_name, args.prompt, args.temperature, summary, predictions)

    return 0


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    sys.exit(main())
