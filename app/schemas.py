from datetime import datetime
from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.constants import Classification


class RecentEvent(BaseModel):
    """A past classification supplied by the client (e.g. the Chrome extension's
    chrome.storage.local cache). Used to build personal context per-request,
    no server-side storage required."""

    url: str = Field(..., max_length=2048)
    page_title: str = Field(..., max_length=500)
    classification: Classification
    reasoning: Optional[str] = Field(None, max_length=500)
    timestamp: datetime


class PredictRequest(BaseModel):
    url: str = Field(
        ...,
        max_length=2048,
        examples=["https://youtube.com/watch?v=abc123"],
    )
    page_title: str = Field(
        ...,
        max_length=500,
        examples=["SARIMA Tutorial - YouTube"],
    )
    goals: Optional[list[str]] = Field(
        None,
        min_length=1,
        max_length=20,
        examples=[["Finish ARIMA homework", "Review ML paper"]],
    )
    providers: Optional[list[str]] = Field(
        None,
        examples=[["static", "canvas"]],
    )
    recent_events: Optional[list[RecentEvent]] = Field(
        default=None,
        max_length=20,
    )

    @field_validator("goals")
    @classmethod
    def _check_goal_lengths(cls, v: Optional[list[str]]) -> Optional[list[str]]:
        if v is None:
            return v
        for i, g in enumerate(v):
            if not isinstance(g, str):
                raise ValueError(f"goals[{i}] must be a string")
            if len(g) < 1 or len(g) > 200:
                raise ValueError(f"goals[{i}] must be 1..200 chars")
        return v


class PredictResponse(BaseModel):
    classification: Classification = Field(..., examples=["PRODUCTIVE"])
    matched_goal: Optional[str] = Field(None, examples=["Finish ARIMA homework"])
    confidence: float = Field(..., examples=[0.92])
    reason: str = Field(..., examples=["Page title matches ARIMA study goal"])
    prompt_version: str = Field(..., examples=["v1"])
    # Essentiality is orthogonal to PRODUCTIVE/NEUTRAL/UNPRODUCTIVE — a
    # "this is your bank statement" page is not a productivity question.
    # When True the extension shows an "Essential — no nudge" pill and
    # suppresses any notification.
    is_essential: bool = Field(
        False,
        description=(
            "True if the LLM identified this page as an essential service "
            "(banking, government, healthcare, payment, etc.). The static "
            "extension-side filter sets this too; the source is recorded "
            "in `essentiality_source`."
        ),
    )
    # `null` when not essential. `static_list` for hits caught by the
    # extension's hand-curated denylist; `llm` for the long-tail catches
    # (regional banks, niche health portals, country-specific gov).
    essentiality_source: Optional[Literal["static_list", "llm"]] = Field(
        None,
        description="How essentiality was determined. null when not essential.",
    )


class CompactRequest(BaseModel):
    events: list[RecentEvent] = Field(..., min_length=1, max_length=200)


class CompactResponse(BaseModel):
    summaries: list[str]


class HealthResponse(BaseModel):
    # Empty `protected_namespaces` lets us keep the `model_loaded` and
    # `llm_model` fields without tripping pydantic's "model_"
    # protected-namespace warning.
    model_config = ConfigDict(populate_by_name=True, protected_namespaces=())

    # "healthy" when the LLM probe succeeds and the model is loaded;
    # "degraded" otherwise. The HTTP status code carries the same signal
    # (200 vs 503) for clients that prefer to read it directly.
    status: str = Field(..., examples=["healthy"])
    # True iff the configured provider's is_available() probe succeeded.
    # Named `llm_connected` (not the older `llm_available`) because
    # "available" was ambiguous between "reachable" and "configured".
    llm_connected: bool = Field(..., examples=[True])
    llm_provider: str = Field(..., examples=["gemini"])
    llm_model: str = Field(..., examples=["gemini-2.0-flash"])
    model_loaded: bool = Field(..., examples=[True])
    prompt_version: Optional[str] = Field(
        None,
        alias="mlflow_model_version",
        examples=["v2"],
    )
