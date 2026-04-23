from app.config import settings
import mlflow
import requests
import datetime
class FocusLensClassifier:
    def __init__(self):
        self.model_version = settings.PROMPT_VERSION
        self.mlflow_tracking_uri = settings.MLFLOW_TRACKING_URI
        self.prompt_path = settings.PROMPT_PATH
        self.template = None
    
    def load(self):
        mlflow.set_tracking_uri(self.mlflow_tracking_uri)
        mlflow.set_experiment("Testing_experiment")

        with open(self.prompt_path,"r") as f:
            self.template = f.read()
    
    def is_loaded(self):
        return self.template is not None
    
    def check_ollama(self):
        try:
            r = requests.get(f"{settings.OLLAMA_URL}/api/tags",timeout=2)
            return r.status_code == 200
        except:
            return False
    
    def classify(self, url, page_title, goals):
        goals_formated = "\n".join(["- "+ goal for goal in goals])
        prompt = self.template.format(goals_formated,url,page_title)
        start_time = 
        return {
            "classification":"PRODUCTIVE",
            "matched_goal":goals[0] if goals else None,
            "confidence":0.85,
            "reason":"Mock classification",
            "prompt_version": "mock"
        }
    
classifier = FocusLensClassifier() 