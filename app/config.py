import os

class Settings:
    def __init__(self):
        self.OLLAMA_URL = os.getenv("OLLAMA_URL","http://localhost:11434")
        self.MLFLOW_TRACKING_URI = os.getenv("MLFLOW_TRACKING_URI","http://localhost:5000")
        self.MODEL_NAME = os.getenv("MODEL_NAME","llama3.2:3b")
        self.PROMPT_VERSION = os.getenv("PROMPT_VERSION","v1")
settings = Settings()