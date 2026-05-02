import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional, Protocol, runtime_checkable

from app.config import settings
from app.memory.event import ClassificationEvent


@runtime_checkable
class MemoryStore(Protocol):
    def add(self, event: ClassificationEvent) -> None: ...
    def query(self, text: str, k: int = 5) -> list[ClassificationEvent]: ...
    def list_older_than(self, days: int) -> list[ClassificationEvent]: ...
    def purge_older_than(self, days: int) -> int: ...
    def delete_ids(self, ids: list[str]) -> int: ...


def _event_to_metadata(event: ClassificationEvent) -> dict:
    return {
        "id": event.id,
        "ts": event.ts.timestamp(),
        "url": event.url,
        "domain": event.domain,
        "page_title": event.page_title,
        "goals_json": json.dumps(event.goals),
        "classification": event.classification,
        "matched_goal": event.matched_goal or "",
        "confidence": float(event.confidence),
        "summary": bool(event.summary),
    }


def _metadata_to_event(meta: dict) -> ClassificationEvent:
    matched = meta.get("matched_goal") or ""
    return ClassificationEvent(
        id=meta["id"],
        ts=datetime.fromtimestamp(float(meta["ts"]), tz=timezone.utc),
        url=meta.get("url", ""),
        domain=meta.get("domain", ""),
        page_title=meta.get("page_title", ""),
        goals=json.loads(meta.get("goals_json", "[]")),
        classification=meta.get("classification", "NEUTRAL"),
        matched_goal=matched if matched else None,
        confidence=float(meta.get("confidence", 0.0)),
        summary=bool(meta.get("summary", False)),
    )


def _doc_for_event(event: ClassificationEvent) -> str:
    pieces = [event.url, event.page_title, event.classification]
    if event.matched_goal:
        pieces.append(event.matched_goal)
    pieces.extend(event.goals)
    return " | ".join(p for p in pieces if p)


class ChromaMemoryStore:
    def __init__(
        self,
        path: Optional[str] = None,
        collection_name: Optional[str] = None,
    ):
        if collection_name is None:
            collection_name = settings.MEMORY_COLLECTION_NAME
        try:
            import chromadb
            from chromadb.config import Settings as ChromaSettings
        except ImportError as e:
            raise RuntimeError(
                "ChromaDB not installed. Run: pip install -r requirements-memory.txt"
            ) from e

        self._path = path or settings.MEMORY_DB_PATH
        Path(self._path).mkdir(parents=True, exist_ok=True)
        # anonymized_telemetry=False suppresses ChromaDB's outbound telemetry
        # pings (W2). The client otherwise behaves identically.
        self._client = chromadb.PersistentClient(
            path=self._path,
            settings=ChromaSettings(anonymized_telemetry=False),
        )
        self._collection = self._client.get_or_create_collection(name=collection_name)

    def add(self, event: ClassificationEvent) -> None:
        self._collection.add(
            ids=[event.id],
            documents=[_doc_for_event(event)],
            metadatas=[_event_to_metadata(event)],
        )

    def query(self, text: str, k: int = 5) -> list[ClassificationEvent]:
        count = self._collection.count()
        if count == 0:
            return []
        n = min(k, count)
        result = self._collection.query(query_texts=[text], n_results=n)
        metas = (result.get("metadatas") or [[]])[0] or []
        return [_metadata_to_event(m) for m in metas]

    def list_older_than(self, days: int) -> list[ClassificationEvent]:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).timestamp()
        result = self._collection.get(where={"ts": {"$lt": cutoff}})
        metas = result.get("metadatas") or []
        return [_metadata_to_event(m) for m in metas]

    def purge_older_than(self, days: int) -> int:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).timestamp()
        existing = self._collection.get(where={"ts": {"$lt": cutoff}})
        ids = existing.get("ids") or []
        if ids:
            self._collection.delete(ids=ids)
        return len(ids)

    def delete_ids(self, ids: list[str]) -> int:
        if not ids:
            return 0
        self._collection.delete(ids=ids)
        return len(ids)
