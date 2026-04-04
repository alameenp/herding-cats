from fastapi import FastAPI, HTTPException
from contextlib import asynccontextmanager
from app.schemas import PredictRequest, PredictResponses, HealthResponse
from app.model import classifier

