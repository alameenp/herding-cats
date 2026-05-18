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
# Production env vars. Written to a YAML file rather than --set-env-vars
# because two of the values (CORS_ALLOWED_ORIGINS, ALLOWED_ORIGINS_REGEX)
# contain `,` and `|` respectively — both of which are delimiter
# candidates that gcloud's --set-env-vars uses, leading to "Bad syntax
# for dict arg" errors however we try to escape them. YAML sidesteps the
# whole class of issues: each value is just a string. See
# https://cloud.google.com/sdk/gcloud/reference/run/deploy#--env-vars-file
ENV_VARS_FILE="$(mktemp -t herding-cats-env.XXXXXX.yaml)"
trap 'rm -f "$ENV_VARS_FILE"' EXIT
cat > "$ENV_VARS_FILE" <<'YAML'
LLM_PROVIDER: gemini
GEMINI_MODEL: gemini-2.5-flash
# /predict-only model override. Round-4 eval (eval/RESULTS.md) showed
# v4_with_nudge × Flash-Lite (Run D) beats v3 × Flash by +0.8 pp on
# overall accuracy AND ships at −56% per-call cost. /summary and
# /extract-goals stay on GEMINI_MODEL (Flash) — the override is
# /predict-only by design.
# DEMO-WEEK (May 18): override flipped from "gemini-2.5-flash-lite" to
# "" so /predict falls back to GEMINI_MODEL above (Flash). Higher
# accuracy at ~2x per-call cost. CALENDAR REMINDER MAY 19: restore
# "gemini-2.5-flash-lite" here to drop /predict back onto the cheaper
# tier — otherwise prod spend roughly doubles on the highest-volume
# endpoint.
GEMINI_MODEL_PREDICT: ""
# Context caching kill switch. ON in production: the v4 prompt's
# static prefix (~3,100 tokens) uploads once and replays for every
# subsequent /predict call. Flip to "false" if Gemini's caches API
# misbehaves; the provider transparently falls back to inline prompts.
GEMINI_USE_CONTEXT_CACHING: "true"
PROMPT_VERSION: v4_distracting_with_nudge
PROMPT_PATH: prompts/classify_v4_distracting_with_nudge.txt
RATE_LIMIT: 60/minute
DAILY_QUOTA_PER_IP: "50"
DAILY_LLM_BUDGET_USD: "5.0"
# DEMO-WEEK ONLY (May 18 demo): activates the kill switch shipped in
# PR #120. While true, /predict, /compact, /summary, /extract-goals,
# /glossary/generate skip both the per-IP quota check AND the budget
# check. Revert to "false" (or remove the line) AFTER the demo —
# CALENDAR REMINDER MAY 19 — otherwise prod runs without abuse
# protection indefinitely.
ABUSE_DISABLED: "true"
ALLOWED_ORIGINS_REGEX: '^(chrome-extension://.*|http://localhost:.*|https://.*\.run\.app)$'
CORS_ALLOWED_ORIGINS: '["chrome-extension://*","http://localhost:*"]'
MEMORY_ENABLE: "false"
MLFLOW_TRACKING_URI: http://104.154.156.34:5000
YAML

echo "Deploying $SERVICE to $REGION (project=$PROJECT_ID)..."
# DEMO-WEEK ONLY (2026-05-17 → 2026-05-18 demo): --min-instances 2
# keeps two warm instances always running and --cpu-boost halves any
# residual cold-start window if an instance recycles. ~$27/month for
# the two reserved instances. Revert this commit after the demo to
# return to scale-to-zero.
gcloud run deploy "$SERVICE" \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --source . \
  --allow-unauthenticated \
  --env-vars-file "$ENV_VARS_FILE" \
  --set-secrets "GEMINI_API_KEY=${SECRET_NAME}:latest" \
  --concurrency 100 \
  --cpu 1 \
  --memory 512Mi \
  --timeout 60s \
  --min-instances 2 \
  --cpu-boost

URL="$(gcloud run services describe "$SERVICE" \
  --project "$PROJECT_ID" --region "$REGION" \
  --format 'value(status.url)')"
echo
echo "Deployed: $URL"
echo
echo "Smoke test:"
echo "  ./scripts/smoke_test.sh $URL"
