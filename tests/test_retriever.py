from datetime import datetime, timezone

from app.memory.event import ClassificationEvent
from app.memory.retriever import build_personal_context


class _FakeStore:
    def __init__(self, hits):
        self._hits = hits
        self.last_query = None
        self.last_k = None

    def query(self, text, k=5):
        self.last_query = text
        self.last_k = k
        return list(self._hits)


def _ev(url, classification="PRODUCTIVE", confidence=0.9, summary=False, page_title="t"):
    return ClassificationEvent(
        url=url,
        domain=url.split("/")[2] if "://" in url else url,
        page_title=page_title,
        goals=[],
        classification=classification,
        confidence=confidence,
        summary=summary,
        ts=datetime.now(timezone.utc),
    )


def test_build_context_empty_store_returns_empty_string():
    assert build_personal_context(_FakeStore([]), "anything") == ""


def test_build_context_uses_query_and_k():
    store = _FakeStore([_ev("https://x.com/a")])
    build_personal_context(store, "https://x.com a-page", k=4)
    assert store.last_query == "https://x.com a-page"
    assert store.last_k == 4


def test_build_context_formats_bullet_lines():
    hits = [
        _ev("https://x.com/a", classification="PRODUCTIVE", confidence=0.9),
        _ev("https://y.com/b", classification="UNPRODUCTIVE", confidence=0.4),
    ]
    out = build_personal_context(_FakeStore(hits), "q", k=3)
    assert out.startswith("User history:\n")
    assert "- https://x.com/a (PRODUCTIVE, conf=0.90)" in out
    assert "- https://y.com/b (UNPRODUCTIVE, conf=0.40)" in out


def test_build_context_marks_summary_hits():
    hit = _ev(
        "twitter.com",
        classification="UNPRODUCTIVE",
        confidence=0.0,
        summary=True,
        page_title="user is usually distracted by twitter on weekday mornings",
    )
    out = build_personal_context(_FakeStore([hit]), "q")
    assert "summary:" in out
