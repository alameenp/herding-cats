import logging

from app.goals.base import REGISTRY, Goal, UserContext, get_provider_class

log = logging.getLogger(__name__)


def collect_goals(user_ctx: UserContext, enabled: list[str]) -> list[Goal]:
    """Run each enabled provider in order, dedupe by ``(source, external_id)``,
    and skip providers that are unknown, fail to initialise, are unconfigured,
    or raise on ``fetch``. Order across providers is preserved.
    """
    seen: set[tuple[str, str]] = set()
    out: list[Goal] = []
    for name in enabled:
        try:
            provider_cls = get_provider_class(name)
        except KeyError as ex:
            log.warning("goals: %s, skipping", ex)
            continue
        try:
            provider = provider_cls()
        except Exception as ex:  # pragma: no cover - defensive
            log.warning("goals: provider %r init failed: %s, skipping", name, ex)
            continue
        if not provider.is_configured():
            log.warning("goals: provider %r is not configured, skipping", name)
            continue
        try:
            fetched = provider.fetch(user_ctx)
        except Exception as ex:
            log.warning("goals: provider %r fetch failed: %s, skipping", name, ex)
            continue
        for goal in fetched:
            if goal.external_id is not None:
                key = (goal.source, goal.external_id)
                if key in seen:
                    continue
                seen.add(key)
            out.append(goal)
    return out


__all__ = ["collect_goals", "REGISTRY"]
