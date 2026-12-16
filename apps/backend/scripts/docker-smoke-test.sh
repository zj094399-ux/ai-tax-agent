#!/bin/sh
set -eu

IMAGE_NAME="${IMAGE_NAME:-zhangling-ai:smoke}"
CONTAINER_NAME="${CONTAINER_NAME:-zhangling-ai-smoke}"
HOST_PORT="${HOST_PORT:-3011}"

require_command() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "missing required command: $1" >&2
    exit 2
  }
}

cleanup() {
  docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
}

require_command docker
require_command curl
require_command openssl
docker info >/dev/null
trap cleanup EXIT INT TERM
cleanup

TOKEN_SECRET="$(openssl rand -base64 32)"
CUSTOMER_INITIAL_PASSWORD="$(openssl rand -base64 24)"
SERVICE_INITIAL_PASSWORD="$(openssl rand -base64 24)"
ADMIN_INITIAL_PASSWORD="$(openssl rand -base64 24)"
export TOKEN_SECRET CUSTOMER_INITIAL_PASSWORD SERVICE_INITIAL_PASSWORD ADMIN_INITIAL_PASSWORD

docker build --pull -f Dockerfile -t "$IMAGE_NAME" ../..
docker run -d \
  --name "$CONTAINER_NAME" \
  --read-only \
  --tmpfs /tmp:size=64m,mode=1777 \
  --tmpfs /app/data:size=64m,mode=0700,uid=1000,gid=1000 \
  --tmpfs /app/backups:size=64m,mode=0700,uid=1000,gid=1000 \
  --tmpfs /app/logs:size=16m,mode=0700,uid=1000,gid=1000 \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  -e NODE_ENV=test \
  -e PRODUCTION_READINESS_REQUIRED=false \
  -e HOST=0.0.0.0 \
  -e PORT=3001 \
  -e SQLITE_DATABASE_PATH=/app/data/smoke.sqlite \
  -e API_EXECUTION_ENABLED=false \
  -e PROVIDER_EXECUTION_ENV=sandbox \
  -e TOKEN_SECRET \
  -e CUSTOMER_INITIAL_PASSWORD \
  -e SERVICE_INITIAL_PASSWORD \
  -e ADMIN_INITIAL_PASSWORD \
  -p "127.0.0.1:${HOST_PORT}:3001" \
  "$IMAGE_NAME" >/dev/null

response="$(curl --retry 30 --retry-delay 1 --retry-connrefused \
  --retry-all-errors \
  --fail --silent "http://127.0.0.1:${HOST_PORT}/health")"
printf '%s' "$response" | grep -q '"status":"ok"'
printf '%s' "$response" | grep -q '"service":"zhangling-ai"'

runtime_uid="$(docker exec "$CONTAINER_NAME" id -u)"
[ "$runtime_uid" != "0" ] || {
  echo "container is running as root" >&2
  exit 1
}

docker inspect --format '{{.State.Running}}' "$CONTAINER_NAME" | grep -q '^true$'
echo "Docker smoke test passed: build, run, non-root and /health."
