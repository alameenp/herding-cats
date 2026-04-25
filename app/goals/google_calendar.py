from pathlib import Path

from app.goals.base import Goal, UserContext, register


@register("google_calendar")
class GoogleCalendarProvider:
    """Scaffold for the Google Calendar provider.

    Real implementation needs an OAuth flow plus the
    ``google-api-python-client`` SDK. ``is_configured()`` returns False until a
    creds JSON exists, so the aggregator will simply skip this provider with a
    warning until the integration is finished.
    """

    CREDS_PATH = Path("~/.focuslens/google_calendar.json").expanduser()

    def is_configured(self) -> bool:
        return self.CREDS_PATH.is_file()

    def fetch(self, user_ctx: UserContext) -> list[Goal]:
        raise NotImplementedError(
            "google_calendar provider is scaffolded but not yet implemented; "
            "OAuth flow and SDK wiring still TODO"
        )
