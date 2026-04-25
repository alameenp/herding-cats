"""Shim missing optional cloud SDKs so providers can `import` them.

Tests should mock the SDK call surface; they should not require the real
`anthropic` or `openai` packages to be installed.
"""

import sys
from unittest.mock import MagicMock

for _mod in ("anthropic", "openai"):
    if _mod not in sys.modules:
        sys.modules[_mod] = MagicMock(name=_mod)
