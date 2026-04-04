# FocusLens

Context-aware productivity classification using a local LLM. Classifies browsing activity against daily goals as productive, neutral, or unproductive.

## Team

- Ameen (FastAPI + Docker)
- [Teammate name] (MLflow server on GCP)

## Run Locally
```bash
git clone https://github.com/To-B-Decided/mlops_project-.git
cd mlops_project-
conda create -n focuslens python=3.11
conda activate focuslens
pip install -r requirements.txt
uvicorn app.main:app --reload
```

Server runs at http://localhost:8000

## Run with Docker
```bash
docker build -t focuslens-api .
docker run -p 8000:8000 focuslens-api
```

## MLflow Tracking Server

Hosted on GCP at: http://104.154.156.34:5000

## Endpoints

- `GET /` — service info
- `GET /health` — health check
- `POST /predict` — classify browsing activity

## Example Request
```bash
curl -X POST http://localhost:8000/predict \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://youtube.com/watch?v=abc",
    "page_title": "SARIMA Tutorial - YouTube",
    "goals": ["Finish ARIMA homework", "Review ML paper"]
  }'
```

## Expected Response
```json
{
  "classification": "PRODUCTIVE",
  "matched_goal": "Finish ARIMA homework",
  "confidence": 0.92,
  "reason": "Page title matches ARIMA study goal",
  "prompt_version": "v1"
}
```