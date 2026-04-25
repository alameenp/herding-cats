from datetime import datetime, timezone
from typing import Optional
from uuid import uuid4

from pydantic import BaseModel, Field


class ClassificationEvent(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid4()))
    ts: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    url: str
    domain: str
    page_title: str
    goals: list[str] = Field(default_factory=list)
    classification: str
    matched_goal: Optional[str] = None
    confidence: float = 0.0
    summary: bool = False
