"""URL helpers shared across the backend.

`domain_of` was previously duplicated in app/model.py and
app/memory/compactor.py with the same try/except shape; this module is
the single home.
"""

from urllib.parse import urlparse


def domain_of(url: str) -> str:
    """Hostname for `url`, or `""` if parsing fails or the URL has no host.

    Anything that goes wrong (urlparse can raise on truly malformed input)
    returns the empty string — callers always want a string back, never an
    exception, since this is used to bucket events for logging/grouping.
    """
    try:
        return urlparse(url).netloc or ""
    except Exception:
        return ""
