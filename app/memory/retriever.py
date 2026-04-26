from typing import TYPE_CHECKING

from app.schemas import RecentEvent

if TYPE_CHECKING:
    from app.memory.store import MemoryStore


def _format_event_lines(events: list[RecentEvent]) -> str:
    lines: list[str] = []
    for ev in events:
        line = f"- {ev.url} ({ev.classification.value})"
        if ev.reasoning:
            line += f" — {ev.reasoning}"
        lines.append(line)
    return "User history:\n" + "\n".join(lines)


def build_personal_context(events: list[RecentEvent]) -> str:
    """Build the prompt's $personal_context block from a client-supplied list
    of RecentEvent. Returns an empty string when no events are given."""
    if not events:
        return ""
    return _format_event_lines(events)


def build_personal_context_from_store(
    store: "MemoryStore", query: str, k: int = 3
) -> str:
    """Legacy server-side path: fetch top-k events from a vector store and
    render the same context block. Internally converts to RecentEvent so the
    rendering stays in one place."""
    from datetime import datetime, timezone

    hits = store.query(query, k=k)
    if not hits:
        return ""
    events: list[RecentEvent] = []
    for h in hits:
        reasoning = None
        if h.summary and h.page_title:
            reasoning = f"summary: {h.page_title}"
        events.append(
            RecentEvent(
                url=h.url or "",
                page_title=h.page_title or "",
                classification=h.classification,
                reasoning=reasoning,
                timestamp=h.ts or datetime.now(timezone.utc),
            )
        )
    return _format_event_lines(events)
