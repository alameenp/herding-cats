from datetime import datetime
from typing import Optional

import requests

from app.config import settings
from app.goals.base import Goal, UserContext, register


def _parse_iso(s: Optional[str]) -> Optional[datetime]:
    if not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None


@register("canvas")
class CanvasProvider:
    """Pulls upcoming Canvas LMS items via /api/v1/users/self/upcoming_events."""

    REQUEST_TIMEOUT_S = 10.0

    def __init__(self, token: Optional[str] = None, base_url: Optional[str] = None):
        self.token = token if token is not None else settings.CANVAS_TOKEN
        self.base_url = (base_url if base_url is not None else settings.CANVAS_BASE_URL).rstrip("/")

    def is_configured(self) -> bool:
        return bool(self.token and self.base_url)

    def fetch(self, user_ctx: UserContext) -> list[Goal]:
        r = requests.get(
            f"{self.base_url}/api/v1/users/self/upcoming_events",
            headers={"Authorization": f"Bearer {self.token}"},
            timeout=self.REQUEST_TIMEOUT_S,
        )
        r.raise_for_status()
        out: list[Goal] = []
        for item in r.json() or []:
            title = item.get("title") or item.get("name")
            if not title:
                continue
            due = _parse_iso(item.get("end_at") or item.get("start_at"))
            ext = item.get("id")
            out.append(
                Goal(
                    title=title,
                    source="canvas",
                    due=due,
                    external_id=str(ext) if ext is not None else None,
                )
            )
        return out
