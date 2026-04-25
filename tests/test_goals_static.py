from app.goals.base import UserContext
from app.goals.static import StaticProvider


def test_static_is_always_configured():
    assert StaticProvider().is_configured() is True


def test_static_returns_empty_when_no_goals():
    assert StaticProvider().fetch(UserContext()) == []
    assert StaticProvider().fetch(UserContext(static_goals=[])) == []


def test_static_wraps_goal_strings():
    goals = StaticProvider().fetch(UserContext(static_goals=["a", "b"]))
    assert [g.title for g in goals] == ["a", "b"]
    assert all(g.source == "static" for g in goals)
    assert all(g.external_id is None for g in goals)
