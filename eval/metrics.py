"""Metrics shared between the prompt and baseline evaluation scripts.

We don't pull in scikit-learn because mlflow already drags in pandas and we
want one extra dependency, not two. Hand-rolled precision/recall/F1 is ten
lines and avoids the version-pin gymnastics with mlflow's own sklearn.
"""

from __future__ import annotations

from collections import Counter, defaultdict
from typing import Iterable, Sequence

from app.constants import Classification

LABELS: tuple[str, ...] = tuple(c.value for c in Classification)


def confusion(rows: Iterable[dict]) -> dict[tuple[str, str], int]:
    """Build a (true, predicted) -> count map."""
    cm: Counter[tuple[str, str]] = Counter()
    for r in rows:
        cm[(r["ground_truth"], r["predicted"])] += 1
    return dict(cm)


def per_class_prf1(rows: Sequence[dict]) -> dict[str, dict[str, float]]:
    """Returns {label: {precision, recall, f1, support}} for each label.

    `support` is the number of ground-truth examples for that label.
    """
    out: dict[str, dict[str, float]] = {}
    for label in LABELS:
        tp = sum(1 for r in rows if r["ground_truth"] == label and r["predicted"] == label)
        fp = sum(1 for r in rows if r["ground_truth"] != label and r["predicted"] == label)
        fn = sum(1 for r in rows if r["ground_truth"] == label and r["predicted"] != label)
        support = tp + fn

        precision = tp / (tp + fp) if (tp + fp) else 0.0
        recall = tp / (tp + fn) if (tp + fn) else 0.0
        f1 = (
            2 * precision * recall / (precision + recall)
            if (precision + recall)
            else 0.0
        )
        out[label] = {
            "precision": precision,
            "recall": recall,
            "f1": f1,
            "support": float(support),
        }
    return out


def accuracy(rows: Sequence[dict]) -> float:
    if not rows:
        return 0.0
    correct = sum(1 for r in rows if r["ground_truth"] == r["predicted"])
    return correct / len(rows)


def per_slice_accuracy(rows: Sequence[dict]) -> dict[str, dict[str, float]]:
    """Returns {slice: {accuracy, n}}."""
    by_slice: dict[str, list[dict]] = defaultdict(list)
    for r in rows:
        by_slice[r.get("slice", "unknown")].append(r)
    return {
        slice_: {"accuracy": accuracy(rs), "n": float(len(rs))}
        for slice_, rs in by_slice.items()
    }


def macro_f1(per_class: dict[str, dict[str, float]]) -> float:
    return sum(per_class[l]["f1"] for l in LABELS) / len(LABELS)


def summarize(rows: Sequence[dict]) -> dict:
    """One-call summary used by both eval scripts and tests."""
    pc = per_class_prf1(rows)
    return {
        "n": len(rows),
        "accuracy": accuracy(rows),
        "macro_f1": macro_f1(pc),
        "per_class": pc,
        "per_slice": per_slice_accuracy(rows),
    }
