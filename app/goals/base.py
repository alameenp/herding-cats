from datetime import datetime
from typing import Optional, Protocol, runtime_checkable

from pydantic import BaseModel, Field


class Goal(BaseModel):
    title: str
    source: str
    due: Optional[datetime] = None
    external_id: Optional[str] = None


class UserContext(BaseModel):
    """Per-request context handed to every provider's ``fetch``.

    Today only the static-goals slot is populated; expand as we learn what
    real providers need (e.g. user id, timezone).
    """

    static_goals: Optional[list[str]] = None


@runtime_checkable
class GoalProvider(Protocol):
    name: str

    def fetch(self, user_ctx: UserContext) -> list[Goal]: ...
    def is_configured(self) -> bool: ...


REGISTRY: dict[str, type] = {}


def register(name: str):
    def decorator(cls):
        cls.name = name
        REGISTRY[name] = cls
        return cls

    return decorator


def get_provider_class(name: str) -> type:
    if name not in REGISTRY:
        raise KeyError(f"unknown goal provider: {name!r}")
    return REGISTRY[name]
