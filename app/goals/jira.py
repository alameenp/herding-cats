import base64
from datetime import datetime
from typing import Optional

import requests

from app.config import settings
from app.goals.base import Goal, UserContext, register


def _parse_iso_date(s: Optional[str]) -> Optional[datetime]:
    if not s:
        return None
    try:
        return datetime.fromisoformat(s)
    except ValueError:
        return None


@register("jira")
class JiraProvider:
    """Pulls open Jira issues assigned to the current user via /rest/api/3/search."""

    REQUEST_TIMEOUT_S = 10.0

    def __init__(
        self,
        base_url: Optional[str] = None,
        email: Optional[str] = None,
        api_token: Optional[str] = None,
        jql: Optional[str] = None,
    ):
        self.base_url = (base_url if base_url is not None else settings.JIRA_BASE_URL).rstrip("/")
        self.email = email if email is not None else settings.JIRA_EMAIL
        self.api_token = api_token if api_token is not None else settings.JIRA_API_TOKEN
        self.jql = jql if jql is not None else settings.JIRA_JQL

    def is_configured(self) -> bool:
        return bool(self.base_url and self.email and self.api_token)

    def fetch(self, user_ctx: UserContext) -> list[Goal]:
        token = base64.b64encode(f"{self.email}:{self.api_token}".encode()).decode()
        r = requests.get(
            f"{self.base_url}/rest/api/3/search",
            params={"jql": self.jql, "maxResults": 50, "fields": "summary,duedate"},
            headers={"Authorization": f"Basic {token}", "Accept": "application/json"},
            timeout=self.REQUEST_TIMEOUT_S,
        )
        r.raise_for_status()
        out: list[Goal] = []
        for issue in r.json().get("issues", []) or []:
            fields = issue.get("fields") or {}
            summary = fields.get("summary")
            if not summary:
                continue
            out.append(
                Goal(
                    title=summary,
                    source="jira",
                    due=_parse_iso_date(fields.get("duedate")),
                    external_id=issue.get("key") or issue.get("id"),
                )
            )
        return out
