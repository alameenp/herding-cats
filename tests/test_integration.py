import pytest
import requests
from app.model import classifier
from app.config import settings

pytestmark = pytest.mark.integration


@pytest.fixture(scope="module", autouse=True)
def load_classifier():
    classifier.load()


def test_ollama_is_reachable():
    r = requests.get(f"{settings.OLLAMA_URL}/api/tags", timeout=5)
    assert r.status_code == 200


def test_classify_returns_valid_response():
    result = classifier.classify(
        url="https://youtube.com/watch?v=abc",
        page_title="SARIMA Time Series Tutorial",
        goals=["Finish ARIMA homework"]
    )
    assert result["classification"] in ["PRODUCTIVE", "NEUTRAL", "UNPRODUCTIVE"]
    assert "confidence" in result
    assert "reason" in result
    assert "prompt_version" in result


def test_classify_logs_to_mlflow():
    import mlflow
    mlflow.set_tracking_uri(settings.MLFLOW_TRACKING_URI)
    experiment = mlflow.get_experiment_by_name("focuslens_classify")
    assert experiment is not None
    runs = mlflow.search_runs(experiment_ids=[experiment.experiment_id])
    assert len(runs) > 0