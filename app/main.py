import logging
import logging.config
import re
import time
import uuid
from contextlib import asynccontextmanager
from datetime import date
from typing import Optional

from fastapi import BackgroundTasks, FastAPI, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from prometheus_fastapi_instrumentator import Instrumentator
from slowapi import Limiter
from slowapi.errors import RateLimitExceeded
from slowapi.util import get_remote_address

from app import abuse, mlflow_logger, summarizer
from app.config import settings
from app.constants import GUARDED_ORIGIN_PATH_SKIP
from app.extractor import extract_goals_from_text
from app.glossary import generate_definition
from app.goals.aggregator import collect_goals
from app.goals.base import Goal, UserContext
from app.memory.compactor import compact_events
from app.model import LLMUnavailable, classifier
from app.schemas import (
    CompactRequest,
    CompactResponse,
    ExtractGoalsRequest,
    ExtractGoalsResponse,
    GenerateDefinitionRequest,
    GenerateDefinitionResponse,
    HealthResponse,
    PredictRequest,
    PredictResponse,
    SummaryRequest,
    SummaryResponse,
)


LOGGING_CONFIG = {
    "version": 1,
    "disable_existing_loggers": False,
    "formatters": {
        "default": {
            "()": "uvicorn.logging.DefaultFormatter",
            "fmt": "%(levelprefix)s %(asctime)s %(name)s - %(message)s",
            "datefmt": "%Y-%m-%d %H:%M:%S",
            "use_colors": None,
        },
    },
    "handlers": {
        "default": {
            "formatter": "default",
            "class": "logging.StreamHandler",
            "stream": "ext://sys.stderr",
        },
    },
    "loggers": {
        "app": {"handlers": ["default"], "level": "INFO", "propagate": False},
    },
}

log = logging.getLogger(__name__)


def _origins_to_regex(patterns: list[str]) -> str | None:
    if not patterns:
        return None
    parts = [re.escape(p).replace(r"\*", ".*") for p in patterns]
    return "^(" + "|".join(parts) + ")$"


# Rate limiter — keyed by client IP. Empty RATE_LIMIT disables it.
_default_limits = [settings.RATE_LIMIT] if settings.RATE_LIMIT else []
limiter = Limiter(key_func=get_remote_address, default_limits=_default_limits)


@asynccontextmanager
async def lifespan(app: FastAPI):
    logging.config.dictConfig(LOGGING_CONFIG)
    classifier.load()
    yield


app = FastAPI(
    title="FocusLens API",
    description="Context-aware productivity classification using local LLM",
    lifespan=lifespan,
)

# slowapi expects the limiter on app.state and a 429 handler.
app.state.limiter = limiter


@app.exception_handler(RateLimitExceeded)
def _rate_limit_handler(request: Request, exc: RateLimitExceeded):
    return JSONResponse(
        status_code=429,
        content={"detail": f"rate limit exceeded: {exc.detail}"},
    )


app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=_origins_to_regex(settings.CORS_ALLOWED_ORIGINS),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# Origin guard — defence-in-depth against random web pages calling our
# anonymous /predict endpoint. CORS already blocks browser-side reads, but a
# server-to-server forwarder could still route browser-faked requests
# through. Pattern is empty by default (off) so dev and tests aren't
# affected. The Cloud Run deploy script sets the production regex.
@app.middleware("http")
async def origin_guard(request: Request, call_next):
    pattern = settings.ALLOWED_ORIGINS_REGEX
    if not pattern:
        return await call_next(request)
    if request.url.path in GUARDED_ORIGIN_PATH_SKIP:
        return await call_next(request)
    origin = request.headers.get("origin")
    # Server-to-server callers (curl, smoke tests, internal services) usually
    # send no Origin — let them through. Browser callers always send it.
    if origin is None:
        return await call_next(request)
    if not re.match(pattern, origin):
        return JSONResponse(
            status_code=403, content={"detail": "origin not allowed"}
        )
    return await call_next(request)


# Prometheus /metrics — instruments request counts/latency by handler.
# Scraped by the Cloud Run revision's built-in metrics pipeline.
Instrumentator().instrument(app).expose(app, endpoint="/metrics")


@app.get("/")
def root():
    return {
        "service": "FocusLens",
        "description": "Context-aware productivity classifier",
        "endpoints": [
            "/",
            "/health",
            "/healthz",
            "/predict",
            "/goals",
            "/compact",
            "/metrics",
        ],
    }


@app.get("/healthz")
def healthz():
    """Liveness probe — independent of every external dependency. Returns
    200 as long as the process is running and the event loop is responsive."""
    return Response(status_code=200, content="ok", media_type="text/plain")


