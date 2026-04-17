import os

class Settings:
    def __init__(self):
        self.OLLAMA_URL = os.getenv("OLLAMA_URL","http://localhost:11434")
        self.MLFLOW_TRACKING_URI = os.getenv("MLFLOW_TRACKING_URI","http://104.154.156.34:5000/")
        self.MODEL_NAME = os.getenv("MODEL_NAME","llama3.2:3b")
        self.PROMPT_VERSION = os.getenv("PROMPT_VERSION","v1")
        self.PROMPT_PATH = os.getenv("PROMPT_PATH","/prompts/classify_v1.txt")
settings = Settings()