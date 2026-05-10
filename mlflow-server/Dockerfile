# Single-purpose image for the MLflow tracking server. Cloud Run runs the
# CMD below as PID 1; mlflow's own server handles graceful shutdown on
# SIGTERM. We keep the layer thin (no app code, no working dir) — every
# stateful concern lives in Cloud SQL (metadata) and GCS (artifacts).

FROM python:3.11-slim

# psycopg2-binary keeps the build hermetic — no need for libpq-dev.
# google-cloud-storage is the GCS artifact-store backend mlflow uses
# when MLFLOW_ARTIFACT_ROOT starts with gs://.
RUN pip install --no-cache-dir \
    mlflow==2.16.2 \
    psycopg2-binary==2.9.9 \
    google-cloud-storage==2.18.2

EXPOSE 5000

# Both env vars are injected by `gcloud run deploy --set-env-vars` (see
# scripts/deploy_mlflow.sh). The Cloud SQL connection uses the unix-socket
# path Cloud Run mounts at /cloudsql/<INSTANCE_CONNECTION_NAME>.
CMD ["sh", "-c", "mlflow server \
  --host 0.0.0.0 --port 5000 \
  --backend-store-uri ${MLFLOW_BACKEND_STORE_URI} \
  --default-artifact-root ${MLFLOW_ARTIFACT_ROOT}"]