def _active_model_name() -> str:
    """Resolve the model identifier for the currently-selected provider.

    The four providers each store their model name on a different settings
    field; this isolates that mapping so /health doesn't carry a switch
    statement inline.
    """
    provider = settings.LLM_PROVIDER.lower()
    if provider == "ollama":
        return settings.MODEL_NAME
    if provider == "anthropic":
        return settings.ANTHROPIC_MODEL
    if provider == "openai":
        return settings.OPENAI_MODEL
    if provider == "gemini":
        return settings.GEMINI_MODEL
    return "unknown"


@app.get(
    "/health",
    response_model=HealthResponse,
    response_model_by_alias=True,
    responses={503: {"model": HealthResponse}},
)
def health():
    """Readiness probe — 200 when the LLM probe succeeds, 503 otherwise.
    Body shape is identical for both codes so clients can read either."""
    llm_ok = classifier.check_llm()
    body = HealthResponse(
        status="healthy" if (llm_ok and classifier.is_loaded()) else "degraded",
        llm_connected=llm_ok,
        llm_provider=settings.LLM_PROVIDER,
        llm_model=_active_model_name(),
        model_loaded=classifier.is_loaded(),
        prompt_version=classifier.prompt_version,
    )
    payload = body.model_dump(by_alias=True, exclude_none=False)
    if llm_ok and classifier.is_loaded():
        return JSONResponse(status_code=200, content=payload)
    return JSONResponse(status_code=503, content=payload)


def _resolve_goal_titles(request: PredictRequest) -> list[str]:
    if request.goals is not None:
        return list(request.goals)
    providers = request.providers or settings.DEFAULT_GOAL_PROVIDERS
    ctx = UserContext()
    return [g.title for g in collect_goals(ctx, enabled=providers)]


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


@app.post("/predict", response_model=PredictResponse)
@limiter.limit(settings.RATE_LIMIT or settings.UNLIMITED_RATE)
def predict(
    request: Request,
    body: PredictRequest,
    background_tasks: BackgroundTasks,
):
    # Short request id so the log line for one /predict call can be
    # eyeballed against any others within seconds. Two consecutive
    # `predict_received` lines with the same url= are the
    # SPA-route-shuffle duplicate-call symptom that the extension's
    # tab-update debounce is meant to prevent — see
    # docs/deploy.md#debugging-production for the gcloud filter.
    req_id = uuid.uuid4().hex[:8]
    log.info(
        "predict_received req=%s url=%s ip=%s",
        req_id,
        body.url,
        _client_ip(request),
    )

    if not classifier.is_loaded():
        raise HTTPException(status_code=503, detail="Model not loaded")

    if not classifier.check_llm():
        raise HTTPException(status_code=503, detail="LLM provider not available")

    byo = abuse.is_byo_key_request(request.headers)
    # DEMO-WEEK kill switch (settings.ABUSE_DISABLED): treat every request
    # as BYO so all downstream `if not byo` abuse paths short-circuit.
    # BYO key routing for the LLM call is upstream of this re-assignment.
    if settings.ABUSE_DISABLED:
        byo = True
    ip = _client_ip(request)

    # Quota check (anonymous users only). Increment up-front so concurrent
    # requests can't slip past the cap; roll back if the LLM call fails.
    if not byo and not abuse.check_and_increment_quota(
        ip, settings.DAILY_QUOTA_PER_IP
    ):
        raise HTTPException(
            status_code=429,
            detail="daily quota exceeded — bring your own API key for unlimited use",
        )

    # Hard cap on estimated daily spend (instance-wide). BYO-key users still
    # bypass — they're paying their own LLM bill.
    if not byo and not abuse.check_budget():
        abuse.decrement_quota(ip)
        raise HTTPException(
            status_code=503, detail="service paused — daily budget reached"
        )

    goal_titles = _resolve_goal_titles(body)
    if not goal_titles:
        if not byo:
            abuse.decrement_quota(ip)
        raise HTTPException(
            status_code=422,
            detail="no goals available — pass `goals` or configure a provider",
        )

    try:
        result = classifier.classify(
            url=body.url,
            page_title=body.page_title,
            goals=goal_titles,
            background_tasks=background_tasks,
            recent_events=body.recent_events,
            user_profile=body.user_profile,
        )
    except LLMUnavailable as e:
        if not byo:
            abuse.decrement_quota(ip)
        raise HTTPException(status_code=503, detail=f"LLM unavailable: {e}")

    # Success — count toward the per-instance budget. Quota was already
    # incremented before the LLM call.
    if not byo:
        abuse.add_to_budget(abuse.estimated_cost_per_call(settings.LLM_PROVIDER))

    return PredictResponse(
        classification=result["classification"],
        matched_goal=result["matched_goal"],
        confidence=result["confidence"],
        reason=result["reason"],
        prompt_version=result["prompt_version"],
        is_essential=result.get("is_essential", False),
        essentiality_source=result.get("essentiality_source"),
        is_distracting=result.get("is_distracting", False),
        nudge=result.get("nudge"),
    )


