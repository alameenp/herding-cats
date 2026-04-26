import logging
from collections import defaultdict
from typing import TYPE_CHECKING
from urllib.parse import urlparse

from app.llm.base import LLMProvider
from app.memory.event import ClassificationEvent
from app.schemas import RecentEvent

if TYPE_CHECKING:
    from app.memory.store import MemoryStore

log = logging.getLogger(__name__)


def _domain_of(url: str) -> str:
    try:
        return urlparse(url).netloc or ""
    except Exception:
        return ""


def _summarize_groups(
    llm: LLMProvider,
    groups: dict[tuple[str, str], list[RecentEvent]],
) -> dict[tuple[str, str], str]:
    """Ask the LLM for a one-line summary per (domain, classification) group.
    Skips groups whose LLM call fails."""
    out: dict[tuple[str, str], str] = {}
    for (domain, classification), bucket in groups.items():
        bullets = "\n".join(f"- {e.url} ({e.page_title})" for e in bucket)
        prompt = (
            f"Summarize the following {classification} activity for domain {domain or '(unknown)'} "
            f"in one short sentence (<=120 chars). Activity:\n{bullets}\n\nSummary:"
        )
        try:
            text = llm.generate(prompt, json_mode=False).text.strip()
        except Exception as ex:
            log.warning(
                "compactor: llm generate failed for %s/%s: %s", domain, classification, ex
            )
            continue
        out[(domain, classification)] = text
    return out


def compact_events(llm: LLMProvider, events: list[RecentEvent]) -> list[str]:
    """Group request-supplied events by (domain, classification) and return
    one one-line summary per group. Groups whose LLM call fails are skipped."""
    if not events:
        return []
    groups: dict[tuple[str, str], list[RecentEvent]] = defaultdict(list)
    for ev in events:
        groups[(_domain_of(ev.url), ev.classification.value)].append(ev)
    summaries = _summarize_groups(llm, groups)
    return list(summaries.values())


def _classification_to_recent(ev: ClassificationEvent) -> RecentEvent:
    from app.constants import Classification

    cls = ev.classification
    if isinstance(cls, str):
        cls = Classification(cls)
    return RecentEvent(
        url=ev.url,
        page_title=ev.page_title,
        classification=cls,
        reasoning=None,
        timestamp=ev.ts,
    )


def compact(store: "MemoryStore", older_than_days: int, llm: LLMProvider) -> int:
    """Legacy self-host path: pull old events from `store`, summarize via
    compact_events, write a `summary=True` event back per group, and delete the
    originals. Returns the number of summary events created."""
    raw_events = [e for e in store.list_older_than(older_than_days) if not e.summary]
    if not raw_events:
        return 0

    groups: dict[tuple[str, str], list[ClassificationEvent]] = defaultdict(list)
    for ev in raw_events:
        groups[(ev.domain, ev.classification)].append(ev)

    summary_groups = {
        key: [_classification_to_recent(ev) for ev in bucket]
        for key, bucket in groups.items()
    }
    summaries = _summarize_groups(llm, summary_groups)

    summaries_created = 0
    for (domain, classification), text in summaries.items():
        bucket = groups[(domain, classification)]
        summary_event = ClassificationEvent(
            url=domain or "memory://summary",
            domain=domain,
            page_title=text[:200],
            goals=[],
            classification=classification,
            matched_goal=None,
            confidence=0.0,
            summary=True,
        )
        store.add(summary_event)
        store.delete_ids([ev.id for ev in bucket])
        summaries_created += 1
    return summaries_created
