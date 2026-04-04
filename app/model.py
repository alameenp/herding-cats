class FocusLensClassifier:
    def __init__(self):
        self.model_version = "mock"
    
    def load(self):
        pass
    
    def is_loaded(self):
        return True

    def check_ollama(self):
        return True
    
    def classify(self, url, page_title, goals):
        return {
            "classification":"PRODUCTIVE",
            "matched_goal":goals[0] if goals else None,
            "confidence":0.85,
            "reason":"Mock classification",
            "prompt version": "mock"
        }
    
classifier = FocusLensClassifier() 