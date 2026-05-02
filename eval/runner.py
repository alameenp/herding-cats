"""Glue between a classifier (LLM-backed or baseline) and the dataset.

Both `scripts/evaluate_prompt.py` and `scripts/evaluate_baselines.py` go
through `evaluate()` so the CSV columns and MLflow metric names stay
identical across runs and side-by-side comparison in the MLflow UI works.
"""

from __future__ import annotations

import csv
import json
import logging
import time
from pathlib import Path
from typing import Callable, Iterable

from eval.metrics import summarize

log = logging.getLogger(__name__)


def load_dataset(path: Path) -> list[dict]:
    rows: list[dict] = []
    with path.open() as f:
        for line_no, line in enumerate(f, start=1):
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError as e:
                log.warning("dataset_parse_skip line=%d exc=%s", line_no, e)
    return rows


def evaluate(
    dataset: Iterable[dict],
    classify_fn: Callable[[str, str, list[str]], dict],
) -> tuple[list[dict], dict]:
    """Run the classifier over each example and return (predictions, summary).

    `classify_fn(url, page_title, goals) -> {classification, confidence, ...}`.

    Errors are swallowed per-record — a single broken example shouldn't kill
    the whole eval. Skipped examples are not counted in the metrics.
    """
    predictions: list[dict] = []
    for ex in dataset:
        start = time.perf_counter()
        try:
            result = classify_fn(ex["url"], ex["page_title"], ex["goals"])
        except Exception as e:
            log.warning(
                "predict_failed id=%s exc=%s",
                ex.get("id"),
                type(e).__name__,
            )
            continue
        latency_ms = (time.perf_counter() - start) * 1000.0
        predictions.append(
            {
                "id": ex["id"],
                "slice": ex.get("slice", "unknown"),
                "url": ex["url"],
                "page_title": ex["page_title"],
                "goals": " | ".join(ex["goals"]),
                "ground_truth": ex["ground_truth"],
                "predicted": result["classification"],
                "matched_goal": result.get("matched_goal") or "",
                "confidence": float(result.get("confidence", 0.0)),
                "reason": result.get("reason", ""),
                "latency_ms": latency_ms,
            }
        )
    return predictions, summarize(predictions)


def write_predictions_csv(predictions: list[dict], out_path: Path) -> None:
    if not predictions:
        out_path.write_text("")
        return
    cols = list(predictions[0].keys())
    # `errors="replace"` so an LLM response containing an unpaired surrogate
    # (yes, llama3.2:3b does this occasionally) doesn't kill the whole eval
    # at log time — the offending char is replaced with U+FFFD and the run
    # finishes.
    with out_path.open("w", newline="", encoding="utf-8", errors="replace") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        for row in predictions:
            w.writerow(row)


def print_summary(name: str, summary: dict) -> None:
    print(f"\n=== {name} ===")
    print(f"  n={summary['n']}  accuracy={summary['accuracy']:.3f}  "
          f"macro_f1={summary['macro_f1']:.3f}")
    print("  per-class:")
    print(f"    {'label':<14} {'precision':>10} {'recall':>10} {'f1':>10} {'n':>6}")
    for label, m in summary["per_class"].items():
        print(
            f"    {label:<14} {m['precision']:>10.3f} {m['recall']:>10.3f}"
            f" {m['f1']:>10.3f} {int(m['support']):>6}"
        )
    print("  per-slice accuracy:")
    for slice_, m in sorted(summary["per_slice"].items()):
        print(f"    {slice_:<22} acc={m['accuracy']:.3f}  n={int(m['n'])}")
