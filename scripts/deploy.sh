#!/usr/bin/env bash
# Deploy the FastAPI backend to Cloud Run from source. Cloud Build picks up
# the Dockerfile in the repo root.
#
# Usage:
#   PROJECT_ID=mlops-group-project ./scripts/deploy.sh
#
# Defaults below match the team GCP project; override via env vars.
# Run docs/deploy.md once for the one-time setup (project, APIs, Secret
# Manager) before this script will work.

set -euo pipefail

PROJECT_ID="${PROJECT_ID:-mlops-group-project}"
REGION="${REGION:-us-central1}"
SERVICE="${SERVICE:-herding-cats-api}"
SECRET_NAME="${SECRET_NAME:-gemini-api-key}"

# Production env. Tighten DAILY_QUOTA_PER_IP / DAILY_LLM_BUDGET_USD here as
# usage stabilises. ALLOWED_ORIGINS_REGEX is intentionally narrow — it lets
# the Chrome extension and any Cloud Run *.run.app forwarder through.
ENV_VARS=(
  "LLM_PROVIDER=gemini"
  "GEMINI_MODEL=gemini-2.0-flash"
  "RATE_LIMIT=60/minute"
  "DAILY_QUOTA_PER_IP=50"
  "DAILY_LLM_BUDGET_USD=5.0"
  "ALLOWED_ORIGINS_REGEX=^(chrome-extension://.*|http://localhost:.*|https://.*\\.run\\.app)\$"
  "CORS_ALLOWED_ORIGINS=chrome-extension://*,http://localhost:*"
  "MEMORY_ENABLE=false"
)
# `gcloud --set-env-vars` defaults to comma as the dict separator. Some of
# our values (CORS_ALLOWED_ORIGINS) contain commas of their own, which
# splits in the wrong place ("Bad syntax for dict arg: [http://...]").
# The `^|^` prefix tells gcloud to use `|` as the separator instead so
# embedded commas are unambiguous. See `gcloud topic escaping`.
ENV_VARS_FLAG="^|^$(IFS='|'; echo "${ENV_VARS[*]}")"

echo "Deploying $SERVICE to $REGION (project=$PROJECT_ID)..."
gcloud run deploy "$SERVICE" \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --source . \
  --allow-unauthenticated \
  --set-env-vars "$ENV_VARS_FLAG" \
  --set-secrets "GEMINI_API_KEY=${SECRET_NAME}:latest" \
  --concurrency 100 \
  --cpu 1 \
  --memory 512Mi \
  --timeout 60s

URL="$(gcloud run services describe "$SERVICE" \
  --project "$PROJECT_ID" --region "$REGION" \
  --format 'value(status.url)')"
echo
echo "Deployed: $URL"
echo
echo "Smoke test:"
echo "  ./scripts/smoke_test.sh $URL"
