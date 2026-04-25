"""Compact old memory events into per-(domain, classification) summaries.

Usage: python -m scripts.compact_memory --days 7
"""

import argparse
import logging

from app.config import settings
from app.llm.factory import get_provider
from app.memory.compactor import compact
from app.memory.store import ChromaMemoryStore


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--days",
        type=int,
        default=settings.MEMORY_RETENTION_DAYS,
        help="Compact events older than this many days (default: MEMORY_RETENTION_DAYS).",
    )
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    store = ChromaMemoryStore()
    llm = get_provider()
    n = compact(store, older_than_days=args.days, llm=llm)
    print(f"Compacted {n} group(s) into summary events.")


if __name__ == "__main__":
    main()
