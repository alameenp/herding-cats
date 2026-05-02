"""Sanity checks for the two trivial baselines and the metrics they feed."""

from pathlib import Path

import pytest

from eval.baselines import DomainBlocklistBaseline, KeywordBaseline, get_baseline
from eval.metrics import accuracy, per_class_prf1, per_slice_accuracy, summarize
from eval.runner import evaluate, load_dataset


TOY = Path(__file__).parent / "fixtures" / "toy_dataset.jsonl"


# ---------------------------------------------------------------------------
# DomainBlocklistBaseline
# ---------------------------------------------------------------------------


def test_blocklist_marks_known_unproductive_domain():
    b = DomainBlocklistBaseline()
    r = b.classify(
        "https://twitter.com/elonmusk/status/123",
        "Elon Musk on X",
        ["Finish ML midterm"],
    )
    assert r["classification"] == "UNPRODUCTIVE"
    assert "twitter.com" in r["reason"]


def test_blocklist_returns_neutral_for_unknown_domain():
    b = DomainBlocklistBaseline()
    r = b.classify(
        "https://distill.pub/2021/gnn-intro",
        "A Gentle Introduction to GNNs",
        ["Study GNNs"],
    )
    assert r["classification"] == "NEUTRAL"


def test_blocklist_handles_subdomains():
    """`m.twitter.com` should be caught the same as `twitter.com`."""
    b = DomainBlocklistBaseline()
    r = b.classify("https://m.twitter.com/foo", "tweet", ["g"])
    assert r["classification"] == "UNPRODUCTIVE"


def test_blocklist_ignores_goals_entirely():
    """`tiktok.com` is unproductive even if the goal is `grow TikTok audience`
    — that's the whole point of this baseline being too dumb."""
    b = DomainBlocklistBaseline()
    r = b.classify("https://www.tiktok.com/foo", "video", ["grow TikTok audience"])
    assert r["classification"] == "UNPRODUCTIVE"


# ---------------------------------------------------------------------------
# KeywordBaseline
# ---------------------------------------------------------------------------


def test_keyword_marks_productive_when_title_overlaps_goal():
    b = KeywordBaseline()
    r = b.classify(
        "https://example.com/x",
        "Logistic Regression Hypothesis - Coursera",
        ["Finish Coursera ML week 3"],
    )
    assert r["classification"] == "PRODUCTIVE"
    assert "coursera" in r["reason"].lower()


def test_keyword_marks_neutral_when_no_overlap():
    b = KeywordBaseline()
    r = b.classify(
        "https://example.com/x",
        "Best dance moves 2026",
        ["Finish ML midterm"],
    )
    assert r["classification"] == "NEUTRAL"


def test_keyword_filters_out_stopwords():
    """Goal verbs like 'finish' and 'study' are stopwords — a page titled just
    'Finish' shouldn't be flagged productive against 'finish midterm'."""
    b = KeywordBaseline()
    r = b.classify(
        "https://example.com/x",
        "Finish line, marathon results",
        ["finish ML midterm"],
    )
    assert r["classification"] == "NEUTRAL"


# ---------------------------------------------------------------------------
# get_baseline factory
# ---------------------------------------------------------------------------


def test_get_baseline_resolves_known_names():
    assert isinstance(get_baseline("blocklist"), DomainBlocklistBaseline)
    assert isinstance(get_baseline("keyword"), KeywordBaseline)


def test_get_baseline_raises_on_unknown():
    with pytest.raises(ValueError):
        get_baseline("not-a-baseline")


# ---------------------------------------------------------------------------
# Metrics + runner end-to-end on the toy dataset
# ---------------------------------------------------------------------------


def test_evaluate_produces_per_record_predictions_and_summary():
    rows = load_dataset(TOY)
    assert len(rows) == 5
    b = DomainBlocklistBaseline()
    predictions, summary = evaluate(rows, b.classify)

    assert len(predictions) == 5
    assert {"id", "ground_truth", "predicted", "slice", "latency_ms"} <= set(
        predictions[0].keys()
    )
    assert "accuracy" in summary
    assert "per_class" in summary
    assert "per_slice" in summary


def test_metrics_accuracy_basic():
    rows = [
        {"ground_truth": "PRODUCTIVE", "predicted": "PRODUCTIVE"},
        {"ground_truth": "NEUTRAL", "predicted": "PRODUCTIVE"},
        {"ground_truth": "UNPRODUCTIVE", "predicted": "UNPRODUCTIVE"},
        {"ground_truth": "NEUTRAL", "predicted": "NEUTRAL"},
    ]
    assert accuracy(rows) == 0.75


def test_metrics_per_class_prf1():
    rows = [
        {"ground_truth": "PRODUCTIVE", "predicted": "PRODUCTIVE"},
        {"ground_truth": "PRODUCTIVE", "predicted": "NEUTRAL"},
        {"ground_truth": "NEUTRAL", "predicted": "PRODUCTIVE"},
    ]
    pc = per_class_prf1(rows)
    # PRODUCTIVE: tp=1, fp=1, fn=1 -> P=R=0.5, F1=0.5
    assert pc["PRODUCTIVE"]["precision"] == 0.5
    assert pc["PRODUCTIVE"]["recall"] == 0.5
    assert pc["PRODUCTIVE"]["f1"] == 0.5
    # UNPRODUCTIVE absent — zero everything, no division-by-zero
    assert pc["UNPRODUCTIVE"]["precision"] == 0.0
    assert pc["UNPRODUCTIVE"]["f1"] == 0.0


def test_metrics_per_slice_accuracy_groups_by_slice():
    rows = [
        {"ground_truth": "P", "predicted": "P", "slice": "a"},
        {"ground_truth": "P", "predicted": "N", "slice": "a"},
        {"ground_truth": "P", "predicted": "P", "slice": "b"},
    ]
    by_slice = per_slice_accuracy(rows)
    assert by_slice["a"]["accuracy"] == 0.5
    assert by_slice["a"]["n"] == 2
    assert by_slice["b"]["accuracy"] == 1.0
    assert by_slice["b"]["n"] == 1


def test_summarize_returns_expected_shape():
    rows = [
        {"ground_truth": "PRODUCTIVE", "predicted": "PRODUCTIVE", "slice": "x"},
        {"ground_truth": "NEUTRAL", "predicted": "NEUTRAL", "slice": "x"},
    ]
    s = summarize(rows)
    assert s["n"] == 2
    assert s["accuracy"] == 1.0
    assert "macro_f1" in s
    assert "per_class" in s
    assert "per_slice" in s
