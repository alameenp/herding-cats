import base64
from unittest.mock import MagicMock, patch

import pytest
import requests

from app.goals.base import UserContext
from app.goals.jira import JiraProvider


def test_is_configured_requires_url_email_token():
    assert JiraProvider(base_url="", email="e", api_token="t").is_configured() is False
    assert JiraProvider(base_url="u", email="", api_token="t").is_configured() is False
    assert JiraProvider(base_url="u", email="e", api_token="").is_configured() is False
    assert JiraProvider(base_url="u", email="e", api_token="t").is_configured() is True


def test_fetch_uses_basic_auth_and_parses_issues():
    mock = MagicMock()
    mock.json.return_value = {
        "issues": [
            {"key": "PROJ-1", "fields": {"summary": "Ship feature", "duedate": "2026-05-01"}},
            {"key": "PROJ-2", "fields": {"summary": "Fix bug", "duedate": None}},
            {"key": "PROJ-3", "fields": {"summary": None}},  # skipped
        ]
    }
    mock.raise_for_status.return_value = None
    with patch("app.goals.jira.requests.get", return_value=mock) as get:
        goals = JiraProvider(
            base_url="https://example.atlassian.net",
            email="me@example.com",
            api_token="apitoken",
            jql="project = PROJ",
        ).fetch(UserContext())

    assert [g.title for g in goals] == ["Ship feature", "Fix bug"]
    assert [g.external_id for g in goals] == ["PROJ-1", "PROJ-2"]
    assert all(g.source == "jira" for g in goals)
    assert goals[0].due is not None and goals[1].due is None

    headers = get.call_args.kwargs["headers"]
    expected = "Basic " + base64.b64encode(b"me@example.com:apitoken").decode()
    assert headers["Authorization"] == expected
    assert get.call_args.kwargs["params"]["jql"] == "project = PROJ"


def test_fetch_propagates_http_error():
    mock = MagicMock()
    mock.raise_for_status.side_effect = requests.HTTPError()
    with patch("app.goals.jira.requests.get", return_value=mock):
        with pytest.raises(requests.HTTPError):
            JiraProvider(
                base_url="u", email="e", api_token="t", jql="x"
            ).fetch(UserContext())
