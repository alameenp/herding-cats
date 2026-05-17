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


class UserProfile(BaseModel):
    """Per-user profile the extension supplies on every /predict so the LLM
    can address nudges by name and adapt the tone. Both fields have safe
    fallbacks server-side, so an unauthenticated extension that omits the
    block still works."""

    name: str = Field(..., max_length=40, examples=["Alex"])
    tone: Literal["gentle", "direct", "dry_humor"] = Field(
        "gentle",
        description=(
            "Voice the nudge is written in. `gentle` is empathetic, "
            "`direct` is plain and short, `dry_humor` is sardonic. "
            "Defaults to `gentle` when the field is omitted."
        ),
    )


class PredictRequest(BaseModel):
    url: str = Field(
        ...,
        max_length=2048,
        examples=["https://youtube.com/watch?v=abc123"],
    )
    page_title: str = Field(
        ...,
        max_length=200,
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
    # Optional per-user profile the prompt uses to address nudges by name
    # and pick a tone. Omitting it falls back to "you" + gentle tone.
    user_profile: Optional[UserProfile] = None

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
    # Orthogonal boolean signal. PRODUCTIVE pages are False by
    # definition (the user is being served). UNPRODUCTIVE pages are
    # almost always True (the page IS the distraction). NEUTRAL splits
    # — wholesome ambient (email, calendar, reference reading,
    # off-topic skill-building) is False; mild drift (news scroll,
    # casual social, algorithmic feed without a clear goal mismatch)
    # is True. The extension's strict mode reads this to promote
    # NEUTRAL+is_distracting+!is_essential pages into UNPRODUCTIVE
    # behaviour (nudge, badge, optional redirect). Old prompts that
    # don't emit the field default to False, preserving prior
    # behaviour. Adding this to PredictResponse (not RecentEvent) is
    # deliberate — cached events don't need it for replay context.
    is_distracting: bool = Field(
        False,
        description=(
            "True if the page has a distraction quality — social-media "
            "feed, news doomscroll, infinite-scroll content, "
            "entertainment-adjacent. Orthogonal to classification: a "
            "PRODUCTIVE page is False by definition; a UNPRODUCTIVE "
            "page is almost always True; a NEUTRAL page can be either "
            "(wholesome ambient vs mild drift). Used by the extension's "
            "strict mode to promote NEUTRAL+is_distracting pages to "
            "UNPRODUCTIVE behaviour."
        ),
    )
    # One-line nudge generated by the LLM. Populated only for
    # UNPRODUCTIVE classifications so PRODUCTIVE/NEUTRAL pages don't ship
    # surplus copy the popup never shows. Capped at 300 chars to keep OS
    # notifications readable.
    nudge: Optional[str] = Field(
        None,
        max_length=300,
        examples=["Hey Alex, looks like you've drifted from the ML midterm."],
    )


class CompactRequest(BaseModel):
    events: list[RecentEvent] = Field(..., min_length=1, max_length=200)


class CompactResponse(BaseModel):
    summaries: list[str]


class ExtractGoalsRequest(BaseModel):
    """Free-form text the user wants turned into goal bullets — meeting
    notes, project briefs, todo dumps. Lower bound of 10 chars filters
    obvious garbage; upper bound of 50_000 keeps a single request from
    blowing the prompt context window or the LLM-cost budget.

    `user_name` + `user_aliases` enable multi-person mode (v2 prompt):
    the LLM attributes each action item to a person and flags the
    user's items via `is_user`. When `user_name` is omitted the
    extractor falls back to the v1 prompt which returns every action
    item as a goal (no per-person filter).
    """

    text: str = Field(..., min_length=10, max_length=50_000)
    user_name: Optional[str] = Field(None, max_length=80)
    user_aliases: list[str] = Field(default_factory=list, max_length=10)


class ActionItem(BaseModel):
    """One action item extracted from the text. `assignee` is the name
    the LLM thinks the item is for ("Alex", "Sam", or null if it's
    addressed to the room). `is_user` is true when the LLM thinks the
    item is for the requester (matched user_name or user_aliases, or
    addressed via "you"/"we"). `due_date` is the LLM's resolution of any
    relative date phrasing ("Friday", "EOM", "May 15") against today;
    null when no date was mentioned or the model couldn't resolve it.
    """

    text: str = Field(..., min_length=1, max_length=200)
    assignee: Optional[str] = Field(None, max_length=80)
    is_user: bool = False
    due_date: Optional[str] = Field(None, pattern=r"^\d{4}-\d{2}-\d{2}$")


class ExtractGoalsResponse(BaseModel):
    # Goals derived from items where is_user == true (v2) or the full
    # extracted list (v1 fallback). Same cap as PredictRequest.goals so
    # anything we extract can be accepted by /predict without further
    # trimming.
    goals: list[str] = Field(..., max_length=50)
    # All extracted action items with per-person attribution. Empty list
    # in the v1 fallback path; the extension renders these in the
    # "Also extracted" section so the user sees what others committed
    # to without those leaking into their own goals.
    all_items: list[ActionItem] = Field(default_factory=list, max_length=50)


class GenerateDefinitionRequest(BaseModel):
    """Single-term lookup driven from the in-page glossary popup. CONTEXT
    is the surrounding sentence(s) the extension scraped from the page
    near the user's selection — capped at 1000 chars so the prompt
    stays small. GOALS is the user's active goal list, optional, used
    to disambiguate terms that have multiple common meanings
    (e.g. "bear" in a markets goal vs. an ecology goal)."""

    term: str = Field(..., min_length=1, max_length=100)
    context: str = Field("", max_length=1000)
    url: str = Field("", max_length=2000)
    page_title: str = Field("", max_length=300)
    goals: list[str] = Field(default_factory=list, max_length=20)


class GenerateDefinitionResponse(BaseModel):
    """Glossary card payload. `definition` may be the empty string when
    the LLM declined to define the term (proper noun it doesn't know
    + no context); the extension surfaces that as "couldn't generate —
    please type one manually" so the user still has a viable path."""

    term: str = Field(..., min_length=1, max_length=100)
    definition: str = Field("", max_length=1500)
    example: Optional[str] = Field(None, max_length=400)
    synonyms: list[str] = Field(default_factory=list, max_length=3)


class SummaryRequest(BaseModel):
    """End-of-day review payload from the extension. The service worker
    builds this from chrome.storage.local at 8 PM and POSTs it to /summary;
    no server-side aggregation is involved.

    `events` allows min_length=0 so an empty/quiet day still validates —
    the summarizer short-circuits to a "quiet day" reply without calling
    the LLM in that case.
    """

    events: list[RecentEvent] = Field(..., min_length=0, max_length=500)
    # Per-goal accumulated minutes from extension/lib/focus-tracker.js.
    # `dict[str, float]` mirrors the focus_log_<date> shape exactly.
    focus_log: dict[str, float] = Field(default_factory=dict)
    active_goals: list[str] = Field(default_factory=list, max_length=20)
    user_profile: Optional[UserProfile] = None


class SummaryResponse(BaseModel):
    """3-paragraph review + structured wins/gaps/suggestion. The extension
    renders the paragraphs verbatim and turns wins/gaps into bullet
    lists, so the LLM-generated text needs to read naturally without any
    extension-side post-processing."""

    summary: str = Field(..., max_length=2000)
    wins: list[str] = Field(default_factory=list, max_length=5)
    gaps: list[str] = Field(default_factory=list, max_length=3)
    tomorrow_suggestion: Optional[str] = Field(None, max_length=300)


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
