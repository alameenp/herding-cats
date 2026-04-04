from fastapi import FastAPI, HTTPException
from contextlib import asynccontextmanager
from app.schemas import PredictRequest, PredictResponses, HealthResponse
from app.model import classifier

@asynccontextmanager
async def lifespan(app: FastAPI):
    classifier.load()
    yield

app = FastAPI(
    title="FocusLens API",
    description="Context-aware productivity classification using local LLM",
    lifespan=lifespan
)

@app.get("/")
def root():
    return {
        "service": "FocusLens",
        "description": "Context-aware productivity classifier",
        "endpoints": ["/", "/health", "/predict"]
    }

@app.get("/health", response_model=HealthResponse)
def health():
    return HealthResponse(
        status="healthy" if classifier.is_loaded() else "unhealthy",
        model_loaded=classifier.is_loaded(),
        ollama_status="connected" if classifier.check_ollama() else "disconnected",
        mlflow_model_version=classifier.model_version
    )

@app.post("/predict", response_model=PredictResponses)
def predict(request: PredictRequest):
    if not classifier.is_loaded():
        raise HTTPException(status_code=503, detail="Model not loaded")

    if not classifier.check_ollama():
        raise HTTPException(status_code=503, detail="Ollama not running")

    result = classifier.classify(
        url=request.url,
        page_title=request.page_title,
        goals=request.goals
    )

    return PredictResponses(
        classification=result["classification"],
        matched_goal=result["matched_goal"],
        confidence=result["confidence"],
        reason=result["reason"],
        prompt_version=result["prompt_version"]
    )