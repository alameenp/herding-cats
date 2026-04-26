from datetime import datetime
from typing import Optional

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


class CompactRequest(BaseModel):
    events: list[RecentEvent] = Field(..., min_length=1, max_length=200)


class CompactResponse(BaseModel):
    summaries: list[str]


class HealthResponse(BaseModel):
    # Empty `protected_namespaces` lets us keep the `model_loaded` field
    # without tripping pydantic's "model_" protected-namespace warning.
    model_config = ConfigDict(populate_by_name=True, protected_namespaces=())

    # "healthy" when the LLM probe succeeds and the model is loaded;
    # "degraded" otherwise. The HTTP status code carries the same signal
    # (200 vs 503) for clients that prefer to read it directly.
    status: str = Field(..., examples=["healthy"])
    llm_available: bool = Field(..., examples=[True])

    model_loaded: bool = Field(..., examples=[True])
    # Back-compat string fields: old clients (Chrome extension) read
    # `llm_status` ("connected"/"disconnected") and the original
    # `ollama_status` alias. Drop after the extension migrates to
    # `llm_available`/the HTTP code.
    llm_status: str = Field(..., examples=["connected"])
    ollama_status: Optional[str] = Field(None, examples=["connected"])
    prompt_version: Optional[str] = Field(
        None,
        alias="mlflow_model_version",
        examples=["v1"],
    )
