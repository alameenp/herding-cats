import requests

from app.config import settings


def is_available(timeout: float = 2.0) -> bool:
    try:
        r = requests.get(f"{settings.OLLAMA_URL}/api/tags", timeout=timeout)
        return r.status_code == 200
    except requests.RequestException:
        return False


def generate(prompt: str, model: str | None = None, timeout: float = 60.0) -> str:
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
        timeout=timeout,
    )
    r.raise_for_status()
    return r.json()["response"]
