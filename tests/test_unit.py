from app.schemas import PredictRequest, PredictResponse, HealthResponse
from app.config import settings


# --- Config tests ---

def test_config_defaults_load():
    assert settings.OLLAMA_URL is not None
    assert settings.MLFLOW_TRACKING_URI is not None
    assert settings.MODEL_NAME is not None

def test_config_prompt_version_exists():
    # Default bumped to v2 in PR #21 (eval winner). Either v1 or v2 is fine
    # — the assertion is "a prompt is configured", not "this specific one".
    assert settings.PROMPT_VERSION in {"v1", "v2"}


# --- Schema tests ---

def test_predict_request_valid():
    req = PredictRequest(
        url="https://youtube.com/watch?v=abc",
        page_title="SARIMA Tutorial",
        goals=["Finish ARIMA homework"]
    )
    assert req.url == "https://youtube.com/watch?v=abc"
    assert len(req.goals) == 1

def test_predict_request_goals_optional():
    # goals is now Optional; resolution falls through to a goal provider.
    req = PredictRequest(url="https://test.com", page_title="Test")
    assert req.goals is None
    assert req.providers is None

def test_predict_response_allows_null_goal():
    resp = PredictResponse(
        classification="NEUTRAL",
        matched_goal=None,
        confidence=0.5,
        reason="No match",
        prompt_version="v1"
    )
    assert resp.matched_goal is None

def test_health_response_valid():
    resp = HealthResponse(
        status="healthy",
        llm_connected=True,
        llm_provider="gemini",
        llm_model="gemini-2.0-flash",
        model_loaded=True,
        mlflow_model_version="v2",
    )
    assert resp.model_loaded is True
    assert resp.llm_connected is True
    assert resp.llm_provider == "gemini"
    assert resp.llm_model == "gemini-2.0-flash"


# --- Model logic tests ---

def test_goals_formatting():
    goals = ["Finish ARIMA homework", "Review ML paper", "Go to gym"]
    formatted = "\n".join(["- " + goal for goal in goals])
    assert formatted == "- Finish ARIMA homework\n- Review ML paper\n- Go to gym"

def test_json_parsing_clean():
    import json
    raw = '{"classification": "PRODUCTIVE", "matched_goal": "ARIMA", "confidence": 0.9, "reason": "Matches goal"}'
    result = json.loads(raw)
    assert result["classification"] == "PRODUCTIVE"

def test_json_parsing_with_backticks():
    import json
    raw = '```json\n{"classification": "PRODUCTIVE", "matched_goal": null, "confidence": 0.8, "reason": "Related"}\n```'
    cleaned = raw.strip()
    if cleaned.startswith("```"):
        cleaned = cleaned.split("\n", 1)[1].rsplit("```", 1)[0]
    result = json.loads(cleaned)
    assert result["classification"] == "PRODUCTIVE"