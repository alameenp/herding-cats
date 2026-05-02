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

### 2. Enable the APIs Cloud Run, Cloud Build, and Secret Manager need

```bash
gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com
```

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

## Out of scope (separate PRs)

* Cloud SQL — needed for shared quota / budget across instances and for the
  users table.
* Auth — the deploy is intentionally `--allow-unauthenticated`; per-user
  identity comes with the users table.
* MLflow tracking server — the current deploy uses `file:./mlruns` (logs
  vanish on each cold start). A shared tracking server is a separate PR.
