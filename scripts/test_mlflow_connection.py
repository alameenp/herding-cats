"""Smoke-test MLflow connectivity using the configured tracking URI."""

import mlflow

from app.config import settings


def main() -> None:
    mlflow.set_tracking_uri(settings.MLFLOW_TRACKING_URI)
    mlflow.set_experiment("team-project")

    with mlflow.start_run():
        mlflow.log_param("model", "Llama-Test-Connection")
        mlflow.log_metric("connection_status", 1.0)
        print(f"Test run complete! Tracking URI: {settings.MLFLOW_TRACKING_URI}")


if __name__ == "__main__":
    main()
