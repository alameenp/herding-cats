import requests

from app.config import settings


def is_available(timeout: float | None = None) -> bool:
    try:
        r = requests.get(
            f"{settings.OLLAMA_URL}/api/tags",
            timeout=timeout if timeout is not None else settings.OLLAMA_HEALTH_TIMEOUT_S,
        )
        return r.status_code == 200
    except requests.RequestException:
        return False


def generate(prompt: str, model: str | None = None, timeout: float | None = None) -> str:
    payload = {
        "model": model or settings.MODEL_NAME,
        "prompt": prompt,
        "stream": False,
        "format": "json",
        "options": {"temperature": 0.2},
    }
    r = requests.post(
        f"{settings.OLLAMA_URL}/api/generate",
        json=payload,
        timeout=timeout if timeout is not None else settings.OLLAMA_TIMEOUT_S,
    )
    r.raise_for_status()
    return r.json()["response"]
