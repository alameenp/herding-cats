from typing import Optional, Protocol, runtime_checkable

from pydantic import BaseModel


class LLMResponse(BaseModel):
    text: str
    model: str
    latency_ms: float
    usage: Optional[dict] = None


@runtime_checkable
class LLMProvider(Protocol):
    name: str
    model: str

    def generate(
        self,
        prompt: str,
        *,
        temperature: float = 0.2,
        max_tokens: Optional[int] = None,
        json_mode: bool = True,
        # Optional static-prefix hint. Providers that support context
        # caching (Gemini today) use it to skip re-sending the static
        # part of the prompt each call. Other providers ignore it and
        # treat `prompt` as the full input — the caller is responsible
        # for passing the concatenated prompt in `prompt` so legacy
        # paths keep working.
        prompt_prefix: Optional[str] = None,
    ) -> LLMResponse: ...

    def is_available(self) -> bool: ...
