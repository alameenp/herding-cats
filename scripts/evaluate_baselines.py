#!/usr/bin/env python3
"""Run both baseline classifiers against the eval dataset and log to MLflow.

Usage:
    python scripts/evaluate_baselines.py
    python scripts/evaluate_baselines.py --dataset path/to/other.jsonl

Each baseline becomes its own MLflow run (`baseline_blocklist` and
`baseline_keyword`) under the `focuslens_eval` experiment so they can be
compared side-by-side with the prompt evaluations from `evaluate_prompt.py`.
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

from eval.baselines import DomainBlocklistBaseline, KeywordBaseline
from eval.runner import (
    evaluate,
    load_dataset,
    print_summary,
    write_predictions_csv,
)

log = logging.getLogger(__name__)

EXPERIMENT = "focuslens_eval"


def _log_to_mlflow(run_name: str, summary: dict, predictions, baseline_name: str) -> None:
    mlflow.set_experiment(EXPERIMENT)
    with mlflow.start_run(run_name=run_name):
        mlflow.set_tag("kind", "baseline")
        mlflow.set_tag("baseline", baseline_name)
        mlflow.log_metric("accuracy", summary["accuracy"])
        mlflow.log_metric("macro_f1", summary["macro_f1"])
        mlflow.log_metric("n", summary["n"])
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


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--dataset", type=Path, default=_ROOT / "eval" / "dataset.jsonl")
    p.add_argument("--no-mlflow", action="store_true",
                   help="Skip MLflow logging (useful for tests).")
    args = p.parse_args(argv)

    if not args.dataset.exists():
        print(f"dataset not found: {args.dataset}", file=sys.stderr)
        return 2

    dataset = load_dataset(args.dataset)
    print(f"Loaded {len(dataset)} records from {args.dataset}")

    for baseline in (DomainBlocklistBaseline(), KeywordBaseline()):
        predictions, summary = evaluate(dataset, baseline.classify)
        print_summary(baseline.name, summary)
        if not args.no_mlflow:
            _log_to_mlflow(baseline.name, summary, predictions, baseline.name)

    return 0


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    sys.exit(main())
