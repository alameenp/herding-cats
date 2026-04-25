import logging

import pytest

from app.goals.aggregator import collect_goals
from app.goals.base import REGISTRY, Goal, UserContext, register


class _FakeProvider:
    """Helper base for tests; subclasses set ``hits`` and ``configured``."""

    hits: list[Goal] = []
    configured: bool = True

    def is_configured(self) -> bool:
        return self.configured

    def fetch(self, user_ctx: UserContext) -> list[Goal]:
        return list(self.hits)


@pytest.fixture
def temp_registry():
    """Snapshot REGISTRY so tests can register/unregister freely."""
    saved = REGISTRY.copy()
    yield REGISTRY
    REGISTRY.clear()
    REGISTRY.update(saved)


@pytest.fixture
def aggregator_log(caplog):
    """Bridge caplog into ``app.goals.aggregator``, which the FastAPI lifespan
    configures with ``propagate=False`` so root-level caplog won't see it."""
    logger = logging.getLogger("app.goals.aggregator")
    logger.addHandler(caplog.handler)
    try:
        yield caplog
    finally:
        logger.removeHandler(caplog.handler)


def test_unknown_provider_is_skipped_with_warning(temp_registry, aggregator_log):
    with aggregator_log.at_level(logging.WARNING, logger="app.goals.aggregator"):
        out = collect_goals(UserContext(static_goals=["a"]), enabled=["does-not-exist"])
    assert out == []
    assert any("does-not-exist" in rec.message for rec in aggregator_log.records)


def test_unconfigured_provider_is_skipped(temp_registry, aggregator_log):
    @register("p1")
    class P1(_FakeProvider):
        configured = False
        hits = [Goal(title="x", source="p1")]

    with aggregator_log.at_level(logging.WARNING, logger="app.goals.aggregator"):
        out = collect_goals(UserContext(), enabled=["p1"])
    assert out == []
    assert any("not configured" in rec.message for rec in aggregator_log.records)


def test_provider_fetch_failure_is_skipped(temp_registry, aggregator_log):
    @register("p2")
    class P2(_FakeProvider):
        def fetch(self, user_ctx):
            raise RuntimeError("boom")

    with aggregator_log.at_level(logging.WARNING, logger="app.goals.aggregator"):
        out = collect_goals(UserContext(), enabled=["p2"])
    assert out == []
    assert any("fetch failed" in rec.message for rec in aggregator_log.records)


def test_dedupe_by_source_and_external_id_preserves_first(temp_registry):
    @register("dup")
    class Dup(_FakeProvider):
        hits = [
            Goal(title="first", source="dup", external_id="X"),
            Goal(title="second-dup", source="dup", external_id="X"),
            Goal(title="third", source="dup", external_id="Y"),
        ]

    out = collect_goals(UserContext(), enabled=["dup"])
    assert [g.title for g in out] == ["first", "third"]


def test_no_dedupe_when_external_id_is_none(temp_registry):
    @register("none_id")
    class N(_FakeProvider):
        hits = [
            Goal(title="a", source="none_id"),
            Goal(title="a", source="none_id"),
        ]

    out = collect_goals(UserContext(), enabled=["none_id"])
    assert [g.title for g in out] == ["a", "a"]


def test_order_across_providers_is_preserved(temp_registry):
    @register("a")
    class A(_FakeProvider):
        hits = [Goal(title="from-a", source="a")]

    @register("b")
    class B(_FakeProvider):
        hits = [Goal(title="from-b", source="b")]

    out = collect_goals(UserContext(), enabled=["b", "a"])
    assert [g.title for g in out] == ["from-b", "from-a"]
