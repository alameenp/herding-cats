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
    ) -> LLMResponse: ...

    def is_available(self) -> bool: ...
