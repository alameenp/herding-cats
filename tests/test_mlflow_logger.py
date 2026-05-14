from unittest.mock import patch

from app import mlflow_logger


def test_configure_sets_tracking_uri_and_experiment():
    with patch("app.mlflow_logger.mlflow.set_tracking_uri") as uri, patch(
        "app.mlflow_logger.mlflow.set_experiment"
    ) as exp:
        mlflow_logger.configure()
        uri.assert_called_once()
        exp.assert_called_once_with("focuslens_classify")


def _call_log_classification():
    with patch("app.mlflow_logger.mlflow.start_run"), patch(
        "app.mlflow_logger.mlflow.active_run", return_value=None
    ), patch("app.mlflow_logger.mlflow.log_params") as lp, patch(
        "app.mlflow_logger.mlflow.set_tags"
    ) as st, patch(
        "app.mlflow_logger.mlflow.log_metrics"
    ) as lm:
        mlflow_logger.log_classification(
            inputs={
                "url": "https://example.com/very/sensitive/path?token=abc",
                "page_title": "User's private dashboard — secret project",
                "goals": ["g1", "g2", "g3"],
            },
            output={
                "classification": "PRODUCTIVE",
                "matched_goal": "g1",
                "confidence": 0.9,
                "prompt_version": "v3",
            },
            latency_ms=123.4,
        )
        return lp, st, lm


def test_log_classification_happy_path():
    lp, st, lm = _call_log_classification()
    lp.assert_called_once()
    st.assert_called_once()
    lm.assert_called_once()


def test_log_classification_does_not_log_url_or_url_hash_as_param():
    lp, _, _ = _call_log_classification()
    params = lp.call_args.args[0] if lp.call_args.args else lp.call_args.kwargs
    # No url, no hashed proxy, no title — privacy contract.
    assert "url" not in params
    assert "url_sha256" not in params
    assert "url_hash" not in params
    assert "page_title" not in params
    # And no value in params should contain the raw URL.
    for v in params.values():
        assert "example.com" not in str(v)
        assert "secret project" not in str(v)


def test_log_classification_does_not_log_page_title_or_url_in_tags():
    _, st, _ = _call_log_classification()
    tags = st.call_args.args[0] if st.call_args.args else st.call_args.kwargs
    assert "page_title" not in tags
    assert "url" not in tags
    assert "url_sha256" not in tags
    # matched_goal text would leak project names; only the boolean flag is OK.
    assert "matched_goal" not in tags
    for v in tags.values():
        assert "example.com" not in str(v)
        assert "secret project" not in str(v)


def test_log_classification_logs_required_anonymous_fields():
    lp, st, lm = _call_log_classification()
    params = lp.call_args.args[0] if lp.call_args.args else lp.call_args.kwargs
    tags = st.call_args.args[0] if st.call_args.args else st.call_args.kwargs
    metrics = lm.call_args.args[0] if lm.call_args.args else lm.call_args.kwargs

    assert params["prompt_version"] == "v3"
    assert params["num_goals"] == 3
    assert "model_name" in params

    assert tags["classification"] == "PRODUCTIVE"
    assert tags["matched_goal_present"] == "true"

    assert metrics["latency_ms"] == 123.4
    assert metrics["confidence"] == 0.9


# ---------------------------------------------------------------------------
# Active-model resolution — `model_name` must reflect the LLM provider
# actually serving the request, not the Ollama-era `MODEL_NAME` default.
# Production sets LLM_PROVIDER=gemini and GEMINI_MODEL=... but never
# overrides MODEL_NAME, so reading MODEL_NAME directly mislogs every
# Cloud Run request as "llama3.2:3b". Each provider is tested.
# ---------------------------------------------------------------------------


def _params_with_provider(monkeypatch, provider, **overrides):
    monkeypatch.setattr("app.mlflow_logger.settings.LLM_PROVIDER", provider)
    for k, v in overrides.items():
        monkeypatch.setattr(f"app.mlflow_logger.settings.{k}", v)
    lp, _, _ = _call_log_classification()
    return lp.call_args.args[0] if lp.call_args.args else lp.call_args.kwargs


def test_model_name_resolves_to_gemini_model_when_provider_is_gemini(monkeypatch):
    p = _params_with_provider(
        monkeypatch,
        "gemini",
        GEMINI_MODEL="gemini-2.5-flash",
        MODEL_NAME="llama3.2:3b",
    )
    assert p["model_name"] == "gemini-2.5-flash"
    assert p["llm_provider"] == "gemini"


