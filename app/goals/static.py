from app.goals.base import Goal, UserContext, register


@register("static")
class StaticProvider:
    """Returns the goals the caller already supplied verbatim."""

    def is_configured(self) -> bool:
        return True

    def fetch(self, user_ctx: UserContext) -> list[Goal]:
        if not user_ctx.static_goals:
            return []
        return [Goal(title=g, source="static") for g in user_ctx.static_goals]
