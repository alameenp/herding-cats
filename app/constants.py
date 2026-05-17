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
    # Derived state used only by the extension's UI. The LLM never returns
    # ESSENTIAL — it sets `is_essential=true` on a normal classification,
    # and the extension treats that as ESSENTIAL for display purposes.
    # Kept out of VALID_LABELS so LLM responses can't slip it through.
    ESSENTIAL = "ESSENTIAL"


# Whitelist for LLM responses. Excludes ESSENTIAL on purpose — the
# extension/server derives essentiality from the boolean `is_essential`
# field, not from the classification label.
VALID_LABELS = frozenset(
    {
        Classification.PRODUCTIVE.value,
        Classification.NEUTRAL.value,
        Classification.UNPRODUCTIVE.value,
    }
)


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


# Per-model price list in USD per 1M tokens, used ONLY for the
# `actual_cost_usd` observability metric in `app/mlflow_logger.py`.
# Sourced from Google's public Gemini pricing page (Nov 2025 snapshot).
# Distinct from `LLM_PER_CALL_COST_USD` above: that is the conservative
# per-call charge applied to the daily-budget gate in `app/abuse.py`
# (enforcement); the values below feed analytics (observability) and
# are not used to deny requests.
LLM_PRICING_PER_M_TOKENS: dict[str, dict[str, float]] = {
    "gemini-2.5-flash":        {"input": 0.30, "cached_input": 0.03, "output": 2.50},
    "gemini-2.5-flash-lite":   {"input": 0.10, "cached_input": 0.01, "output": 0.40},
    "gemini-2.5-pro":          {"input": 1.25, "cached_input": 0.125, "output": 10.00},
    "gemini-2.0-flash":        {"input": 0.075, "cached_input": 0.0, "output": 0.30},
}


def compute_actual_cost_usd(model: str, usage: dict | None) -> float | None:
    if not usage or not model:
        return None
    rates = LLM_PRICING_PER_M_TOKENS.get(model.lower())
    if rates is None:
        return None
    input_tokens = int(usage.get("input_tokens") or 0)
    cached_tokens = int(usage.get("cached_input_tokens") or 0)
    output_tokens = int(usage.get("output_tokens") or 0)
    fresh_input = max(0, input_tokens - cached_tokens)
    cost = (
        fresh_input * rates["input"] / 1_000_000.0
        + cached_tokens * rates["cached_input"] / 1_000_000.0
        + output_tokens * rates["output"] / 1_000_000.0
    )
    # Round to 8 decimal places — sub-microcent precision so the metric
    # still distinguishes calls that differ by a handful of tokens.
    return round(cost, 8)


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
