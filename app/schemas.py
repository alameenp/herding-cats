from pydantic import BaseModel, Field

class PredictRequest(BaseModel):
    url:str = Field(..., example = "https://youtube.com/watch?v=abc123")
    page_title:str = Field(..., example = "SARIMA Tutorial - YouTube")
    goals:list[str] = Field(..., example = ["Finish ARIMA homework", "Review ML paper"])

class PredictResponses(BaseModel):
    classification: str = Field(..., example="PRODUCTIVE")
    matched_goal: str| None = Field(None, example="Finish ARIMA homework")
    confidence: float = Field(..., example = 0.92)
    reason: str = Field(..., example = "Page title matches ARIMA study goal")
    prompt_version: str = Field(..., example = "v1")

class HealthResponse(BaseModel):
    status:str = Field(..., example = "healthy")
    model_loaded:bool = Field(..., example = True)
    ollama_status:str = Field(..., example = "Connected")
    mlflow_model_version:str = Field(..., example = "v1")



