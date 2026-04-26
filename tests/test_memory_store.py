"""Self-host (server-side memory) tests against a real ChromaDB persistent
client. Marked `integration` because they require ``pip install -r
requirements-memory.txt``."""

from datetime import datetime, timedelta, timezone

import pytest

from app.memory.event import ClassificationEvent
from app.memory.store import ChromaMemoryStore

pytestmark = pytest.mark.integration


def _ev(url, classification="PRODUCTIVE", ts=None, summary=False, page_title="t"):
    return ClassificationEvent(
        url=url,
        domain=url.split("/")[2] if "://" in url else url,
        page_title=page_title,
        goals=["g"],
        classification=classification,
        confidence=0.9,
        summary=summary,
        ts=ts or datetime.now(timezone.utc),
    )


@pytest.fixture
def store(tmp_path):
    return ChromaMemoryStore(path=str(tmp_path / "chroma"))


def test_add_and_query_round_trip(store):
    ev = _ev("https://arxiv.org/abs/2401.00001", page_title="Some ML paper")
    store.add(ev)
    hits = store.query("arxiv ML paper", k=3)
    assert len(hits) == 1
    assert hits[0].url == ev.url
    assert hits[0].classification == "PRODUCTIVE"


def test_query_respects_k(store):
    for i in range(5):
        store.add(_ev(f"https://x.com/{i}", page_title=f"t{i}"))
    assert len(store.query("x.com", k=2)) == 2
    assert len(store.query("x.com", k=10)) == 5


def test_query_empty_store_returns_empty_list(store):
    assert store.query("anything", k=3) == []


def test_purge_older_than_removes_old_events(store):
    old = _ev(
        "https://old.example/1",
        ts=datetime.now(timezone.utc) - timedelta(days=40),
    )
    fresh = _ev("https://fresh.example/1")
    store.add(old)
    store.add(fresh)
    purged = store.purge_older_than(days=30)
    assert purged == 1
    remaining = store.query("example", k=10)
    assert {h.url for h in remaining} == {"https://fresh.example/1"}


def test_list_older_than_returns_only_old(store):
    old = _ev("https://old.example/1", ts=datetime.now(timezone.utc) - timedelta(days=40))
    store.add(old)
    store.add(_ev("https://fresh.example/1"))
    listed = store.list_older_than(days=30)
    assert [e.url for e in listed] == ["https://old.example/1"]


def test_delete_ids(store):
    ev1 = _ev("https://a.example/1")
    ev2 = _ev("https://b.example/1")
    store.add(ev1)
    store.add(ev2)
    deleted = store.delete_ids([ev1.id])
    assert deleted == 1
    remaining = store.query("example", k=10)
    assert {h.url for h in remaining} == {"https://b.example/1"}
