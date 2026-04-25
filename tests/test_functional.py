import pytest
import requests

pytestmark = pytest.mark.functional

BASE_URL = "http://localhost:8000"


def test_root_endpoint():
    r = requests.get(f"{BASE_URL}/")
    assert r.status_code == 200
    data = r.json()
    assert "service" in data


def test_health_endpoint():
    r = requests.get(f"{BASE_URL}/health")
    assert r.status_code == 200
    data = r.json()
    assert data["model_loaded"] is True
    assert data["ollama_status"] == "connected"


def test_predict_productive_classification():
    r = requests.post(
        f"{BASE_URL}/predict",
        json={
            "url": "https://youtube.com/watch?v=abc",
            "page_title": "SARIMA Time Series Forecasting Tutorial",
            "goals": ["Finish ARIMA homework", "Review ML paper"]
        }
    )
    assert r.status_code == 200
    data = r.json()
    assert data["classification"] in ["PRODUCTIVE", "NEUTRAL", "UNPRODUCTIVE"]
    assert data["confidence"] >= 0.0
    assert data["confidence"] <= 1.0
    assert data["prompt_version"] is not None