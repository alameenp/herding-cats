from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

from app.llm.base import LLMResponse
from app.memory.compactor import compact
from app.memory.event import ClassificationEvent


class _FakeStore:
    """In-memory MemoryStore good enough for compactor unit tests."""

    def __init__(self):
        self.events: dict[str, ClassificationEvent] = {}

    def add(self, event):
        self.events[event.id] = event

    def query(self, text, k=5):
        return list(self.events.values())[:k]

    def list_older_than(self, days):
        cutoff = datetime.now(timezone.utc) - timedelta(days=days)
        return [e for e in self.events.values() if e.ts < cutoff]

    def purge_older_than(self, days):
        old = self.list_older_than(days)
        for e in old:
            self.events.pop(e.id, None)
        return len(old)

    def delete_ids(self, ids):
        n = 0
        for i in ids:
            if self.events.pop(i, None) is not None:
                n += 1
        return n


def _seed_events(store, n=20):
    old_ts = datetime.now(timezone.utc) - timedelta(days=40)
    for i in range(n):
        domain = "twitter.com" if i % 2 == 0 else "arxiv.org"
        cls = "UNPRODUCTIVE" if domain == "twitter.com" else "PRODUCTIVE"
        store.add(
            ClassificationEvent(
                url=f"https://{domain}/{i}",
                domain=domain,
                page_title=f"page {i}",
                goals=["g"],
                classification=cls,
                confidence=0.7,
                ts=old_ts,
            )
        )


def _llm_returning(text):
    llm = MagicMock()
    llm.generate.return_value = LLMResponse(text=text, model="m", latency_ms=1.0)
    return llm


def test_compact_returns_zero_when_store_empty():
    assert compact(_FakeStore(), older_than_days=7, llm=_llm_returning("x")) == 0


def test_compact_returns_zero_when_no_old_events():
    store = _FakeStore()
    store.add(
        ClassificationEvent(
            url="https://fresh.example/1",
            domain="fresh.example",
            page_title="t",
            goals=[],
            classification="PRODUCTIVE",
            confidence=0.5,
        )
    )
    assert compact(store, older_than_days=7, llm=_llm_returning("x")) == 0
    assert len(store.events) == 1


def test_compact_groups_by_domain_and_class_and_creates_summaries():
    store = _FakeStore()
    _seed_events(store, n=20)
    llm = _llm_returning("user spends a lot of time here")
    n_summaries = compact(store, older_than_days=7, llm=llm)
    # two groups: (twitter.com, UNPRODUCTIVE) and (arxiv.org, PRODUCTIVE)
    assert n_summaries == 2
    assert llm.generate.call_count == 2

    summaries = [e for e in store.events.values() if e.summary]
    raw = [e for e in store.events.values() if not e.summary]
    assert len(summaries) == 2
    assert raw == []  # all originals deleted
    assert all(s.page_title == "user spends a lot of time here" for s in summaries)


def test_compact_skips_existing_summary_events():
    store = _FakeStore()
    old_ts = datetime.now(timezone.utc) - timedelta(days=40)
    store.add(
        ClassificationEvent(
            url="https://twitter.com/a",
            domain="twitter.com",
            page_title="t",
            goals=[],
            classification="UNPRODUCTIVE",
            confidence=0.5,
            ts=old_ts,
            summary=True,
        )
    )
    n = compact(store, older_than_days=7, llm=_llm_returning("x"))
    assert n == 0
    # the existing summary stays
    assert any(e.summary for e in store.events.values())


def test_compact_skips_group_when_llm_fails():
    store = _FakeStore()
    _seed_events(store, n=4)
    llm = MagicMock()
    llm.generate.side_effect = RuntimeError("llm down")
    n = compact(store, older_than_days=7, llm=llm)
    assert n == 0
    # originals still present because their group failed
    assert all(not e.summary for e in store.events.values())
    assert len(store.events) == 4
