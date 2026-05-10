"""Unit tests for app/mlflow_auth.py.

The metadata server is mocked end-to-end via `requests` patching — no
network access. We assert (a) the env var is set on success, (b) failures
are swallowed without breaking subsequent calls, (c) file:// URIs are a
complete no-op, (d) the TTL cache works.
"""

import os
import time
from unittest.mock import MagicMock, patch

import pytest

from app import mlflow_auth


@pytest.fixture(autouse=True)
def _reset():
    mlflow_auth.reset_for_tests()
    yield
    mlflow_auth.reset_for_tests()


def _ok_response(token: str = "fake-id-token"):
    r = MagicMock()
    r.text = token
    r.raise_for_status = MagicMock()
    return r


# ---------------------------------------------------------------------------
# 1. file:// URIs are a no-op (local dev path)
# ---------------------------------------------------------------------------


def test_configure_file_uri_is_noop():
    with patch("app.mlflow_auth.requests.get") as fake_get:
        mlflow_auth.configure_auth_for_tracking_uri("file:./mlruns")
    assert fake_get.call_count == 0
    assert "MLFLOW_TRACKING_TOKEN" not in os.environ
    assert mlflow_auth._peek_for_tests()["audience"] is None


def test_configure_empty_string_is_noop():
    with patch("app.mlflow_auth.requests.get") as fake_get:
        mlflow_auth.configure_auth_for_tracking_uri("")
    assert fake_get.call_count == 0


def test_refresh_with_no_audience_set_is_noop():
    """Defensive: refresh called before configure should silently do
    nothing rather than crash."""
    with patch("app.mlflow_auth.requests.get") as fake_get:
        mlflow_auth.refresh_token_if_needed()
    assert fake_get.call_count == 0


# ---------------------------------------------------------------------------
# 2. HTTPS URI: configure fetches a token and sets the env var
# ---------------------------------------------------------------------------


def test_configure_https_uri_fetches_and_sets_env_var():
    with patch("app.mlflow_auth.requests.get", return_value=_ok_response("tok-1")) as fake_get:
        mlflow_auth.configure_auth_for_tracking_uri(
            "https://mlflow.example.run.app"
        )

    assert fake_get.call_count == 1
    call = fake_get.call_args
    # Hits the metadata server with the configured URI as audience and
    # the required Metadata-Flavor header.
    assert "metadata.google.internal" in call.args[0]
    assert call.kwargs["params"]["audience"] == "https://mlflow.example.run.app"
    assert call.kwargs["headers"] == {"Metadata-Flavor": "Google"}
    assert os.environ["MLFLOW_TRACKING_TOKEN"] == "tok-1"


def test_trailing_slash_stripped_from_audience():
    with patch("app.mlflow_auth.requests.get", return_value=_ok_response()) as fake_get:
        mlflow_auth.configure_auth_for_tracking_uri(
            "https://mlflow.example.run.app/"
        )
    assert fake_get.call_args.kwargs["params"]["audience"] == "https://mlflow.example.run.app"


# ---------------------------------------------------------------------------
# 3. TTL cache: repeat calls within window don't refetch
# ---------------------------------------------------------------------------


def test_repeated_refresh_within_ttl_does_not_refetch():
    with patch(
        "app.mlflow_auth.requests.get",
        side_effect=[_ok_response("tok-1"), _ok_response("tok-2")],
    ) as fake_get:
        mlflow_auth.configure_auth_for_tracking_uri("https://x.example")
        # First call already fired by configure; subsequent refreshes
        # should be no-ops because the cache is fresh.
        for _ in range(5):
            mlflow_auth.refresh_token_if_needed()

    assert fake_get.call_count == 1
    assert os.environ["MLFLOW_TRACKING_TOKEN"] == "tok-1"


def test_refresh_after_ttl_refetches():
    with patch(
        "app.mlflow_auth.requests.get",
        side_effect=[_ok_response("tok-1"), _ok_response("tok-2")],
    ):
        mlflow_auth.configure_auth_for_tracking_uri("https://x.example")
        # Advance the clock past the TTL by mutating the cache timestamp.
        # Cleaner than monkey-patching time.time globally.
        with mlflow_auth._lock:
            mlflow_auth._cached_at = time.time() - (mlflow_auth._TOKEN_TTL_S + 1)
        mlflow_auth.refresh_token_if_needed()

    assert os.environ["MLFLOW_TRACKING_TOKEN"] == "tok-2"


def test_force_refresh_ignores_ttl():
    with patch(
        "app.mlflow_auth.requests.get",
        side_effect=[_ok_response("tok-1"), _ok_response("tok-2")],
    ):
        mlflow_auth.configure_auth_for_tracking_uri("https://x.example")
        mlflow_auth.refresh_token_if_needed(force=True)
    assert os.environ["MLFLOW_TRACKING_TOKEN"] == "tok-2"


# ---------------------------------------------------------------------------
# 4. Failures are swallowed and the previous token is preserved
# ---------------------------------------------------------------------------


def test_metadata_fetch_failure_keeps_previous_token():
    """First fetch succeeds; second (forced) fetch fails. The env var
    should still hold the first token rather than getting wiped — the
    caller would rather try a possibly-still-valid Bearer than guarantee
    a 401."""
    with patch(
        "app.mlflow_auth.requests.get",
        side_effect=[_ok_response("tok-1"), ConnectionError("unreachable")],
    ):
        mlflow_auth.configure_auth_for_tracking_uri("https://x.example")
        assert os.environ["MLFLOW_TRACKING_TOKEN"] == "tok-1"
        mlflow_auth.refresh_token_if_needed(force=True)
        # Failure swallowed; old token still present.
        assert os.environ["MLFLOW_TRACKING_TOKEN"] == "tok-1"


def test_initial_metadata_fetch_failure_does_not_set_env_var():
    """If the very first fetch fails, no env var is set and subsequent
    calls can keep retrying."""
    with patch(
        "app.mlflow_auth.requests.get",
        side_effect=ConnectionError("metadata server unreachable"),
    ):
        mlflow_auth.configure_auth_for_tracking_uri("https://x.example")
    assert "MLFLOW_TRACKING_TOKEN" not in os.environ
    # Audience is still recorded so the next refresh attempt knows where to ask.
    assert mlflow_auth._peek_for_tests()["audience"] == "https://x.example"


def test_metadata_returns_non_2xx():
    """raise_for_status fires; treated as a transient failure."""
    bad = MagicMock()
    bad.text = "you are not authorised"
    bad.raise_for_status = MagicMock(side_effect=Exception("403 Forbidden"))
    with patch("app.mlflow_auth.requests.get", return_value=bad):
        mlflow_auth.configure_auth_for_tracking_uri("https://x.example")
    assert "MLFLOW_TRACKING_TOKEN" not in os.environ


# ---------------------------------------------------------------------------
# 5. The fetch uses a short timeout so a hung metadata server doesn't
# wedge the request handler.
# ---------------------------------------------------------------------------


def test_metadata_call_uses_short_timeout():
    with patch("app.mlflow_auth.requests.get", return_value=_ok_response()) as fake_get:
        mlflow_auth.configure_auth_for_tracking_uri("https://x.example")
    assert fake_get.call_args.kwargs["timeout"] == mlflow_auth._METADATA_TIMEOUT_S
    # Sanity bound — must not be wide enough to hang inference.
    assert fake_get.call_args.kwargs["timeout"] <= 5.0
