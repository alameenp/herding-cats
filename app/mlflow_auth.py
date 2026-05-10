"""Service-to-service auth for the hosted MLflow tracking server.

The MLflow tracking server runs on Cloud Run with `--no-allow-unauthenticated`,
so every HTTP call needs an `Authorization: Bearer <id-token>` header.
The MLflow Python client reads that header from the `MLFLOW_TRACKING_TOKEN`
env var, so the path is:

    1. configure_auth_for_tracking_uri(uri) — at app startup. Records the
       audience (the MLflow URL) and primes the env var with a fresh token.
    2. refresh_token_if_needed() — called before each MLflow request from
       app/mlflow_logger.py. No-op when the cached token is still fresh.

ID tokens are valid for ~1 hour; we refresh ~10 min early so a request
that takes a while doesn't fall into the expiry gap.

For local dev (MLFLOW_TRACKING_URI=file:./mlruns), this module is a
complete no-op — no env var is set, no metadata server is contacted.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from typing import Optional

import requests

log = logging.getLogger(__name__)

# Compute Engine / Cloud Run metadata server. The path returns a signed
# JWT (ID token), audience-bound to whichever URL we pass.
_METADATA_URL = (
    "http://metadata.google.internal"
    "/computeMetadata/v1/instance/service-accounts/default/identity"
)
_METADATA_HEADERS = {"Metadata-Flavor": "Google"}
_METADATA_TIMEOUT_S = 2.0

# Refresh ~10 min before the 1-hour expiry so a slow request doesn't
# straddle the cutoff.
_TOKEN_TTL_S = 50 * 60

_lock = threading.Lock()
_cached_token: Optional[str] = None
_cached_at: float = 0.0
_audience: Optional[str] = None


def _is_http_uri(uri: str) -> bool:
    return uri.startswith("http://") or uri.startswith("https://")


def configure_auth_for_tracking_uri(tracking_uri: str) -> None:
    """Wire up auth for the configured MLflow URI.

    For `file://...` URIs (local dev), does nothing — MLflow writes
    directly to disk and doesn't need a token. For HTTP(S) URIs,
    records the audience and primes a token immediately so the first
    log call doesn't take the metadata-fetch hit.
    """
    global _audience
    if not _is_http_uri(tracking_uri):
        return
    _audience = tracking_uri.rstrip("/")
    refresh_token_if_needed(force=True)


def refresh_token_if_needed(force: bool = False) -> None:
    """Fetch a new ID token from the metadata server when the cached one
    is missing or older than `_TOKEN_TTL_S`. Cheap and safe to call on
    every MLflow log invocation.

    Failures are swallowed and logged. We deliberately do NOT unset
    `MLFLOW_TRACKING_TOKEN` on failure — the previous token may still
    have minutes of validity left, and 401s from MLflow are themselves
    non-fatal (mlflow_logger swallows them). Better to retry on the
    next call than to guarantee a 401 by clearing the header.
    """
    if _audience is None:
        return  # configure() wasn't called, or URI was file://

    with _lock:
        now = time.time()
        if not force and _cached_token and (now - _cached_at < _TOKEN_TTL_S):
            return

        try:
            resp = requests.get(
                _METADATA_URL,
                params={"audience": _audience},
                headers=_METADATA_HEADERS,
                timeout=_METADATA_TIMEOUT_S,
            )
            resp.raise_for_status()
            token = resp.text.strip()
        except Exception as e:
            log.warning(
                "mlflow_auth_token_fetch_failed dep=metadata op=identity exc=%s",
                type(e).__name__,
            )
            return

        _record_token(token, now)


def _record_token(token: str, when: float) -> None:
    """Internal: store the token in the cache and the env var."""
    global _cached_token, _cached_at
    _cached_token = token
    _cached_at = when
    os.environ["MLFLOW_TRACKING_TOKEN"] = token


def reset_for_tests() -> None:
    """Wipe state so tests don't leak tokens / audience across runs."""
    global _cached_token, _cached_at, _audience
    _cached_token = None
    _cached_at = 0.0
    _audience = None
    os.environ.pop("MLFLOW_TRACKING_TOKEN", None)


def _peek_for_tests() -> dict:
    """Read-only snapshot of internal state. Tests use this to assert the
    token was cached / env var was set."""
    return {
        "audience": _audience,
        "token": _cached_token,
        "cached_at": _cached_at,
    }