def test_model_name_resolves_to_anthropic_model_when_provider_is_anthropic(monkeypatch):
    p = _params_with_provider(
        monkeypatch,
        "anthropic",
        ANTHROPIC_MODEL="claude-haiku-4-5-20251001",
        MODEL_NAME="llama3.2:3b",
    )
    assert p["model_name"] == "claude-haiku-4-5-20251001"
    assert p["llm_provider"] == "anthropic"


def test_model_name_resolves_to_openai_model_when_provider_is_openai(monkeypatch):
    p = _params_with_provider(
        monkeypatch,
        "openai",
        OPENAI_MODEL="gpt-4o-mini",
        MODEL_NAME="llama3.2:3b",
    )
    assert p["model_name"] == "gpt-4o-mini"
    assert p["llm_provider"] == "openai"


def test_model_name_falls_back_to_MODEL_NAME_when_provider_is_ollama(monkeypatch):
    p = _params_with_provider(
        monkeypatch,
        "ollama",
        MODEL_NAME="llama3.2:3b",
    )
    assert p["model_name"] == "llama3.2:3b"
    assert p["llm_provider"] == "ollama"


def test_model_name_falls_back_to_MODEL_NAME_when_provider_specific_setting_is_empty(monkeypatch):
    # Defensive: someone sets LLM_PROVIDER=gemini but forgets to set
    # GEMINI_MODEL. Don't crash — fall through to MODEL_NAME.
    p = _params_with_provider(
        monkeypatch,
        "gemini",
        GEMINI_MODEL="",
        MODEL_NAME="llama3.2:3b",
    )
    assert p["model_name"] == "llama3.2:3b"


def test_unknown_provider_falls_back_to_MODEL_NAME(monkeypatch):
    p = _params_with_provider(
        monkeypatch,
        "bedrock",  # not in the provider switch
        MODEL_NAME="llama3.2:3b",
    )
    assert p["model_name"] == "llama3.2:3b"
    assert p["llm_provider"] == "bedrock"


def test_log_classification_matched_goal_present_false_when_no_match():
    with patch("app.mlflow_logger.mlflow.start_run"), patch(
        "app.mlflow_logger.mlflow.active_run", return_value=None
    ), patch("app.mlflow_logger.mlflow.log_params"), patch(
        "app.mlflow_logger.mlflow.set_tags"
    ) as st, patch(
        "app.mlflow_logger.mlflow.log_metrics"
    ):
        mlflow_logger.log_classification(
            inputs={"url": "u", "page_title": "t", "goals": []},
            output={
                "classification": "NEUTRAL",
                "matched_goal": None,
                "confidence": 0.1,
                "prompt_version": "v3",
            },
            latency_ms=10.0,
        )
        tags = st.call_args.args[0] if st.call_args.args else st.call_args.kwargs
        assert tags["matched_goal_present"] == "false"


def test_log_classification_does_not_raise_on_mlflow_failure():
    with patch("app.mlflow_logger.mlflow.start_run", side_effect=Exception("boom")):
        # must not raise
        mlflow_logger.log_classification(
            inputs={"url": "u", "page_title": "t", "goals": []},
            output={"classification": "NEUTRAL", "confidence": 0.0, "prompt_version": "v1"},
            latency_ms=10.0,
        )


def test_log_compact_logs_only_anonymous_counts():
    with patch("app.mlflow_logger.mlflow.start_run"), patch(
        "app.mlflow_logger.mlflow.active_run", return_value=None
    ), patch("app.mlflow_logger.mlflow.log_params") as lp, patch(
        "app.mlflow_logger.mlflow.log_metrics"
    ) as lm:
        mlflow_logger.log_compact(n_events=12, n_summaries=3, latency_ms=45.6)

        params = lp.call_args.args[0] if lp.call_args.args else lp.call_args.kwargs
        metrics = lm.call_args.args[0] if lm.call_args.args else lm.call_args.kwargs

        # No event content — just an endpoint marker and counts.
        assert params == {"endpoint": "compact"}
        assert metrics["n_events"] == 12.0
        assert metrics["n_summaries"] == 3.0
        assert metrics["latency_ms"] == 45.6
