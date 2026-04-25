import logging
from collections import defaultdict

from app.llm.base import LLMProvider
from app.memory.event import ClassificationEvent
from app.memory.store import MemoryStore

log = logging.getLogger(__name__)


def compact(store: MemoryStore, older_than_days: int, llm: LLMProvider) -> int:
    """Group raw events older than `older_than_days` by (domain, classification),
    ask the LLM for a one-line summary per group, write it back as a
    `summary=True` event, and delete the originals. Returns the number of summary
    events created.
    """
    raw_events = [e for e in store.list_older_than(older_than_days) if not e.summary]
    if not raw_events:
        return 0

    groups: dict[tuple[str, str], list[ClassificationEvent]] = defaultdict(list)
    for e in raw_events:
        groups[(e.domain, e.classification)].append(e)

    summaries_created = 0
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
        store.delete_ids([e.id for e in bucket])
        summaries_created += 1

    return summaries_created
