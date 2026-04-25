from unittest.mock import MagicMock, patch

import pytest
import requests

from app.goals.base import UserContext
from app.goals.linear import LinearProvider


def test_is_configured_requires_api_key():
    assert LinearProvider(api_key="").is_configured() is False
    assert LinearProvider(api_key="lin_key").is_configured() is True


def test_fetch_parses_assigned_issues():
    mock = MagicMock()
    mock.json.return_value = {
        "data": {
            "viewer": {
                "assignedIssues": {
                    "nodes": [
                        {
                            "id": "uuid-1",
                            "identifier": "ENG-1",
                            "title": "Land migration",
                            "dueDate": "2026-05-01",
                        },
                        {
                            "id": "uuid-2",
                            "identifier": "ENG-2",
                            "title": "Write doc",
                            "dueDate": None,
                        },
                        {"id": "uuid-3", "identifier": "ENG-3", "title": None},
                    ]
                }
            }
        }
    }
    mock.raise_for_status.return_value = None
    with patch("app.goals.linear.requests.post", return_value=mock) as post:
        goals = LinearProvider(api_key="lin_key").fetch(UserContext())

    assert [g.title for g in goals] == ["Land migration", "Write doc"]
    assert [g.external_id for g in goals] == ["ENG-1", "ENG-2"]
    assert all(g.source == "linear" for g in goals)

    headers = post.call_args.kwargs["headers"]
    assert headers["Authorization"] == "lin_key"
    assert "query" in post.call_args.kwargs["json"]


def test_fetch_propagates_http_error():
    mock = MagicMock()
    mock.raise_for_status.side_effect = requests.HTTPError()
    with patch("app.goals.linear.requests.post", return_value=mock):
        with pytest.raises(requests.HTTPError):
            LinearProvider(api_key="lin_key").fetch(UserContext())
