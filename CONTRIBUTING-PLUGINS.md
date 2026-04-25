# Adding a new goal provider

Goal providers are plugins that pull a list of `Goal`s from somewhere — the
request itself, an LMS, a ticket tracker, a calendar. They're discovered via a
small registry in [app/goals/base.py](app/goals/base.py) and combined by
[app/goals/aggregator.py](app/goals/aggregator.py).

## 1. Implement the provider

Create a new module under `app/goals/`. Decorate the class with `@register("<name>")`:

```python
# app/goals/notion.py
from app.config import settings
from app.goals.base import Goal, UserContext, register


@register("notion")
class NotionProvider:
    def __init__(self, token: str | None = None):
        self.token = token if token is not None else settings.NOTION_TOKEN

    def is_configured(self) -> bool:
        return bool(self.token)

    def fetch(self, user_ctx: UserContext) -> list[Goal]:
        # Hit your API, build Goal objects.
        return [
            Goal(title="...", source="notion", external_id="...")
        ]
```

The `name` class attribute is set automatically by the decorator; it must be
unique across providers.

## 2. Register the module

Add the import to [app/goals/\_\_init\_\_.py](app/goals/__init__.py) so the
decorator runs when `app.goals` is imported:

```python
from app.goals import canvas, google_calendar, jira, linear, notion, static  # noqa: F401
```

## 3. Add settings

Add any required config to [app/config.py](app/config.py) (default to empty
strings so `is_configured()` returns False until the user fills them in) and
document them in [.env.example](.env.example).

## 4. Add tests

Mirror the existing per-provider tests under `tests/test_goals_<name>.py`. Mock
the HTTP calls — providers should never hit the network in unit tests.

A minimal contract:
- `is_configured()` returns False when required config is missing.
- `is_configured()` returns True when all required config is present.
- `fetch(ctx)` returns `list[Goal]` with `source="<name>"` and (where the
  upstream gives one) a stable `external_id`.
- HTTP errors propagate from `fetch()` — the aggregator catches them.

## 5. Aggregator behaviour you get for free

`collect_goals(ctx, enabled=[...])` will, in order:

1. Skip with a warning if the provider name isn't in the registry.
2. Skip with a warning if `is_configured()` returns False.
3. Skip with a warning if `fetch()` raises.
4. Dedupe by `(source, external_id)` across the whole result list, preserving
   first occurrence.

That means a misconfigured Canvas or a flaky Jira shouldn't take down a
request that also asked for `static`.
