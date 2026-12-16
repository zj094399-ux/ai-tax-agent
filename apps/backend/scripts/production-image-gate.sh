#!/bin/bash
set -Eeuo pipefail

PROJECT_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)"
DOCKER="${DOCKER:-docker}"
TRIVY_IMAGE="${TRIVY_IMAGE:-aquasec/trivy:0.67.2@sha256:e2b22eac59c02003d8749f5b8d9bd073b62e30fefaef5b7c8371204e0a4b0c08}"
TRIVY_CACHE_DIR="${TRIVY_CACHE_DIR:-$HOME/.cache/zhangling-trivy}"
GIT_SHA="${PRODUCTION_GATE_COMMIT_SHA:-$(git -C "$PROJECT_ROOT" rev-parse HEAD)}"
BACKEND_TAG="zhangling-gate-backend:$GIT_SHA"
FRONTEND_TAG="zhangling-gate-frontend:$GIT_SHA"

cleanup() {
  $DOCKER image rm -f "$BACKEND_TAG" "$FRONTEND_TAG" >/dev/null 2>&1 || true
}
trap cleanup EXIT

$DOCKER info >/dev/null
mkdir -p "$TRIVY_CACHE_DIR"
$DOCKER build \
  --build-arg "GIT_SHA=$GIT_SHA" \
  --build-arg "VERSION=gate-$GIT_SHA" \
  -f "$PROJECT_ROOT/apps/backend/Dockerfile" \
  -t "$BACKEND_TAG" "$PROJECT_ROOT"
$DOCKER build \
  --build-arg "GIT_SHA=$GIT_SHA" \
  --build-arg "VERSION=gate-$GIT_SHA" \
  -f "$PROJECT_ROOT/apps/frontend/Dockerfile" \
  -t "$FRONTEND_TAG" "$PROJECT_ROOT"

retry_trivy_scan() {
  local image="$1"
  for attempt in 1 2 3; do
    if $DOCKER run --rm \
      -v /var/run/docker.sock:/var/run/docker.sock \
      -v "$TRIVY_CACHE_DIR:/root/.cache/trivy" \
      "$TRIVY_IMAGE" image \
      --cache-dir /root/.cache/trivy \
      --skip-version-check \
      --scanners vuln \
      --exit-code 1 \
      --severity MEDIUM,HIGH,CRITICAL \
      --ignore-unfixed \
      "$image"; then
      return 0
    fi
    if [ "$attempt" -lt 3 ]; then
      sleep "$((attempt * 10))"
    fi
  done
  echo "TRIVY_SCAN_FAILED: $image" >&2
  return 1
}

for image in "$BACKEND_TAG" "$FRONTEND_TAG"; do
  retry_trivy_scan "$image"
done

echo "PRODUCTION_IMAGE_GATE_OK $GIT_SHA"
