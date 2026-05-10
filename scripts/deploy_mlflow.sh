#!/usr/bin/env bash
# Deploy the MLflow tracking server to Cloud Run, backed by Cloud SQL
# Postgres (`mlflow-db`) and a GCS bucket for artifacts.
#
# Prereqs (one-time, see docs/deploy.md):
#   * Cloud SQL instance + database + user created
#   * GCS bucket created
#   * SQL password stored in Secret Manager as `mlflow-sql-password`
#   * Cloud Run runtime SA granted secretmanager.secretAccessor +
#     storage.objectAdmin + cloudsql.client
#
# After this script's first run, copy the printed URL into:
#   * scripts/deploy.sh -> MLFLOW_TRACKING_URI env var
# Otherwise FastAPI keeps writing to file:./mlruns inside its container.

set -euo pipefail

PROJECT_ID="${PROJECT_ID:-mlops-group-project}"
REGION="${REGION:-us-central1}"
SERVICE="${SERVICE:-herding-cats-mlflow}"
SQL_INSTANCE="${SQL_INSTANCE:-mlflow-db}"
DB_NAME="${DB_NAME:-mlflow}"
DB_USER="${DB_USER:-mlflow}"
BUCKET="${BUCKET:-herding-cats-mlflow-artifacts}"
SECRET_NAME="${SECRET_NAME:-mlflow-sql-password}"

# `<project>:<region>:<instance>` is the connection-name format Cloud Run
# uses to mount the SQL unix socket at /cloudsql/<that>. The mount is
# enabled by --add-cloudsql-instances below.
INSTANCE_CONNECTION_NAME="${PROJECT_ID}:${REGION}:${SQL_INSTANCE}"

# Pull the SQL password from Secret Manager at deploy time so it lives
# in the env-var blob Cloud Run holds, not in any committed file. This
# string is ~120 chars including the password, well under the 32 KiB
# env-var-size cap.
SQL_PASSWORD="$(gcloud secrets versions access latest \
  --secret="$SECRET_NAME" --project="$PROJECT_ID")"

BACKEND_STORE="postgresql+psycopg2://${DB_USER}:${SQL_PASSWORD}@/${DB_NAME}?host=/cloudsql/${INSTANCE_CONNECTION_NAME}"
ARTIFACT_ROOT="gs://${BUCKET}"

echo "Deploying $SERVICE to $REGION (project=$PROJECT_ID)..."

# --no-allow-unauthenticated: the UI requires a Google identity. Browser
# users access via `gcloud run services proxy`; FastAPI authenticates
# service-to-service via app/mlflow_auth.py.
gcloud run deploy "$SERVICE" \
  --project "$PROJECT_ID" \
  --region "$REGION" \
  --source ./mlflow-server \
  --no-allow-unauthenticated \
  --add-cloudsql-instances "$INSTANCE_CONNECTION_NAME" \
  --set-env-vars "MLFLOW_BACKEND_STORE_URI=${BACKEND_STORE},MLFLOW_ARTIFACT_ROOT=${ARTIFACT_ROOT}" \
  --memory 1Gi \
  --cpu 1 \
  --port 5000 \
  --timeout 300

URL="$(gcloud run services describe "$SERVICE" \
  --project "$PROJECT_ID" --region "$REGION" \
  --format 'value(status.url)')"

echo
echo "Deployed: $URL"
echo
echo "Next steps:"
echo "  1. Browse the UI:"
echo "       gcloud run services proxy $SERVICE --region $REGION --port 8080"
echo "       open http://localhost:8080"
echo
echo "  2. Update FastAPI to log to this URL:"
echo "       Edit scripts/deploy.sh and add to ENV_VARS:"
echo "         \"MLFLOW_TRACKING_URI=$URL\""
echo "       Then redeploy: ./scripts/deploy.sh"
echo
echo "  3. Grant FastAPI's runtime SA permission to call this service:"
echo "       PROJECT_NUMBER=\$(gcloud projects describe $PROJECT_ID --format='value(projectNumber)')"
echo "       SA=\"\${PROJECT_NUMBER}-compute@developer.gserviceaccount.com\""
echo "       gcloud run services add-iam-policy-binding $SERVICE \\"
echo "         --region $REGION --member \"serviceAccount:\${SA}\" --role roles/run.invoker"
