from unittest.mock import MagicMock, patch

import pytest
import requests

from app.goals.base import UserContext
from app.goals.canvas import CanvasProvider


def test_is_configured_requires_token_and_base_url():
    assert CanvasProvider(token="", base_url="https://canvas.example").is_configured() is False
    assert CanvasProvider(token="t", base_url="").is_configured() is False
    assert CanvasProvider(token="t", base_url="https://canvas.example").is_configured() is True


def test_fetch_parses_upcoming_events():
    mock = MagicMock()
    mock.json.return_value = [
        {
            "id": 1,
            "title": "Read chapter 4",
            "end_at": "2026-05-01T10:00:00Z",
        },
        {"id": 2, "name": "Quiz", "start_at": "2026-05-02T09:00:00Z"},
        {"id": 3},  # no title — skipped
    ]
    mock.raise_for_status.return_value = None
    with patch("app.goals.canvas.requests.get", return_value=mock) as get:
        goals = CanvasProvider(token="t", base_url="https://canvas.example").fetch(UserContext())
    assert [g.title for g in goals] == ["Read chapter 4", "Quiz"]
    assert all(g.source == "canvas" for g in goals)
    assert goals[0].external_id == "1"
    assert goals[0].due is not None
    # Authorization header sent
    headers = get.call_args.kwargs["headers"]
    assert headers["Authorization"] == "Bearer t"


def test_fetch_propagates_http_error():
    mock = MagicMock()
    mock.raise_for_status.side_effect = requests.HTTPError()
    with patch("app.goals.canvas.requests.get", return_value=mock):
        with pytest.raises(requests.HTTPError):
            CanvasProvider(token="t", base_url="https://canvas.example").fetch(UserContext())
