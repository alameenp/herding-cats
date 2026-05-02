"""Compile-time constants for the backend.

Single source of truth for any value that is *not* env-overridable —
enums, look-up tables, paths the framework needs to know about. Anything
operator-tunable lives in `app/config.py` instead. Never hardcode in
another file.
"""

from enum import Enum


class Classification(str, Enum):
    PRODUCTIVE = "PRODUCTIVE"
    NEUTRAL = "NEUTRAL"
    UNPRODUCTIVE = "UNPRODUCTIVE"


VALID_LABELS = frozenset(c.value for c in Classification)


# Conservative per-call cost in USD per provider. Assumes ~800 input tokens
# (prompt + goals + recent_events) + ~150 output tokens (JSON answer). Real
# costs will vary by 10-30%; this is a budget, not an invoice. Used by the
# abuse module to charge the per-instance daily budget on each successful
# /predict.
LLM_PER_CALL_COST_USD: dict[str, float] = {
    "ollama": 0.0,
    "gemini": 0.000105,    # gemini-2.0-flash @ $0.075 in / $0.30 out per M tokens
    "openai": 0.000210,    # gpt-4o-mini @ $0.15 in / $0.60 out per M tokens
    "anthropic": 0.00155,  # claude haiku 4.5 @ $1 in / $5 out per M tokens
}


# Endpoints exempt from the origin guard. These are infrastructure paths
# (root info, health/liveness probes, Prometheus metrics) that legitimate
# server-to-server callers (uptime checks, load balancer probes,
# Prometheus scraper) hit without sending an Origin header.
GUARDED_ORIGIN_PATH_SKIP: frozenset[str] = frozenset(
    {"/", "/health", "/healthz", "/metrics"}
)


# Third-party vendor endpoints. These aren't operator-tunable — Linear's
# GraphQL endpoint really lives at one URL — so they go here rather than
# in `app/config.py`.
LINEAR_GRAPHQL_URL: str = "https://api.linear.app/graphql"
