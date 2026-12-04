FROM python:3.12-slim
WORKDIR /app
RUN pip install --no-cache-dir --default-timeout=120 --retries 5 "fastapi>=0.115" "uvicorn>=0.30" "httpx>=0.27" "websockets>=13"
COPY app/ ./app/
ENV ARI_URL=http://asterisk:8088 DIALER_DB=/data/dialer.sqlite3
RUN mkdir -p /data
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
