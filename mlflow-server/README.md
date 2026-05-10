# MLflow tracking server

A Cloud Run service that hosts the MLflow UI and accepts tracking writes
from the FastAPI backend (production inference logs) and from local
laptops (eval runs via `scripts/evaluate_prompt.py`).

## What it does

- **Backend store** (run metadata, params, metrics, tags) → Cloud SQL Postgres `mlflow-db`.
- **Artifact store** (logged artefacts, model files, predictions CSVs) → GCS bucket `gs://herding-cats-mlflow-artifacts`.
- **UI** → the same Cloud Run URL, IAM-protected (no anonymous reads).

The image itself is stateless. Every restart re-attaches to the same
backend store and bucket; nothing is lost on redeploy.

## Deploy

One-time setup (Cloud SQL, GCS bucket, Secret Manager) is documented in
[`docs/deploy.md`](../docs/deploy.md#mlflow-tracking-server). Once that's
done:

```bash
./scripts/deploy_mlflow.sh
```

The script reads the SQL password from Secret Manager, formats the
`postgresql+psycopg2://...` connection string with the Cloud SQL unix
socket path, and rolls out a new Cloud Run revision.

The first deploy prints the assigned URL — copy it into:

- `scripts/deploy.sh` → `MLFLOW_TRACKING_URI` env var
- `app/mlflow_auth.py` is generic; no edit needed there

## Access (UI)

Cloud Run with `--no-allow-unauthenticated` doesn't accept unauthenticated
browser requests. Two paths to view the UI:

### a) `gcloud` proxy (recommended for individual developers)

```bash
gcloud run services proxy herding-cats-mlflow \
  --region us-central1 --port 8080
# Then open http://localhost:8080 in a browser
```

The proxy uses your `gcloud` identity, so anyone with `roles/run.invoker`
on the service can browse the UI through their own laptop. No password
sharing, no shared IAP, no extra infrastructure.

### b) Grant a teammate browser access

```bash
gcloud run services add-iam-policy-binding herding-cats-mlflow \
  --region us-central1 \
  --member "user:teammate@example.com" \
  --role roles/run.invoker
```

They then run their own `gcloud run services proxy` against the same
service.

For *unauthenticated* public viewing (e.g. embedded in a slide deck),
redeploy with `--allow-unauthenticated` — but be aware all run names,
prompts, and metric values become world-readable.

## Access (writes from FastAPI)

The FastAPI backend authenticates via Cloud Run service-to-service
identity tokens. [`app/mlflow_auth.py`](../app/mlflow_auth.py) fetches an
ID token from the GCE metadata server (audience = MLflow URL), sets it
as `MLFLOW_TRACKING_TOKEN`, and refreshes it before expiry. The MLflow
Python client picks up the token transparently.

Required IAM grant (also documented in `docs/deploy.md`):

```bash
SA=<PROJECT_NUMBER>-compute@developer.gserviceaccount.com
gcloud run services add-iam-policy-binding herding-cats-mlflow \
  --region us-central1 \
  --member "serviceAccount:${SA}" \
  --role roles/run.invoker
```

Without this, every `/predict` call logs a quiet `mlflow log failed: 401`
warning and the run is dropped (inference still succeeds — MLflow is
swallow-on-failure by design).

## Cost

| Resource | Tier | ~Monthly |
|---|---|---:|
| Cloud SQL `db-f1-micro` (10 GB SSD) | smallest available | ~$10 |
| GCS Standard storage @ <1 GB | sub-cent | <$1 |
| Cloud Run cold-starts (UI traffic only) | scale-to-zero | <$1 |
| **Total** | | **~$11/mo** |

Cloud SQL is the dominant cost and runs even with no traffic. If we
outgrow `db-f1-micro` (unlikely for tracking metadata), a `db-g1-small`
upgrade is a one-line `gcloud sql instances patch` and roughly doubles
the bill.

## Out of scope

- HA Postgres (single zone, no read replica). Acceptable for tracking
  metadata; revisit if MLflow becomes load-bearing for production
  inference paths.
- Identity-Aware Proxy / load balancer for true public-with-auth UI
  access. The gcloud proxy is sufficient for our team.
- Model-registry features (artifact promotion to "Staging" / "Production")
  — MLflow supports them; we just don't use them yet.