@app.post("/compact", response_model=CompactResponse)
@limiter.limit(settings.RATE_LIMIT or settings.UNLIMITED_RATE)
def compact_endpoint(
    request: Request,
    body: CompactRequest,
    background_tasks: BackgroundTasks,
):
    if not classifier.is_loaded():
        raise HTTPException(status_code=503, detail="Model not loaded")
    if not classifier.check_llm():
        raise HTTPException(status_code=503, detail="LLM provider not available")

    byo = abuse.is_byo_key_request(request.headers)
    # DEMO-WEEK kill switch (settings.ABUSE_DISABLED): treat every request
    # as BYO so all downstream `if not byo` abuse paths short-circuit.
    # BYO key routing for the LLM call is upstream of this re-assignment.
    if settings.ABUSE_DISABLED:
        byo = True
    ip = _client_ip(request)

    if not byo and not abuse.check_and_increment_quota(
        ip, settings.DAILY_QUOTA_PER_IP
    ):
        raise HTTPException(
            status_code=429,
            detail="daily quota exceeded — bring your own API key for unlimited use",
        )
    if not byo and not abuse.check_budget():
        abuse.decrement_quota(ip)
        raise HTTPException(
            status_code=503, detail="service paused — daily budget reached"
        )

    start = time.perf_counter()
    summaries = compact_events(classifier.llm, body.events)
    latency_ms = (time.perf_counter() - start) * 1000.0

    if not byo:
        # /compact may issue several LLM calls (one per group). Charge a
        # conservative upper bound — one per resulting summary.
        per_call = abuse.estimated_cost_per_call(settings.LLM_PROVIDER)
        abuse.add_to_budget(per_call * max(1, len(summaries)))

    background_tasks.add_task(
        mlflow_logger.log_compact,
        n_events=len(body.events),
        n_summaries=len(summaries),
        latency_ms=latency_ms,
    )
    return CompactResponse(summaries=summaries)


@app.post("/summary", response_model=SummaryResponse)
@limiter.limit(settings.RATE_LIMIT or settings.UNLIMITED_RATE)
def summary_endpoint(
    request: Request,
    body: SummaryRequest,
    background_tasks: BackgroundTasks,
):
    """End-of-day review. Same abuse posture as /predict (per-IP daily
    quota + per-instance budget cap), with one twist: an empty-events
    request short-circuits inside summarizer.summarize_day without an
    LLM call, so the quota/budget hit is skipped too.
    """
    if not classifier.is_loaded():
        raise HTTPException(status_code=503, detail="Model not loaded")
    if not classifier.check_llm():
        raise HTTPException(status_code=503, detail="LLM provider not available")

    byo = abuse.is_byo_key_request(request.headers)
    # DEMO-WEEK kill switch (settings.ABUSE_DISABLED): treat every request
    # as BYO so all downstream `if not byo` abuse paths short-circuit.
    # BYO key routing for the LLM call is upstream of this re-assignment.
    if settings.ABUSE_DISABLED:
        byo = True
    ip = _client_ip(request)

    is_quiet_day = not body.events
    # Skip the quota/budget bookkeeping for the no-LLM path so a user
    # whose extension fires every evening at 8 PM doesn't burn their
    # daily quota on quiet weekends.
    if not is_quiet_day:
        if not byo and not abuse.check_and_increment_quota(
            ip, settings.DAILY_QUOTA_PER_IP
        ):
            raise HTTPException(
                status_code=429,
                detail="daily quota exceeded — bring your own API key for unlimited use",
            )
        if not byo and not abuse.check_budget():
            abuse.decrement_quota(ip)
            raise HTTPException(
                status_code=503, detail="service paused — daily budget reached"
            )

    start = time.perf_counter()
    response = summarizer.summarize_day(classifier.llm, body)
    latency_ms = (time.perf_counter() - start) * 1000.0

    if not is_quiet_day and not byo:
        abuse.add_to_budget(abuse.estimated_cost_per_call(settings.LLM_PROVIDER))

    total_focus = float(sum(body.focus_log.values()))
    background_tasks.add_task(
        mlflow_logger.log_summary,
        n_events=len(body.events),
        n_active_goals=len(body.active_goals),
        total_focus_minutes=total_focus,
        latency_ms=latency_ms,
        skipped=is_quiet_day,
    )
    return response


@app.get("/goals", response_model=list[Goal])
def goals_endpoint(
    providers: Optional[str] = Query(
        None,
        description="Comma-separated provider names; defaults to settings.DEFAULT_GOAL_PROVIDERS.",
    ),
):
    enabled = (
        [p.strip() for p in providers.split(",") if p.strip()]
        if providers
        else list(settings.DEFAULT_GOAL_PROVIDERS)
    )
    return collect_goals(UserContext(), enabled=enabled)


