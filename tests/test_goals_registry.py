import pytest

from app.goals.base import REGISTRY, get_provider_class, register
from app.goals.canvas import CanvasProvider
from app.goals.jira import JiraProvider
from app.goals.linear import LinearProvider
from app.goals.static import StaticProvider


def test_builtin_providers_are_registered():
    # Importing app.goals (transitively via the providers above) registers them.
    assert REGISTRY["static"] is StaticProvider
    assert REGISTRY["canvas"] is CanvasProvider
    assert REGISTRY["jira"] is JiraProvider
    assert REGISTRY["linear"] is LinearProvider


def test_register_decorator_sets_name_attribute():
    saved = REGISTRY.copy()

    @register("temp_test_provider")
    class P:
        def is_configured(self):
            return True

        def fetch(self, ctx):
            return []

    try:
        assert P.name == "temp_test_provider"
        assert REGISTRY["temp_test_provider"] is P
    finally:
        REGISTRY.clear()
        REGISTRY.update(saved)


def test_get_provider_class_raises_keyerror_for_unknown():
    with pytest.raises(KeyError, match="unknown goal provider"):
        get_provider_class("nope")


def test_get_provider_class_returns_registered_class():
    assert get_provider_class("static") is StaticProvider
