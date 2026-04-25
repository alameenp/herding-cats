import asyncio
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.model import classifier


@pytest.mark.asyncio
async def test_concurrent_predicts_no_state_bleed():
    with patch("app.model.get_provider", return_value=MagicMock()), patch(
        "app.model.mlflow_logger.configure"
    ):
        classifier.load()
    with patch.object(classifier, "check_llm", return_value=True), patch.object(
        classifier,
        "classify",
        return_value={
            "classification": "NEUTRAL",
            "matched_goal": None,
            "confidence": 0.5,
            "reason": "r",
            "prompt_version": "v1",
        },
    ):
        c = TestClient(app)

        def one():
            return c.post(
                "/predict",
                json={"url": "https://x.com", "page_title": "t", "goals": ["g"]},
            )

        results = await asyncio.gather(*[asyncio.to_thread(one) for _ in range(50)])
        assert all(r.status_code == 200 for r in results)
