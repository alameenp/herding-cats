from app.memory.store import MemoryStore


def build_personal_context(store: MemoryStore, query: str, k: int = 3) -> str:
    hits = store.query(query, k=k)
    if not hits:
        return ""
    lines = [
        f"- {h.url} ({h.classification}, conf={h.confidence:.2f})"
        + (f" — summary: {h.page_title}" if h.summary else "")
        for h in hits
    ]
    return "User history:\n" + "\n".join(lines)
