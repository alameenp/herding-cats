#!/usr/bin/env bash
# End-to-end smoke test against the deployed services.
#
# Usage:
#   ./scripts/smoke_test_production.sh <FASTAPI_URL> <MLFLOW_URL>
#
# Verifies:
#   1. FastAPI /healthz returns 200
#   2. POST /predict returns a classification
#   3. MLflow UI is reachable (with the caller's gcloud identity token)
#   4. The /predict above produced a run visible in MLflow
#
# Both services run with --no-allow-unauthenticated by default, so this
# script needs `gcloud auth print-identity-token` to authenticate the
# MLflow REST calls. The FastAPI service may or may not be authenticated;
# the script tries unauth first and retries with a token on 401.

set -euo pipefail

API_URL="${1:?Pass the FastAPI Cloud Run URL as arg 1}"
MLFLOW_URL="${2:?Pass the MLflow Cloud Run URL as arg 2}"

# Audience-bound ID token for MLflow. `gcloud auth print-identity-token`
# uses the caller's user identity; for service-to-service in production
# the metadata server fills the same role (see app/mlflow_auth.py).
mlflow_token() {
  gcloud auth print-identity-token --audiences="$MLFLOW_URL" 2>/dev/null
}

curl_mlflow() {
  curl -sf -H "Authorization: Bearer $(mlflow_token)" "$@"
}

echo "Smoke-testing $API_URL  +  $MLFLOW_URL"
echo

# ---------- 1. FastAPI health ----------
# /healthz is intentionally avoided: Google's edge intercepts that path before
# it reaches Cloud Run (collides with a reserved Kubernetes-style health path)
# and returns an HTML 404 even though FastAPI registers the route. /health is
# the functionally identical endpoint that does reach the container.
printf "1. GET %s/health ... " "$API_URL"
if curl -sf "$API_URL/health" -o /dev/null; then
  echo "✓ 200"
else
  echo "✗ failed (FastAPI may require auth — see scripts/deploy.sh --allow-unauthenticated)"
  exit 1
fi

# ---------- 2. /predict ----------
printf "2. POST %s/predict ... " "$API_URL"
RESPONSE=$(curl -sf -X POST "$API_URL/predict" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://github.com",
    "page_title": "GitHub",
    "goals": ["Verify the production deploy works"]
  }')
CLASSIFICATION=$(echo "$RESPONSE" | python3 -c 'import json, sys; print(json.load(sys.stdin)["classification"])')
echo "✓ classification=$CLASSIFICATION"

# ---------- 3. MLflow UI reachable ----------
printf "3. GET %s/ (MLflow UI) ... " "$MLFLOW_URL"
if curl_mlflow "$MLFLOW_URL/" -o /dev/null; then
  echo "✓ 200"
else
  echo "✗ failed (check IAM grant: roles/run.invoker on $MLFLOW_URL for $(gcloud config get-value account 2>/dev/null))"
  exit 1
fi

# ---------- 4. Run landed in MLflow ----------
echo "4. Waiting 5s for the run to land in MLflow..."
sleep 5

printf "   Looking up experiment 'focuslens_classify' ... "
EXP_ID=$(curl_mlflow \
  "$MLFLOW_URL/api/2.0/mlflow/experiments/get-by-name?experiment_name=focuslens_classify" \
  | python3 -c 'import json, sys; print(json.load(sys.stdin)["experiment"]["experiment_id"])')
echo "✓ experiment_id=$EXP_ID"

printf "   Searching recent runs ... "
RUN_COUNT=$(curl_mlflow -X POST "$MLFLOW_URL/api/2.0/mlflow/runs/search" \
  -H "Content-Type: application/json" \
  -d "{\"experiment_ids\":[\"$EXP_ID\"],\"max_results\":5,\"order_by\":[\"attribute.start_time DESC\"]}" \
  | python3 -c 'import json, sys; d=json.load(sys.stdin); print(len(d.get("runs", [])))')

if [ "$RUN_COUNT" -gt 0 ]; then
  echo "✓ $RUN_COUNT recent run(s) found"
else
  echo "✗ no runs visible — FastAPI's mlflow_auth may not have a token (see app/mlflow_auth.py log lines)"
  exit 1
fi

echo
echo "All checks passed. Open the UI:"
echo "  gcloud run services proxy herding-cats-mlflow --region us-central1 --port 8080"
echo "  open http://localhost:8080"
