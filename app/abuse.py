"""In-memory abuse-prevention helpers for the Cloud Run hosted free tier.

Two independent caps:

1. Per-IP daily quota — anonymous users get N classifications per UTC day.
   Requests that bring their own LLM API key (header ``X-User-API-Key``)
   bypass it.
2. Per-instance daily LLM budget — a hard cap on estimated USD spend across
   the whole instance, irrespective of caller. Resets at UTC midnight.

v1 caveats
----------
* Per-instance state. Cloud Run autoscale means each container has its own
  counters. A user hitting two instances effectively gets ~2x quota and the
  budget is per-instance. v1.1 moves both into Redis or Cloud SQL.
* No persistence — restarts reset everything.
* Estimated cost only — we don't read the LLM's usage tokens; we apply a
  conservative per-call constant per provider.

Use these as defence-in-depth, not as the primary security boundary.
"""

import threading
from datetime import date, datetime, timezone
from typing import Mapping

from app.config import settings


# ---------------------------------------------------------------------------
# Per-IP daily quota
# ---------------------------------------------------------------------------

_quota_lock = threading.Lock()
# {ip: (date, count)}. Stored as a tuple so the date check is part of the
# value rather than a nested dict (smaller, simpler to reason about).
_quota: dict[str, tuple[date, int]] = {}


def _today() -> date:
    return datetime.now(timezone.utc).date()


def is_byo_key_request(headers: Mapping[str, str]) -> bool:
    """True when the caller supplies a non-empty BYO key header.

    Quota and budget both treat BYO-key requests as exempt — the user is
    paying their own LLM bill, so we don't have to ration them.
    """
    value = headers.get(settings.BYO_KEY_HEADER) or headers.get(
        settings.BYO_KEY_HEADER.lower()
    )
    return bool(value)


def check_and_increment_quota(ip: str, limit: int) -> bool:
    """Return ``True`` if the request is within today's per-IP quota and
    increment the counter. Return ``False`` (and leave the counter unchanged)
    when the cap is already hit. The counter resets when the UTC date rolls."""
    today = _today()
    with _quota_lock:
        d, n = _quota.get(ip, (today, 0))
        if d != today:
            d, n = today, 0
        if n >= limit:
            _quota[ip] = (d, n)
            return False
        _quota[ip] = (d, n + 1)
        return True


def decrement_quota(ip: str) -> None:
    """Roll back the most recent ``check_and_increment_quota`` for an IP.

    Called when a request fails *after* we've claimed a quota slot — the
    failure shouldn't burn the user's daily budget.
    """
    today = _today()
    with _quota_lock:
        d, n = _quota.get(ip, (today, 0))
        if d == today and n > 0:
            _quota[ip] = (d, n - 1)


# ---------------------------------------------------------------------------
# Per-instance daily LLM budget
# ---------------------------------------------------------------------------

_budget_lock = threading.Lock()
_budget: dict = {"amount_usd": 0.0, "since": _today()}


# Conservative per-call cost in USD per provider. Assumes ~800 input tokens
# (prompt + goals + recent_events) + ~150 output tokens (JSON answer). Real
# costs will vary by 10-30%; this is a budget, not an invoice.
_PER_CALL_COST_USD: dict[str, float] = {
    "ollama": 0.0,
    "gemini": 0.000105,    # gemini-2.0-flash @ $0.075 in / $0.30 out per M tokens
    "openai": 0.000210,    # gpt-4o-mini @ $0.15 in / $0.60 out per M tokens
    "anthropic": 0.00155,  # claude haiku 4.5 @ $1 in / $5 out per M tokens
}


def estimated_cost_per_call(provider: str) -> float:
    return _PER_CALL_COST_USD.get((provider or "").lower(), 0.0)


def check_budget() -> bool:
    """Return True if today's running spend is still under
    ``settings.DAILY_LLM_BUDGET_USD``. Resets the counter on UTC date roll."""
    today = _today()
    with _budget_lock:
        if _budget["since"] != today:
            _budget["amount_usd"] = 0.0
            _budget["since"] = today
        return _budget["amount_usd"] < settings.DAILY_LLM_BUDGET_USD


def add_to_budget(amount_usd: float) -> None:
    today = _today()
    with _budget_lock:
        if _budget["since"] != today:
            _budget["amount_usd"] = 0.0
            _budget["since"] = today
        _budget["amount_usd"] += amount_usd


def current_budget_usd() -> float:
    """Read-only — primarily for tests."""
    today = _today()
    with _budget_lock:
        if _budget["since"] != today:
            return 0.0
        return _budget["amount_usd"]


# ---------------------------------------------------------------------------
# Test helpers
# ---------------------------------------------------------------------------


def reset_for_tests() -> None:
    """Clear all in-memory state. Tests call this in a fixture so counters
    don't leak between test functions."""
    with _quota_lock:
        _quota.clear()
    with _budget_lock:
        _budget["amount_usd"] = 0.0
        _budget["since"] = _today()
