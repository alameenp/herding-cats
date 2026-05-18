"""Backend configuration — single source of truth for every env-overridable
value the FastAPI app reads.

Every URL, magic number, and tunable that's tweakable without a code change
lives here. Pure-code constants (label enums, look-up tables, hard-coded
sets) live in `app/constants.py`. Never hardcode in another file.

If you find yourself adding `_FOO_DEFAULT = ...` somewhere else in `app/`,
move it here (env-overridable) or to `app/constants.py` (compile-time
constant) instead.
"""

from pathlib import Path

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

REPO_ROOT = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=True,
        extra="ignore",
    )

    OLLAMA_URL: str = "http://localhost:11434"
    MLFLOW_TRACKING_URI: str = "file:./mlruns"
    # Experiment name used by app.mlflow_logger for inference logs. The eval
    # harness uses its own experiment (focuslens_eval) so they stay separate.
    MLFLOW_EXPERIMENT_NAME: str = "focuslens_classify"
    MODEL_NAME: str = "llama3.2:3b"
    # v3 = v2 + nudge generation in the same LLM call. v2 stays in the
    # repo as a fallback (no nudge support, smaller prompt). v4 and v5
    # are both HELD per eval/RESULTS.md rounds 2 and 3 — they regress
    # the `goal_dependent` slice (the SKILL-BUILDING heuristic conflicts
    # with the dataset's labelling philosophy). Both stay in the repo
    # as audit-trail copies but neither is the production default; v5
    # is ready to ship as v5.1 the moment the heuristic is tightened or
    # the dataset is relabelled.
    PROMPT_VERSION: str = "v3"
    PROMPT_PATH: str = "prompts/classify_v3_with_nudge.txt"

    CORS_ALLOWED_ORIGINS: list[str] = Field(
        default_factory=lambda: ["chrome-extension://*", "http://localhost:*"]
    )
    OLLAMA_TIMEOUT_S: float = 60.0
    OLLAMA_HEALTH_TIMEOUT_S: float = 2.0
    # Generic timeout (s) for cloud LLM SDK calls (Anthropic/OpenAI/Gemini).
    # Ollama uses OLLAMA_TIMEOUT_S above.
    LLM_TIMEOUT_S: float = 60.0
    # Sampling temperature passed to every provider's generate(). 0.0 makes
    # eval runs reproducible; production keeps the per-provider default of
    # 0.2 unless overridden here.
    LLM_TEMPERATURE: float = 0.2
    # Default 5s for everything that isn't an LLM call (MLflow, etc.).
    HTTP_DEFAULT_TIMEOUT_S: float = 5.0

    # Per-IP rate limit for /predict and /compact. Set to "" to disable.
    RATE_LIMIT: str = "60/minute"
    # slowapi requires a non-empty per-route limit even when global limits
    # are unlimited. Used as the fallback when RATE_LIMIT is "" (effectively
    # off) — high enough that no real client will ever hit it.
    UNLIMITED_RATE: str = "100000/minute"

    # ----- Abuse prevention (Cloud Run hosted free tier) -----
    # DEMO-WEEK ONLY (May 2026): blanket kill switch for the per-IP daily
    # quota and per-instance budget cap. When True, the /predict, /compact,
    # /summary, /extract-goals, /glossary/generate handlers treat every
    # request as BYO (which already bypasses abuse), so quota+budget paths
    # never fire. Default False so production stays safe-by-default. Set via
    # env var ABUSE_DISABLED=true in deploy.sh for the demo window; revert
    # to false (or remove the var entirely) after the demo.
    ABUSE_DISABLED: bool = False
    # Per-IP per-day cap on /predict and /compact. Requests with the BYO key
    # header below skip this entirely. Default 50/day.
    DAILY_QUOTA_PER_IP: int = 50
    # Hard cap on estimated daily LLM spend (USD) across the instance. Once
    # exceeded, /predict returns 503 until UTC midnight.
    DAILY_LLM_BUDGET_USD: float = 5.0
    # Header that flags BYO-key requests. Presence (non-empty value) is what
    # matters; we don't validate the key itself here — the LLM provider will.
    BYO_KEY_HEADER: str = "X-User-API-Key"
    # Origin guard regex. Empty = disabled. Browser requests with an Origin
    # header that doesn't match get 403. Server-to-server requests (no Origin
    # header) always pass — defence in depth, not real security.
    ALLOWED_ORIGINS_REGEX: str = ""
    # Valid values: "ollama" | "anthropic" | "openai" | "gemini"
    LLM_PROVIDER: str = "ollama"

    ANTHROPIC_API_KEY: str = ""
    ANTHROPIC_MODEL: str = "claude-haiku-4-5-20251001"
    OPENAI_API_KEY: str = ""
    OPENAI_MODEL: str = "gpt-4o-mini"
    GEMINI_API_KEY: str = ""
    GEMINI_MODEL: str = "gemini-2.0-flash"
    # /predict-specific model override. When empty, /predict shares the
    # GEMINI_MODEL above with /summary and /extract-goals. When set, the
    # classifier swaps in this model just for the classification path.
    # Production target: "gemini-2.5-flash-lite" — same accuracy in our
    # eval band, ~70% cheaper per call than Flash. Eval gate #2
    # (eval/RESULTS.md round 3) decides whether this gets set in
    # scripts/deploy.sh; the code is on either way and ignores empty.
    GEMINI_MODEL_PREDICT: str = ""
    # Kill switch for Gemini context caching. When True (default), the
    # classifier splits its prompt into a static prefix (DESIGN NOTES +
    # examples + rules) and a per-request suffix (goals + URL + title).
    # The prefix is uploaded once via Gemini's caches API and reused
    # across requests, so each /predict only pays for the suffix tokens.
    # Flip to False to fall back to inline prompts in seconds if the
    # caches API misbehaves or per-account quota becomes a problem.
    GEMINI_USE_CONTEXT_CACHING: bool = True
    # Disable the model's internal "thinking" step on thinking-capable
    # Gemini models (2.5+). Saves ~60-70% on per-call output cost
    # because Gemini bills the reasoning tokens like any other output.
    # Safe for our classification task: the prompt provides the
    # reasoning via 7 few-shot examples + explicit rules, so the
    # internal monologue adds little accuracy. Flip to False in seconds
    # if a regression shows up — the flag is only consulted at request
    # construction time, not at startup.
    GEMINI_DISABLE_THINKING: bool = True

    # Memory has three modes, in priority order:
    #   1. Client-side: the request body's `recent_events` field (default for
    #      hosted deployments — extension stores history in chrome.storage.local
    #      and ships relevant ones each call). Always available; no flag needed.
    #   2. Server-side: ChromaDB persistent store (self-host only). Enable by
    #      setting MEMORY_ENABLE=True AND installing requirements-memory.txt.
    #   3. None: no personal context injected.
    # MEMORY_ENABLE controls only mode 2; mode 1 is always on if the request
    # supplies `recent_events`.
    MEMORY_ENABLE: bool = False
    MEMORY_DB_PATH: str = "./memory_db"
    MEMORY_TOP_K: int = 3
    MEMORY_RETENTION_DAYS: int = 30
    # ChromaDB collection name for server-side memory. Override only if you
    # need to run two FocusLens deployments against the same ChromaDB store.
    MEMORY_COLLECTION_NAME: str = "focuslens_memory"

    # Goal-source providers
    DEFAULT_GOAL_PROVIDERS: list[str] = Field(default_factory=lambda: ["static"])
    CANVAS_BASE_URL: str = ""
    CANVAS_TOKEN: str = ""
    JIRA_BASE_URL: str = ""
    JIRA_EMAIL: str = ""
    JIRA_API_TOKEN: str = ""
    JIRA_JQL: str = "assignee = currentUser() AND statusCategory != Done"
    LINEAR_API_KEY: str = ""

    @field_validator("CORS_ALLOWED_ORIGINS", "DEFAULT_GOAL_PROVIDERS", mode="before")
    @classmethod
    def _split_csv(cls, v: object) -> object:
        if isinstance(v, str):
            return [item.strip() for item in v.split(",") if item.strip()]
        return v

    @property
    def prompt_path_resolved(self) -> Path:
        p = Path(self.PROMPT_PATH)
        return p if p.is_absolute() else REPO_ROOT / p


settings = Settings()
