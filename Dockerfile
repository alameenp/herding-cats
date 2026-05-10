FROM python:3.11-slim AS builder
WORKDIR /build
RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
COPY requirements.txt requirements-cloud.txt ./
# Hosted deployment: install runtime + cloud LLM SDKs. Server-side memory
# (ChromaDB) is intentionally excluded — the extension supplies recent_events
# in the request body. Self-hosters who want server-side memory install
# requirements-memory.txt separately.
RUN pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir -r requirements-cloud.txt

FROM python:3.11-slim AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH"
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system app \
    && useradd --system --gid app --home /home/app --create-home app
WORKDIR /app
COPY --from=builder /opt/venv /opt/venv
COPY app ./app
COPY prompts ./prompts
RUN chown -R app:app /app
USER app
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -f http://localhost:${PORT:-8000}/health || exit 1
# Shell form so $PORT expands. Cloud Run injects PORT=8080 and requires the
# container to bind to it; locally we fall back to 8000. `exec` makes
# uvicorn PID 1 so SIGTERM reaches it for graceful shutdown.
CMD exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}
