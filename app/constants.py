from enum import Enum


class Classification(str, Enum):
    PRODUCTIVE = "PRODUCTIVE"
    NEUTRAL = "NEUTRAL"
    UNPRODUCTIVE = "UNPRODUCTIVE"


VALID_LABELS = frozenset(c.value for c in Classification)
