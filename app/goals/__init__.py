"""Goal-source plugins.

Importing this package registers the built-in providers so they appear in
``app.goals.base.REGISTRY``. To add a new provider see CONTRIBUTING-PLUGINS.md.
"""

# Side-effectful imports — each module's @register decorator runs on import.
from app.goals import canvas, google_calendar, jira, linear, static  # noqa: F401
