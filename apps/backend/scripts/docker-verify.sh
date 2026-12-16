#!/bin/sh
set -eu

IMAGE_NAME="zhangling-ai"
SERVICE_NAME="app"
HEALTH_URL="http://127.0.0.1:3001/health"

compose() {
  docker compose -f docker-compose.yml "$@"
}

fail() {
  echo "FAIL" >&2
  compose logs --no-color "$SERVICE_NAME" >&2 || true
  exit 1
}

command -v docker >/dev/null 2>&1 || {
  echo "FAIL: docker command not found" >&2
  exit 2
}
command -v curl >/dev/null 2>&1 || {
  echo "FAIL: curl command not found" >&2
  exit 2
}

docker info >/dev/null 2>&1 || {
  echo "FAIL: Docker daemon is unavailable" >&2
  exit 2
}

docker build -f Dockerfile -t "$IMAGE_NAME" ../.. || fail
compose up -d || fail
sleep 3

response="$(curl --fail --silent "$HEALTH_URL")" || fail
printf '%s' "$response" | grep -q '"status":"ok"' || fail

container_id="$(compose ps -q "$SERVICE_NAME")"
[ -n "$container_id" ] || fail
[ "$(docker inspect --format '{{.State.Running}}' "$container_id")" = "true" ] || fail

printf '%s\n' "$response"
echo "SUCCESS"
