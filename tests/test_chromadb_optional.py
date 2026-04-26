"""Critical proof that the server doesn't depend on ChromaDB.

Mocks ``import chromadb`` to raise ``ImportError`` and asserts:
  * the app boots cleanly when MEMORY_ENABLE=True (logs an error, falls back
    to no-memory mode rather than crashing)
  * /predict still serves with no recent_events
  * /predict still serves WITH recent_events (client-side memory path)
"""

import sys
from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.constants import Classification
from app.llm.base import LLMResponse
from app.main import app
from app.model import classifier


@pytest.fixture
def no_chromadb():
    """Make ``import chromadb`` raise ImportError for the duration of the test.

    Setting sys.modules[name] = None is the standard trick: Python raises
    ImportError immediately on `import name`, without searching sys.path.
    """
    saved = {}
    for k in list(sys.modules):
        if k == "chromadb" or k.startswith("chromadb."):
            saved[k] = sys.modules.pop(k)
    sys.modules["chromadb"] = None  # type: ignore[assignment]
    try:
        yield
    finally:
        sys.modules.pop("chromadb", None)
        sys.modules.update(saved)


def _fake_llm():
    fake = MagicMock()
    fake.generate.return_value = LLMResponse(
        text='{"classification":"NEUTRAL","matched_goal":null,"confidence":0.5,"reason":"r"}',
        model="m",
        latency_ms=1.0,
    )
    fake.is_available.return_value = True
    return fake


def setup_module():
    # Ensure the module-level classifier is loaded so /predict doesn't 503;
    # individual tests then patch .llm and .check_llm.
    with patch("app.model.get_provider", return_value=MagicMock()), patch(
        "app.model.mlflow_logger.configure"
    ):
        classifier.load()


def test_classifier_loads_with_memory_enabled_but_no_chromadb(
    no_chromadb, monkeypatch, caplog
):
    """MEMORY_ENABLE=True + chromadb missing must NOT crash. Logs error, sets
    self.memory = None, keeps serving."""
    monkeypatch.setattr("app.config.settings.MEMORY_ENABLE", True)

    import logging

    from app.model import FocusLensClassifier

    with patch("app.model.mlflow_logger.configure"), patch(
        "app.model.get_provider", return_value=_fake_llm()
    ), caplog.at_level(logging.ERROR, logger="app.model"):
        c = FocusLensClassifier()
        c.load()

    assert c.memory is None
    assert any("ChromaDB" in rec.message for rec in caplog.records)


def test_predict_works_without_chromadb_no_recent_events(no_chromadb):
    p1 = patch.object(classifier, "llm", _fake_llm())
    p2 = patch.object(classifier, "check_llm", return_value=True)
    p3 = patch("app.model.mlflow_logger.log_classification")
    p1.start()
    p2.start()
    p3.start()
    try:
        r = TestClient(app).post(
            "/predict",
            json={
                "url": "https://x.com",
                "page_title": "t",
                "goals": ["g"],
            },
        )
    finally:
        p1.stop()
        p2.stop()
        p3.stop()
    assert r.status_code == 200


def test_predict_works_without_chromadb_with_recent_events(no_chromadb):
    """Client-side memory path is the whole point — must work with no
    chromadb installed at all."""
    p1 = patch.object(classifier, "llm", _fake_llm())
    p2 = patch.object(classifier, "check_llm", return_value=True)
    p3 = patch("app.model.mlflow_logger.log_classification")
    p1.start()
    p2.start()
    p3.start()
    try:
        r = TestClient(app).post(
            "/predict",
            json={
                "url": "https://x.com",
                "page_title": "t",
                "goals": ["g"],
                "recent_events": [
                    {
                        "url": "https://twitter.com/feed",
                        "page_title": "Twitter",
                        "classification": Classification.UNPRODUCTIVE.value,
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                    }
                ],
            },
        )
    finally:
        p1.stop()
        p2.stop()
        p3.stop()
    assert r.status_code == 200
