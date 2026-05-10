# Deploying the FocusLens API to Cloud Run

This walks through deploying the FastAPI backend to Google Cloud Run. The
target shape is **anonymous public access with a 50/IP/day quota plus a
$5/day budget cap**, and an exempt path for power users who bring their own
API key (header `X-User-API-Key`).

The team's GCP project is `mlops-group-project`; substitute your own if
you're forking.

## One-time setup

### 1. gcloud + project

```bash
gcloud auth login
gcloud config set project mlops-group-project
```

### 2. Enable the APIs Cloud Run, Cloud Build, Secret Manager, Cloud SQL, and GCS need

```bash
gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  sqladmin.googleapis.com \
  storage.googleapis.com
```

`sqladmin` and `storage` are for the hosted MLflow service (Phase 2 below). Safe to enable up-front even if you defer the MLflow deploy.

### 3. Create the Gemini API key as a Secret Manager secret

```bash
# Create the secret container.
gcloud secrets create gemini-api-key --replication-policy=automatic

# Add the actual key as the first version. Replace the literal with your key.
echo -n "YOUR-GEMINI-API-KEY" | \
  gcloud secrets versions add gemini-api-key --data-file=-
```

If you ever rotate the key, run the `versions add` command again — the
deploy script always asks Cloud Run for `:latest`, so the new version takes
effect on the next deploy (or on `gcloud run services update`).

### 4. Grant the Cloud Run runtime service account read access to the secret

```bash
PROJECT_ID=mlops-group-project
PROJECT_NUMBER="$(gcloud projects describe $PROJECT_ID --format='value(projectNumber)')"
COMPUTE_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"

gcloud secrets add-iam-policy-binding gemini-api-key \
  --member "serviceAccount:${COMPUTE_SA}" \
  --role roles/secretmanager.secretAccessor
```

(Cloud Run uses the default compute service account unless you wire one
explicitly. For a hardened deploy, create a dedicated service account; for
the student-project phase, the default is fine.)

## Deploy

```bash
./scripts/deploy.sh
```

That builds from source via Cloud Build (no local Docker daemon needed),
publishes the image to Artifact Registry, and rolls out a new Cloud Run
revision. Defaults match `cloud-run/service.yaml`:

| Setting | Value |
|---|---|
| Region | `us-central1` |
| Service | `herding-cats-api` |
| CPU | 1 |
| Memory | 512 MiB |
| Concurrency | 100 |
| Timeout | 60 s |
| Min instances | 0 |
| Max instances | 10 |
| `LLM_PROVIDER` | `gemini` |
| `RATE_LIMIT` | `60/minute` (per IP, per slowapi) |
| `DAILY_QUOTA_PER_IP` | `50` |
| `DAILY_LLM_BUDGET_USD` | `5.0` |
| `ALLOWED_ORIGINS_REGEX` | `^(chrome-extension://.*\|http://localhost:.*\|https://.*\.run\.app)$` |
| `MEMORY_ENABLE` | `false` (memory comes from `recent_events` in the request body) |
| Secret | `GEMINI_API_KEY` mounted from `gemini-api-key:latest` |

Override any of those via the script's env vars:

```bash
PROJECT_ID=mlops-group-project REGION=europe-west1 SERVICE=herding-cats-eu \
  ./scripts/deploy.sh
```

### Automatic deploys (CD)

