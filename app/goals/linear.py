from datetime import datetime
from typing import Optional

import requests

from app.config import settings
from app.constants import LINEAR_GRAPHQL_URL
from app.goals.base import Goal, UserContext, register


def _parse_iso(s: Optional[str]) -> Optional[datetime]:
    if not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None


@register("linear")
class LinearProvider:
    """Pulls assigned, not-yet-done Linear issues via the GraphQL API."""

    GRAPHQL_URL = LINEAR_GRAPHQL_URL
    REQUEST_TIMEOUT_S = 10.0
    QUERY = """
        query {
          viewer {
            assignedIssues(
              filter: {state: {type: {nin: ["completed", "canceled"]}}}
              first: 50
            ) {
              nodes { id identifier title dueDate }
            }
          }
        }
    """

    def __init__(self, api_key: Optional[str] = None):
        self.api_key = api_key if api_key is not None else settings.LINEAR_API_KEY

    def is_configured(self) -> bool:
        return bool(self.api_key)

    def fetch(self, user_ctx: UserContext) -> list[Goal]:
        r = requests.post(
            self.GRAPHQL_URL,
            headers={"Authorization": self.api_key, "Content-Type": "application/json"},
            json={"query": self.QUERY},
            timeout=self.REQUEST_TIMEOUT_S,
        )
        r.raise_for_status()
        nodes = (
            r.json()
            .get("data", {})
            .get("viewer", {})
            .get("assignedIssues", {})
            .get("nodes", [])
            or []
        )
        out: list[Goal] = []
        for node in nodes:
            title = node.get("title")
            if not title:
                continue
            out.append(
                Goal(
                    title=title,
                    source="linear",
                    due=_parse_iso(node.get("dueDate")),
                    external_id=node.get("identifier") or node.get("id"),
                )
            )
        return out