@app.post("/extract-goals", response_model=ExtractGoalsResponse)
@limiter.limit(settings.RATE_LIMIT or settings.UNLIMITED_RATE)
def extract_goals_endpoint(
    request: Request,
    body: ExtractGoalsRequest,
):
    """Turn free-form text (meeting notes, brief, todo dump) into goal
    bullets. Same per-IP quota and per-instance budget cap as /predict —
    one LLM call per request, so it counts as one classification's worth
    of cost."""
    if not classifier.is_loaded():
        raise HTTPException(status_code=503, detail="Model not loaded")
    if not classifier.check_llm():
        raise HTTPException(status_code=503, detail="LLM provider not available")

    byo = abuse.is_byo_key_request(request.headers)
    # DEMO-WEEK kill switch (settings.ABUSE_DISABLED): treat every request
    # as BYO so all downstream `if not byo` abuse paths short-circuit.
    # BYO key routing for the LLM call is upstream of this re-assignment.
    if settings.ABUSE_DISABLED:
        byo = True
    ip = _client_ip(request)

    if not byo and not abuse.check_and_increment_quota(
        ip, settings.DAILY_QUOTA_PER_IP
    ):
        raise HTTPException(
            status_code=429,
            detail="daily quota exceeded — bring your own API key for unlimited use",
        )
    if not byo and not abuse.check_budget():
        abuse.decrement_quota(ip)
        raise HTTPException(
            status_code=503, detail="service paused — daily budget reached"
        )

    try:
        # `today` is computed server-side rather than read from the
        # request so the LLM's date-resolution is consistent and
        # tamper-resistant. Local time on the Cloud Run worker; close
        # enough for the "Friday means upcoming Friday" use case.
        today_iso = date.today().isoformat()
        goals, all_items = extract_goals_from_text(
            classifier.llm,
            body.text,
            user_name=body.user_name,
            user_aliases=body.user_aliases,
            today=today_iso,
        )
    except LLMUnavailable as e:
        if not byo:
            abuse.decrement_quota(ip)
        raise HTTPException(status_code=503, detail=f"LLM unavailable: {e}")

    if not byo:
        abuse.add_to_budget(abuse.estimated_cost_per_call(settings.LLM_PROVIDER))

    return ExtractGoalsResponse(goals=goals, all_items=all_items)


@app.post("/glossary/generate", response_model=GenerateDefinitionResponse)
@limiter.limit(settings.RATE_LIMIT or settings.UNLIMITED_RATE)
def glossary_generate_endpoint(
    request: Request,
    body: GenerateDefinitionRequest,
    background_tasks: BackgroundTasks,
):
    """LLM-backed glossary card. One LLM call per request — same per-IP
    daily quota + per-instance budget cap as /predict. The client tracks
    its own per-user AI-generation cap (5/day default) in
    chrome.storage.local; this endpoint only enforces server-side abuse
    controls.

    MLflow log is bounded counters + latency only — the term, context,
    and definition text never leave the worker."""
    if not classifier.is_loaded():
        raise HTTPException(status_code=503, detail="Model not loaded")
    if not classifier.check_llm():
        raise HTTPException(status_code=503, detail="LLM provider not available")

    byo = abuse.is_byo_key_request(request.headers)
    # DEMO-WEEK kill switch (settings.ABUSE_DISABLED): treat every request
    # as BYO so all downstream `if not byo` abuse paths short-circuit.
    # BYO key routing for the LLM call is upstream of this re-assignment.
    if settings.ABUSE_DISABLED:
        byo = True
    ip = _client_ip(request)

    if not byo and not abuse.check_and_increment_quota(
        ip, settings.DAILY_QUOTA_PER_IP
    ):
        raise HTTPException(
            status_code=429,
            detail="daily quota exceeded — bring your own API key for unlimited use",
        )
    if not byo and not abuse.check_budget():
        abuse.decrement_quota(ip)
        raise HTTPException(
            status_code=503, detail="service paused — daily budget reached"
        )

    start = time.perf_counter()
    try:
        response = generate_definition(classifier.llm, body)
    except LLMUnavailable as e:
        if not byo:
            abuse.decrement_quota(ip)
        raise HTTPException(status_code=503, detail=f"LLM unavailable: {e}")
    latency_ms = (time.perf_counter() - start) * 1000.0

    if not byo:
        abuse.add_to_budget(abuse.estimated_cost_per_call(settings.LLM_PROVIDER))

    background_tasks.add_task(
        mlflow_logger.log_glossary_generate,
        term_len=len(body.term),
        context_len=len(body.context),
        n_goals=len(body.goals),
        defined=bool(response.definition),
        synonyms_count=len(response.synonyms),
        latency_ms=latency_ms,
    )
    return response