Every push to `main` auto-deploys to Cloud Run after the `ci` workflow
goes green. The CD workflow lives at
[`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) and
fires via `workflow_run` so a red CI never deploys.

**What runs:**
1. Wait for `ci` to complete on `main`.
2. Skip if the head commit only touched docs / extension / non-backend
   files (path filter is done inline because GitHub doesn't honour
   `paths:` on `workflow_run` triggers).
3. `gcloud auth` with the service-account key, then `./scripts/deploy.sh`.
4. Smoke-test the freshly deployed revision: `GET /health` returns 200,
   `POST /predict` returns a classification.
5. **Rollback if smoke fails:** the workflow shifts 100% traffic to the
   previous revision via `gcloud run services update-traffic … --to-revisions`
   and exits non-zero so the Actions tab surfaces the rollback. The
   manual flow in [Rolling back](#rolling-back) remains for everything
   else.

**Required repo secrets:**

| Secret | Value |
|---|---|
| `GCP_SA_KEY` | JSON key for a deploy service account. Roles needed: `roles/run.admin`, `roles/storage.admin` (Cloud Build pulls + pushes), `roles/iam.serviceAccountUser` on the runtime SA, and `roles/secretmanager.secretAccessor` on `gemini-api-key`. |
| `GCP_PROJECT_ID` | e.g. `mlops-group-project`. |

Create the deploy SA once, then add the JSON to the repo secrets:

```bash
PROJECT_ID=mlops-group-project
SA_NAME=github-actions-deploy
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')

gcloud iam service-accounts create "$SA_NAME" \
  --project="$PROJECT_ID" \
  --display-name="GitHub Actions Cloud Run deployer"

for ROLE in roles/run.admin roles/storage.admin roles/iam.serviceAccountUser roles/cloudbuild.builds.editor; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="serviceAccount:${SA_EMAIL}" --role="$ROLE"
done

# Allow the deployer to act-as the Cloud Run runtime SA (the compute SA
# the rolled-out revision will use).
gcloud iam service-accounts add-iam-policy-binding \
  "${PROJECT_NUMBER}-compute@developer.gserviceaccount.com" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role=roles/iam.serviceAccountUser

gcloud secrets add-iam-policy-binding gemini-api-key \
  --member="serviceAccount:${SA_EMAIL}" \
  --role=roles/secretmanager.secretAccessor

gcloud iam service-accounts keys create ./github-actions-deploy.json \
  --iam-account="$SA_EMAIL"
# Then: paste the JSON file's contents into the GCP_SA_KEY repo secret.
# Don't commit the JSON file; delete it locally after adding the secret.
```

**Path filter — what triggers a deploy:**

The deploy job runs on every `ci` success, but skips the deploy + smoke
steps unless the head commit touched one of:

- `app/**`
- `requirements*.txt`
- `Dockerfile`
- `scripts/deploy.sh`

Doc-only / extension-only / slides-only commits get a fast green tick
with no Cloud Run revision created.

## Smoke-test the live URL

```bash
URL="$(gcloud run services describe herding-cats-api \
  --region us-central1 --format 'value(status.url)')"
./scripts/smoke_test.sh "$URL"
```

Expected output:

```
Smoke-testing https://herding-cats-api-xxxxx-uc.a.run.app
  GET /healthz -> 200 OK
  GET /health  -> 200 OK
  POST /predict -> 200 OK
  GET /metrics -> 200 OK
All endpoints healthy.
```

## Operational notes

### Quota and budget are per-instance

Both counters live in process memory. Cloud Run autoscaling means each
container has its own counter:

* `DAILY_QUOTA_PER_IP=50` is enforced **per container**. If autoscaling
  spins up two containers and the same caller hits both, they effectively
  get up to ~100 requests in a day. Acceptable for the student-project
  phase; tightened to a real per-IP cap when we move counters into
  Redis / Cloud SQL (v1.1).
* `DAILY_LLM_BUDGET_USD=5.0` is also per-container. With max-scale 10 and
  the worst case (every container saturated), the **theoretical** ceiling
  is $50/day. With the default Gemini per-call cost (~$0.0001), the IP
  cap kicks in long before money does.

### BYO key path

Power users (today: us, internally) can hit `/predict` with header
`X-User-API-Key: <anything-non-empty>` to bypass the quota and budget.
The header value isn't validated — that responsibility belongs to the
LLM provider downstream. (The intent is the user supplies their own
Gemini/OpenAI/Anthropic key and pays the bill; the server uses
**that** key for the LLM call. Wiring the BYO key through to the LLM
call is in a follow-up PR.)

### Rolling back

```bash
gcloud run revisions list --service herding-cats-api --region us-central1
gcloud run services update-traffic herding-cats-api \
  --to-revisions REVISION_NAME=100 --region us-central1
```

### Tail logs

```bash
gcloud run services logs tail herding-cats-api --region us-central1
```

Filter on the structured warnings the app emits, e.g.:

* `llm_generate_failed dep=llm op=generate exc=…`
* `mlflow_log_failed dep=mlflow op=log_classification exc=…`
* `memory_write_failed dep=chromadb op=add_event exc=…`

### Debugging production

Each `/predict` call emits a one-line `predict_received` log with a short
correlation id, the request URL, and the client IP:

```
INFO predict_received req=a1b2c3d4 url=https://example.com/x ip=1.2.3.4
```

Useful queries:

```bash
# Stream live request volume.
gcloud logging tail \
  'resource.type="cloud_run_revision"
   AND resource.labels.service_name="herding-cats-api"
   AND textPayload=~"predict_received"' \
  --project mlops-group-project

# Pull the last 50 predict calls into a single column for eyeballing.
gcloud logging read \
  'resource.type="cloud_run_revision"
   AND resource.labels.service_name="herding-cats-api"
   AND textPayload=~"predict_received"' \
  --project mlops-group-project --limit 50 \
  --format='value(timestamp,textPayload)' --order=desc
```

**Spotting the SPA duplicate-call bug:** two `predict_received` lines for
the same URL within ~1 s come from a single page open that the extension
debounce should have collapsed. If you see this on LinkedIn / Instagram /
Twitter, either `TAB_UPDATE_DEBOUNCE_MS` (in `extension/lib/config.js`)
needs bumping or the canonicalization strip list is missing a tracking
param the SPA is mutating mid-load.

For one-off latency or error investigations, click the **Logs URL** that
`gcloud run deploy` prints — it deep-links into the Cloud Console with
the right service+revision filter pre-applied.

### Updating just the env vars

```bash
gcloud run services update herding-cats-api \
  --region us-central1 \
  --update-env-vars DAILY_QUOTA_PER_IP=100
```

### Updating just the secret reference

```bash
gcloud run services update herding-cats-api \
  --region us-central1 \
  --update-secrets GEMINI_API_KEY=gemini-api-key:latest
```

## MLflow tracking server

### Current state: external IP server

Production currently logs to a team-owned MLflow server at
`http://104.154.156.34:5000` (Compute Engine VM, MLflow 2.22.4, no auth).
The URL is wired into [`scripts/deploy.sh`](../scripts/deploy.sh)'s
`MLFLOW_TRACKING_URI` env var. FastAPI's `app/mlflow_auth.py` runs but
the Bearer token it attaches is ignored by the unauth'd server — harmless,
not load-bearing.

**Workflow when the MLflow URL changes:**

1. Edit the `MLFLOW_TRACKING_URI` line inside the YAML heredoc in
   `scripts/deploy.sh` (no quoting needed for plain URLs).
2. Redeploy FastAPI: `./scripts/deploy.sh`. The URL is read at deploy
   time, baked into the revision's env vars — there is no runtime
   override path.
3. Verify: `./scripts/smoke_test_production.sh "$API_URL" "$MLFLOW_URL"`
   should report a smoke-test run visible in the experiment.

**Caveats with the current setup:**
- Plain HTTP, no auth — anyone who can reach the IP can read/write runs.
  Acceptable for a class project; not for anything regulated.
- Artifacts are stored on the VM's local disk (`/home/wonjungy/mlflow-data/`),
  not GCS. App-side logging is metric/param only, so this rarely matters
  in practice — but if the VM dies, history is lost.
- The VM is owned by another teammate; if it's deleted, FastAPI's MLflow
  logging silently no-ops (the swallow-on-failure path in `app/mlflow_logger.py`).

### Future migration: hosted Cloud Run + Cloud SQL

The phases below describe replacing the IP server with a self-hosted
MLflow Cloud Run service backed by Cloud SQL Postgres for metadata and a
GCS bucket for artifacts. **Not currently in use** — left as a runbook
for when we want to move off the team VM.

**Cost:** ~$11/month — Cloud SQL `db-f1-micro` is the dominant cost
(~$10/mo, runs even with no traffic). GCS Standard storage at <1 GB
adds <$1. Cloud Run cold-starts for UI traffic add <$1.

### Phase 1 — One-time MLflow infrastructure setup

```bash
PROJECT_ID=mlops-group-project
REGION=us-central1

# 1. Cloud SQL instance (Postgres 15, smallest tier)
gcloud sql instances create mlflow-db \
  --database-version=POSTGRES_15 \
  --tier=db-f1-micro \
  --region=$REGION \
  --storage-size=10GB \
  --storage-type=SSD

gcloud sql databases create mlflow --instance=mlflow-db

# 2. SQL user — pick a strong password, you'll never type it again
SQL_PASSWORD="$(openssl rand -base64 32)"
gcloud sql users create mlflow \
  --instance=mlflow-db \
  --password="$SQL_PASSWORD"

# 3. Store the password in Secret Manager so the deploy script can read it
echo -n "$SQL_PASSWORD" | gcloud secrets create mlflow-sql-password \
  --data-file=- --replication-policy=automatic
unset SQL_PASSWORD  # don't leave it in shell history

# 4. GCS bucket for MLflow artifacts
gcloud storage buckets create gs://herding-cats-mlflow-artifacts \
  --location=$REGION \
  --uniform-bucket-level-access
```

### Phase 2 — Grant the Cloud Run runtime SA the right permissions

The same service account FastAPI already uses also runs the MLflow
container. Three roles needed:

```bash
PROJECT_ID=mlops-group-project
PROJECT_NUMBER="$(gcloud projects describe $PROJECT_ID --format='value(projectNumber)')"
SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"

# (a) Read the SQL password from Secret Manager
gcloud secrets add-iam-policy-binding mlflow-sql-password \
  --member "serviceAccount:${SA}" \
  --role roles/secretmanager.secretAccessor

# (b) Read/write artifact files in the GCS bucket
gcloud storage buckets add-iam-policy-binding gs://herding-cats-mlflow-artifacts \
  --member "serviceAccount:${SA}" \
  --role roles/storage.objectAdmin

# (c) Connect to Cloud SQL via the unix socket Cloud Run mounts
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member "serviceAccount:${SA}" \
  --role roles/cloudsql.client
```

### Phase 3 — Deploy the MLflow tracking server

```bash
./scripts/deploy_mlflow.sh
```

The script reads the SQL password from Secret Manager, formats the
`postgresql+psycopg2://...` connection string with the Cloud SQL unix
socket path, and rolls out `herding-cats-mlflow` with
`--no-allow-unauthenticated` (UI requires a Google identity).

### Phase 4 — Service-to-service IAM grant (FastAPI → MLflow)

After the MLflow service is deployed, give the same compute SA permission
to *invoke* it. Without this, every `/predict` call quietly fails to log
to MLflow with a 401 (inference still succeeds — MLflow is
swallow-on-failure).

```bash
gcloud run services add-iam-policy-binding herding-cats-mlflow \
  --region $REGION \
  --member "serviceAccount:${SA}" \
  --role roles/run.invoker
```

The actual auth handshake is in [`app/mlflow_auth.py`](../app/mlflow_auth.py)
— it fetches an audience-bound ID token from the GCE metadata server
and refreshes it ~10 min before its 1-hour expiry.

### Phase 5 — Wire FastAPI to log to the hosted MLflow

After Phase 3, copy the printed URL into the YAML heredoc inside
[`scripts/deploy.sh`](../scripts/deploy.sh) — replace the existing
`MLFLOW_TRACKING_URI:` line:

```yaml
MLFLOW_TRACKING_URI: https://herding-cats-mlflow-<HASH>-uc.a.run.app
```

Then redeploy FastAPI: `./scripts/deploy.sh`. Verify with the smoke test:

```bash
./scripts/smoke_test_production.sh "$API_URL" "$MLFLOW_URL"
```

### Browsing the MLflow UI

Cloud Run with `--no-allow-unauthenticated` doesn't accept browser
visits without auth. Use the gcloud proxy:

```bash
gcloud run services proxy herding-cats-mlflow \
  --region us-central1 --port 8080
# then open http://localhost:8080
```

To grant a teammate the same access:

```bash
gcloud run services add-iam-policy-binding herding-cats-mlflow \
  --region us-central1 \
  --member "user:teammate@example.com" \
  --role roles/run.invoker
```

They run their own `gcloud run services proxy` against the same service.

## Out of scope (separate PRs)

* Cloud SQL for FastAPI — needed for shared quota / budget across instances
  and for the users table. Today still in-process per Cloud Run instance.
* Auth on FastAPI — the deploy is intentionally `--allow-unauthenticated`;
  per-user identity comes with the users table.
* Identity-Aware Proxy (IAP) on MLflow — would let us drop the gcloud
  proxy step in favour of a real "log in with Google" flow at a public
  URL. Adds a load balancer ($18/mo) so deferred until we have viewers
  who can't run gcloud.
