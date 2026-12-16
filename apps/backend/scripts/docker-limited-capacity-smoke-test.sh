#!/bin/bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
SCRIPT="$ROOT/apps/backend/scripts/production-limited-capacity-validation.sh"
runtime="$(mktemp -d "${TMPDIR:-/tmp}/zhangling-limited-docker-smoke.XXXXXX")"
image="zhangling-ai:limited-capacity-smoke"
run_key="docker-smoke-$$"
cleanup() {
  exit_code=$?
  docker ps -aq --filter "label=com.docker.compose.project=zlv-limited-$run_key" | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker volume ls -q --filter "label=com.docker.compose.project=zlv-limited-$run_key" | xargs -r docker volume rm -f >/dev/null 2>&1 || true
  docker network ls -q --filter "label=com.docker.compose.project=zlv-limited-$run_key" | xargs -r docker network rm >/dev/null 2>&1 || true
  docker image rm -f "$image" >/dev/null 2>&1 || true
  rm -rf "$runtime"
  exit "$exit_code"
}
trap cleanup EXIT INT TERM

node --test "$ROOT/apps/backend/server/capacity-validation-route.test.js"
node --test "$ROOT/apps/backend/scripts/summarize-limited-capacity-evidence.test.mjs"
bash "$ROOT/apps/backend/scripts/production-limited-capacity-validation-smoke-test.sh"
bash -n "$SCRIPT"

grep -q 'compose up -d --no-build postgres app' "$SCRIPT"
grep -q 'seed-capacity-identities.mjs' "$SCRIPT"
grep -q 'approval-race-runner.mjs' "$SCRIPT"
grep -q 'assert_project_clean' "$SCRIPT"
grep -q 'SOAK_SECONDS" -ne 1800' "$SCRIPT"
if grep -q 'production-limited-capacity-raw-latest.json' "$ROOT/../.github/workflows/production-limited-capacity-validation.yml"; then
  echo LIMITED_CAPACITY_WORKFLOW_REUSES_RAW_EVIDENCE >&2
  exit 1
fi

docker info >/dev/null
docker build -f "$ROOT/apps/backend/Dockerfile" -t "$image" "$ROOT" >/dev/null
sha="$(git -C "$ROOT" rev-parse HEAD)"
cat >"$runtime/release-manifest.env" <<EOF
RELEASE_TAG=v0.0.0
GIT_SHA=$sha
BACKEND_IMAGE=$image
EOF
mkdir -p "$runtime/evidence"
SUDO="" \
RELEASE_TAG=v0.0.0 \
COMMIT_SHA="$sha" \
BACKEND_IMAGE="$image" \
DEPLOYED_MANIFEST="$runtime/release-manifest.env" \
EVIDENCE_DIR="$runtime/evidence" \
LIMITED_CAPACITY_SMOKE=true \
LIMITED_SOAK_SECONDS=5 \
VALIDATION_RUN_KEY="$run_key" \
  bash "$SCRIPT" | grep -q LIMITED_PRODUCTION_CAPACITY_ORCHESTRATION_SMOKE_OK

node --input-type=module - "$runtime/evidence/limited-capacity-smoke-raw.json" <<'NODE'
import fs from 'node:fs';
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (value.productionDatabaseConnected !== false || value.realDataUsed !== false || value.providersDisabled !== true) process.exit(1);
if (value.profile?.totalActive !== 10 || value.profile?.standardActive !== 8 || value.profile?.queueMax !== 20) process.exit(1);
const limits = new Map([[5,[100,1000]],[8,[99.9,1500]],[10,[99.5,2000]]]);
if (value.scenarios?.length !== 3 || value.scenarios.some((item) => {
  const limit=limits.get(item.concurrency); return !limit || item.requestCount < 100 || item.successRate < limit[0] || item.p95Ms > limit[1];
})) process.exit(1);
if (value.reservation?.standardActive !== 8 || value.reservation?.criticalActive !== 2) process.exit(1);
if (value.overflow?.active !== 10 || value.overflow?.queued !== 20 || value.overflow?.rejected < 1 || value.overflow?.retryAfterSeconds !== 5) process.exit(1);
if (value.timeoutObservedP50Ms < 2500 || value.timeoutObservedP50Ms > 4000 || value.cancelledQueueDelayedWrites !== 0) process.exit(1);
if (value.healthP95Ms > 500 || value.healthSuccessRate !== 100 || value.eventLoopP95Ms > 100) process.exit(1);
if (value.availableMemoryBytes < 1024**3 || value.diskAvailableBytes < 15*1024**3) process.exit(1);
if (value.approvalWinners !== 1 || value.integrity?.lostWrites !== 0 || value.integrity?.duplicateWrites !== 0 || value.integrity?.scopeViolations !== 0) process.exit(1);
if (value.soakSeconds < 5 || value.soakSuccessRate < 99.5) process.exit(1);
NODE

echo DOCKER_LIMITED_CAPACITY_SMOKE_OK
