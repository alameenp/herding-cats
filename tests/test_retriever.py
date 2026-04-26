from datetime import datetime, timezone

from app.constants import Classification
from app.memory.event import ClassificationEvent
from app.memory.retriever import (
    build_personal_context,
    build_personal_context_from_store,
)
from app.schemas import RecentEvent


# --- events-based path (default for hosted deployments) ---


def _re(url, classification=Classification.PRODUCTIVE, reasoning=None):
    return RecentEvent(
        url=url,
        page_title="t",
        classification=classification,
        reasoning=reasoning,
        timestamp=datetime.now(timezone.utc),
    )


def test_build_context_empty_events_returns_empty_string():
    assert build_personal_context([]) == ""
    assert build_personal_context(None) == ""  # type: ignore[arg-type]


def test_build_context_formats_bullet_lines():
    events = [
        _re("https://x.com/a", classification=Classification.PRODUCTIVE),
        _re("https://y.com/b", classification=Classification.UNPRODUCTIVE),
    ]
    out = build_personal_context(events)
    assert out.startswith("User history:\n")
    assert "- https://x.com/a (PRODUCTIVE)" in out
    assert "- https://y.com/b (UNPRODUCTIVE)" in out


def test_build_context_includes_reasoning_when_present():
    events = [
        _re(
            "https://twitter.com/feed",
            classification=Classification.UNPRODUCTIVE,
            reasoning="not in goals",
        )
    ]
    out = build_personal_context(events)
    assert "— not in goals" in out


# --- store-based legacy path (self-host with ChromaDB) ---


class _FakeStore:
    def __init__(self, hits):
        self._hits = hits
        self.last_query = None
        self.last_k = None

    def query(self, text, k=5):
        self.last_query = text
        self.last_k = k
        return list(self._hits)


def _ce(url, classification="PRODUCTIVE", confidence=0.9, summary=False, page_title="t"):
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


def test_store_path_empty_returns_empty_string():
    assert build_personal_context_from_store(_FakeStore([]), "anything") == ""


def test_store_path_uses_query_and_k():
    store = _FakeStore([_ce("https://x.com/a")])
    build_personal_context_from_store(store, "https://x.com a-page", k=4)
    assert store.last_query == "https://x.com a-page"
    assert store.last_k == 4


def test_store_path_renders_summary_hits():
    hit = _ce(
        "https://twitter.com",
        classification="UNPRODUCTIVE",
        summary=True,
        page_title="user usually distracted on weekday mornings",
    )
    out = build_personal_context_from_store(_FakeStore([hit]), "q")
    assert "User history:" in out
    assert "summary:" in out
