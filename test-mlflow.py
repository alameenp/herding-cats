import mlflow

mlflow.set_tracking_uri("http://104.154.156.34:5000")

mlflow.set_experiment("team-project")

with mlflow.start_run():
    mlflow.log_param("model", "Llama-Test-Connection")
    
    mlflow.log_metric("connection_status", 1.0)
    
    print("Test run complete! Check your browser at http://104.154.156.34:5000")