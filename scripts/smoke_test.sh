#!/usr/bin/env bash
# Hit the live deployment's main endpoints and assert each returns 200.
#
# Usage:
#   ./scripts/smoke_test.sh https://herding-cats-api-xxxx-uc.a.run.app
# or with the URL env var:
#   URL=https://...run.app ./scripts/smoke_test.sh

set -euo pipefail

URL="${1:-${URL:-}}"
if [[ -z "$URL" ]]; then
  echo "usage: $0 <base-url>" >&2
  exit 2
fi
URL="${URL%/}"  # trim trailing slash

# `-w '%{http_code}'` writes the status code; `-o /dev/null` discards the body.
# We don't pass -f because we want to see the code on a 4xx/5xx, not bail.
hit() {
  local method="$1" path="$2" expected="$3"
  shift 3
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' -X "$method" "$URL$path" "$@")"
  if [[ "$code" == "$expected" ]]; then
    echo "  $method $path -> $code OK"
  else
    echo "  $method $path -> $code (expected $expected)" >&2
    return 1
  fi
}

echo "Smoke-testing $URL"
# /healthz is intentionally skipped: Google's edge intercepts it before it
# reaches Cloud Run (collides with a reserved Kubernetes-style health path),
# so it returns Google's HTML 404 even though FastAPI registers the route.
# /health is functionally identical and not affected.
hit GET  /health  200
hit POST /predict 200 \
  -H "Content-Type: application/json" \
  -d '{"url":"https://arxiv.org/abs/2401.0001","page_title":"Smoke test","goals":["Read paper"]}'
hit GET  /metrics 200
echo "All endpoints healthy."
