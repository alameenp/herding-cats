"""Shim missing optional cloud SDKs so providers can `import` them.

Tests should mock the SDK call surface; they should not require the real
``anthropic`` / ``openai`` / ``google-genai`` packages to be installed.
"""

import os
import sys
from unittest.mock import MagicMock

# Disable per-IP rate limiting in tests so the 60/min default doesn't trip
# during fast or concurrent suites. Must be set BEFORE app.config is imported.
os.environ.setdefault("RATE_LIMIT", "")
# Same for the daily quota and budget caps — set absurdly high so non-abuse
# tests never hit them. tests/test_abuse.py patches them to small numbers
# locally to exercise the limits.
os.environ.setdefault("DAILY_QUOTA_PER_IP", "1000000")
os.environ.setdefault("DAILY_LLM_BUDGET_USD", "1000000")
# Origin guard off by default — tests/test_abuse.py enables it explicitly.
os.environ.setdefault("ALLOWED_ORIGINS_REGEX", "")

for _mod in ("anthropic", "openai"):
    if _mod not in sys.modules:
        sys.modules[_mod] = MagicMock(name=_mod)

# google-genai is imported as `from google import genai`. The `google` package
# may already be a real namespace package (used by mlflow's google.protobuf,
# google-cloud-*, etc.), so don't replace it. Only inject google.genai when
# the real SDK is missing, both as a sys.modules entry (for `import
# google.genai`) and as an attribute on `google` (for `from google import
# genai`).
try:
    from google import genai as _real_genai  # type: ignore[unused-ignore]
    del _real_genai
except ImportError:
    if "google" not in sys.modules:
        # Build a real package-shaped namespace so other google.* imports
        # (notably google.protobuf for mlflow) keep working.
        import types
        _google = types.ModuleType("google")
        _google.__path__ = []  # mark as a package
        sys.modules["google"] = _google
    _genai = MagicMock(name="google.genai")
    sys.modules["google.genai"] = _genai
    setattr(sys.modules["google"], "genai", _genai)
