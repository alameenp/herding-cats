# Fix #01 — Stop logging full URL + client IP on every /predict

## Step 0 — Verify pre-conditions

Before making changes, confirm:

- `app/main.py` exists and contains a `predict` function decorated with `@app.post("/predict", ...)`
- That function calls `log.info("predict_received ...")` somewhere in its body
- `app/main.py` imports `logging` and creates `log = logging.getLogger(__name__)` near the top of the file
- `prometheus_fastapi_instrumentator` is already wired up (it is, around line 140)

If `predict_received` is no longer in `main.py` (e.g. someone already moved it), STOP and report — the privacy fix may have already shipped under a different name.

## Snapshot before editing

`app/main.py` is privacy-sensitive. Before editing, run:

```
cp app/main.py /tmp/main.py.snapshot.txt
```

After you finish, diff against the snapshot and confirm that the only behavior change is to the logging line — no route handlers, abuse logic, or middleware was touched.

## Problem statement

**Audit finding (Privacy contract, Critical, #1 in priority list):**

`app/main.py:236-241` logs the full URL and client IP on every `/predict` call:

```python
log.info(
    "predict_received req=%s url=%s ip=%s",
    req_id,
    body.url,
    _client_ip(request),
)
```

The logging config at `app/main.py:42-63` routes the `app` logger at `INFO` to `sys.stderr`. Cloud Run streams container stderr into Cloud Logging by default and retains it. The product's documented privacy contract states *"URLs and page titles are sent to the LLM provider but NEVER persisted on Herding Cats infrastructure."* This log line directly violates that contract: every classified URL plus the client IP is persisted on Herding Cats infrastructure (Google-managed but billed to and queryable by the project), creating a per-user browsing history any project IAM holder can grep.

The comment block immediately above the log line (lines 229-234) confirms the team queries these logs via `gcloud` filters during production debugging, so the URLs are actively used — not theoretical exposure.

The fix is to (a) stop logging the full URL, (b) replace it with a non-identifying surrogate sufficient for the SPA-debounce debugging use case the comment cites, and (c) stop logging the raw IP — keep a daily-salted hash for rate-limit forensics if needed.

## Fix

### File 1: `app/main.py`

**What to change:**

Around lines 235-241, replace the existing `log.info` block with a version that logs only non-identifying signals.

Pattern: extract the hostname from `body.url` using `urlparse`, and replace the IP with a daily-salted hash. The salt comes from a new module-level constant computed once per UTC day.

Specifically:

1. At the top of `app/main.py`, add `from urllib.parse import urlparse` to the existing stdlib imports.

2. Add a small private helper above `predict` (place it near `_client_ip` which is at line 218). Suggested name: `_host_for_log(url: str) -> str`. It should return `urlparse(url).hostname or ""` inside a `try/except` that returns `""` on any parse error.

3. Add a second private helper: `_ip_fingerprint(ip: str) -> str`. It should return `hashlib.sha256((_today_salt() + ip).encode("utf-8")).hexdigest()[:12]`. The salt rotates daily, so the hash is useless for cross-day correlation but still groups one user's requests within a single day for rate-limit debugging.

4. Add `_today_salt() -> str`. It should return a process-local random salt that rotates at UTC midnight. Simple implementation: a module-level `_SALT_STATE = {"date": None, "salt": ""}`; on each call, compare today's UTC date to the cached one and regenerate via `secrets.token_hex(16)` when stale. Use a `threading.Lock` to make the regenerate read-modify-write safe under the request-thread concurrency model FastAPI uses.

5. Replace the predict_received log line with:
   ```python
   log.info(
       "predict_received req=%s host=%s ip_fp=%s",
       req_id,
       _host_for_log(body.url),
       _ip_fingerprint(_client_ip(request)),
   )
   ```

6. Update the comment block above (lines 229-234) to say: *"`host=` is the hostname only — full URL is privacy-sensitive and never logged. `ip_fp=` is a daily-rotating hash of the client IP for within-day correlation of repeat-classify symptoms; the salt is process-local and rotates at UTC midnight, so the hash is useless across days or instances."* Drop the reference to `gcloud filter url=...` since that query path is going away.

**What NOT to change in this file:**

- The abuse-prevention path (lines 249-296). The IP itself is still passed to `abuse.check_and_increment_quota`; only the logging IP is hashed.
- The `_client_ip` helper at line 218. Both the logger and the abuse layer call it; we only hash at the log boundary.
- Any other endpoint. `/compact`, `/summary`, `/extract-goals`, `/glossary/generate` already do not log user-controlled URLs or text bodies (verified in audit).

### File 2: `tests/test_main.py` (or wherever the `/predict` tests live)

If a test file already imports `app.main` and exercises `/predict`, add a test asserting the new log format. If no such file exists, create `tests/test_predict_logging.py`.

**What to add:**

Use `caplog` (pytest's logging fixture) to capture log records from the `app.main` logger when a `/predict` call is dispatched. Assert that:

- The captured log message contains `host=` and `ip_fp=`.
- The captured log message does NOT contain the substring of the test URL beyond its host (e.g. if the test posts `https://example.com/secret/path?q=...`, the log must not contain `/secret/path` or `?q=`).
- The captured log message does NOT contain the raw IP (`127.0.0.1` for the TestClient default — assert the substring is absent).

## Tests

Add the following test cases. Each is one assertion of behavior; do not write boilerplate setup beyond what other tests in the suite already provide:

- Test that the `predict_received` log line contains `host=example.com` when the request URL is `https://example.com/path/that/should/not/leak`.
- Test that the `predict_received` log line does NOT contain the path segment from the request URL.
- Test that the `predict_received` log line does NOT contain the raw `127.0.0.1` substring (the TestClient default).
- Test that two requests from the same IP within the same day produce the SAME `ip_fp` value (within-day correlation works).
- Test that `_host_for_log("not-a-real-url")` returns `""` rather than raising.
- Test that `_ip_fingerprint("")` returns a 12-char hex string (no crash on empty IP).

## Acceptance criteria

1. `app/main.py:236-241` (or the equivalent renumbered location after the helper additions) logs `host=` not `url=` and `ip_fp=` not `ip=`.
2. The `_host_for_log` helper returns the hostname only and never the path or query.
3. The `_ip_fingerprint` helper produces a hash, not the raw IP.
4. The daily salt rotates at UTC midnight (verified by a test that mocks `datetime` if practical, or by inspection of `_today_salt`).
5. No other log line in `app/main.py` introduces a URL or raw IP. Verify via `git grep "body.url" app/main.py` — should match only the abuse-check call, not any log line.
6. The existing /predict tests still pass without modification (the change is observability-only).
7. The PR diff for `app/main.py` is under 60 lines added + modified combined.

## Compatibility notes

This is a logging-format change. No storage shape changes. No request/response schema changes. No deploy.sh changes.

Cloud Logging queries that filtered on `url=` will break. Document the new field name (`host=`) in the PR description so anyone with bookmarked queries can update them.

## Out of scope (do NOT touch in this PR)

- Other log lines elsewhere in `app/`. The audit confirmed only `app/main.py:236-241` leaks URLs to logs; other backend log calls already use `type(e).__name__` style and don't include user data. Don't sweep for them in this PR.
- The extension's `console.warn` paths. Those land in the user's local devtools and are not server-side persistence. Audit finding P-2 is acknowledged but out of scope here.
- Cloud Logging retention or IAM configuration. Out of scope; flag for ops follow-up in the PR description.
- The abuse-prevention code path. Even though it consumes the unhashed IP, that's a request-lifetime use, not persistence.
- The `predict_received` comment's mention of `docs/deploy.md#debugging-production` — leave the doc link in place; update the body to reference `host=` instead of `url=`.

## Do NOT auto-promote to production

This is a server-side code change. Do NOT modify `scripts/deploy.sh`. After merge, the user will manually re-deploy via the existing pipeline. Document in the PR description: *"After merge: run `./scripts/deploy.sh` to roll out. No env var changes required."*

## Time budget

This task is scoped for approximately **30 minutes** of focused work. If you exceed **45 minutes** without finishing the `app/main.py` edit, stop and report status rather than continuing. The fix is small; the time goes into the tests, especially the salt-rotation assertion.

## Deliverable

**Branch name:** `fix/privacy-redact-predict-log`

**PR description must include:**

1. Reference to audit finding P-1 and the line cited (`app/main.py:236-241`).
2. A "before / after" pair showing the previous log line and the new one (so reviewers can confirm the host-only redaction at a glance).
3. The note from the **Compatibility notes** section about `gcloud` query updates.
4. The note from **Do NOT auto-promote** about manual re-deploy.
5. An explicit privacy-contract restoration claim: *"After this merge, `/predict` no longer persists user URLs or raw IPs on Herding Cats infrastructure. The remaining hash-based ip_fp uses a daily-rotating process-local salt."*

**Estimated PR diff size:** 100-200 lines (mostly tests).
