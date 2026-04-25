from unittest.mock import patch

from app import mlflow_logger


def test_configure_sets_tracking_uri_and_experiment():
    with patch("app.mlflow_logger.mlflow.set_tracking_uri") as uri, patch(
        "app.mlflow_logger.mlflow.set_experiment"
    ) as exp:
        mlflow_logger.configure()
        uri.assert_called_once()
        exp.assert_called_once_with("focuslens_classify")


def test_log_classification_happy_path():
    with patch("app.mlflow_logger.mlflow.start_run"), patch(
        "app.mlflow_logger.mlflow.active_run", return_value=None
    ), patch("app.mlflow_logger.mlflow.log_params") as lp, patch(
        "app.mlflow_logger.mlflow.set_tags"
    ) as st, patch(
        "app.mlflow_logger.mlflow.log_metrics"
    ) as lm:
        mlflow_logger.log_classification(
            inputs={"url": "u", "page_title": "t", "goals": ["g"]},
            output={
                "classification": "PRODUCTIVE",
                "matched_goal": "g",
                "confidence": 0.9,
                "prompt_version": "v1",
            },
            latency_ms=123.4,
        )
        lp.assert_called_once()
        st.assert_called_once()
        lm.assert_called_once()


def test_log_classification_does_not_raise_on_mlflow_failure():
    with patch("app.mlflow_logger.mlflow.start_run", side_effect=Exception("boom")):
        # must not raise
        mlflow_logger.log_classification(
            inputs={"url": "u", "page_title": "t", "goals": []},
            output={"classification": "NEUTRAL", "confidence": 0.0, "prompt_version": "v1"},
            latency_ms=10.0,
        )
