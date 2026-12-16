#!/bin/bash
set -Eeuo pipefail

SCRIPT_ROOT="$(cd "$(dirname "$0")" && pwd)"
BACKEND_ROOT="$(cd "$SCRIPT_ROOT/.." && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_ROOT/../../.." && pwd)"
VALIDATION="$SCRIPT_ROOT/production-capacity-four-space-validation.sh"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/zhangling-production-validation-smoke.XXXXXX")"
trap 'rm -rf "$ROOT"' EXIT

fake_docker="$ROOT/docker"
fake_curl="$ROOT/curl"
fake_host_admission="$ROOT/host-admission.sh"
fake_capacity="$ROOT/capacity.sh"
fake_four="$ROOT/four-space.sh"
docker_log="$ROOT/docker.log"
curl_log="$ROOT/curl.log"
host_admission_log="$ROOT/host-admission.log"
runtime_env="$ROOT/release-runtime.env"
manifest="$ROOT/release-manifest.env"
evidence="$ROOT/evidence"
backend_image="ghcr.io/example/backend@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
frontend_image="ghcr.io/example/frontend@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

printf '%s\n' 'EXTERNAL_CAPABILITY_POLICY=deferred' >"$runtime_env"
cat >"$manifest" <<EOF
RELEASE_TAG=v1.0.19
BACKEND_IMAGE=$backend_image
FRONTEND_IMAGE=$frontend_image
EOF

cat >"$fake_docker" <<'SH'
#!/bin/bash
set -Eeuo pipefail
printf '%s\n' "$*" >>"${FAKE_DOCKER_LOG:?}"
case "${1:-}" in
  image) test "${2:-}" = inspect ;;
  ps|volume|network) ;;
  rm) ;;
  *) echo "unexpected docker call: $*" >&2; exit 1 ;;
esac
SH

cat >"$fake_curl" <<'SH'
#!/bin/bash
set -Eeuo pipefail
printf '%s\n' "$*" >>"${FAKE_CURL_LOG:?}"
printf '%s\n' '{"status":"ready"}'
SH

cat >"$fake_host_admission" <<'SH'
#!/bin/bash
set -Eeuo pipefail
printf '%s\n' invoked >>"${FAKE_HOST_ADMISSION_LOG:?}"
mkdir -p "$(dirname "${CAPACITY_HOST_ADMISSION_OUTPUT:?}")"
printf '%s\n' '{"schemaVersion":1,"sanitized":true,"ok":true,"logicalCpuCount":4,"cpuQuotaCores":0,"effectiveCpuCores":4,"minimumEffectiveCpuCores":4,"checkedAt":"2026-07-15T00:00:00.000Z"}' \
  >"$CAPACITY_HOST_ADMISSION_OUTPUT"
chmod 0600 "$CAPACITY_HOST_ADMISSION_OUTPUT"
if [ "${FAKE_HOST_CAPACITY_FAIL:-false}" = true ]; then
  echo 'PRODUCTION_CAPACITY_HOST_ADMISSION_INSUFFICIENT' >&2
  exit 1
fi
echo 'PRODUCTION_CAPACITY_HOST_ADMISSION_OK'
SH

cat >"$fake_capacity" <<'SH'
#!/bin/bash
set -Eeuo pipefail
test "$PWD" = "${EXPECTED_CAPACITY_CWD:?}"
python3 - "$CAPACITY_SUMMARY_OUTPUT" "$CAPACITY_RELEASE_TAG" "$CAPACITY_BACKEND_DIGEST" <<'PY'
import json
import os
import sys

target, tag, digest = sys.argv[1:4]
results = []
for stage in (100, 500, 1000):
    for scenario in ('bootstrap', 'tickets', 'approvals', 'accounting-books', 'consultation', 'upload'):
        results.append({
            'concurrency': stage, 'scenario': scenario, 'requests': stage, 'successes': stage,
            'failures': 0, 'successRate': 100, 'p95Ms': 100,
            'thresholdSuccessRate': 99, 'thresholdP95Ms': 4000, 'passed': True
        })
value = {
    'ok': True, 'releaseTag': tag, 'backendImageDigest': digest, 'productionHost': True,
    'isolatedPostgres': True, 'productionDatabaseConnected': False, 'syntheticDataOnly': True,
    'externalProvidersEnabled': False, 'attachmentStorage': 'ephemeral_validation_volume',
    'results': results,
    'integrity': {'writesPassed': True, 'approvalRacePassed': True, 'scopeViolations': 0, 'duplicates': 0},
    'temporaryResourcesCleaned': True, 'completedAt': '2026-07-14T00:00:00.000Z'
}
with open(target, 'w', encoding='utf-8') as handle:
    json.dump(value, handle)
PY
diagnostic_evidence="${CAPACITY_DIAGNOSTICS_OUTPUT}.evidence"
mkdir -p "$diagnostic_evidence"
touch "$diagnostic_evidence/application-resources.ndjson" \
  "$diagnostic_evidence/docker-resources.ndjson" \
  "$diagnostic_evidence/postgres-resources.ndjson" \
  "$diagnostic_evidence/host-resources.ndjson"
validation_passed=true
failed_stage=none
if [ "${FAKE_CAPACITY_FAIL:-false}" = true ]; then
  validation_passed=false
  failed_stage=100-consultation
fi
node scripts/summarize-production-capacity-diagnostics.mjs \
  --evidence-dir="$diagnostic_evidence" \
  --output="$CAPACITY_DIAGNOSTICS_OUTPUT" \
  --release-tag="$CAPACITY_RELEASE_TAG" \
  --backend-digest="$CAPACITY_BACKEND_DIGEST" \
  --production-host=true \
  --validation-passed="$validation_passed" \
  --failed-stage="$failed_stage"
rm -rf "$diagnostic_evidence"
node scripts/summarize-production-capacity-diagnostics.mjs \
  --mark-cleaned="$CAPACITY_DIAGNOSTICS_OUTPUT"
[ "$validation_passed" = true ]
SH

cat >"$fake_four" <<'SH'
#!/bin/bash
set -Eeuo pipefail
test "$PWD" = "${EXPECTED_FOUR_SPACE_CWD:?}"
python3 - "$FOUR_SPACE_SUMMARY_OUTPUT" <<'PY'
import json
import os
import sys

checks = [f'check-{index}' for index in range(1, 22)]
value = {
    'ok': True,
    'workspaces': ['customer', 'finance_operator', 'organization_admin', 'platform_operations'],
    'checkCount': 21, 'checks': checks, 'storageDriver': 'postgres', 'syntheticDataOnly': True,
    'productionDatabaseConnected': False,
    'externalProvidersEnabled': os.environ.get('FAKE_UNSAFE_FOUR') == 'true',
    'temporaryResourcesCleaned': True, 'completedAt': '2026-07-14T00:00:00.000Z'
}
with open(sys.argv[1], 'w', encoding='utf-8') as handle:
    json.dump(value, handle)
PY
SH
chmod +x "$fake_docker" "$fake_curl" "$fake_host_admission"

common_env=(
  "SUDO="
  "DOCKER=$fake_docker"
  "CURL=$fake_curl"
  "FAKE_DOCKER_LOG=$docker_log"
  "FAKE_CURL_LOG=$curl_log"
  "FAKE_HOST_ADMISSION_LOG=$host_admission_log"
  "RELEASE_TAG=v1.0.19"
  "BACKEND_IMAGE=$backend_image"
  "FRONTEND_IMAGE=$frontend_image"
  "RUNTIME_ENV_FILE=$runtime_env"
  "DEPLOYED_MANIFEST=$manifest"
  "PUBLIC_HEALTH_URL=https://app.example.test/health/ready"
  "EVIDENCE_DIR=$evidence"
  "CAPACITY_WRAPPER=$fake_capacity"
  "FOUR_SPACE_WRAPPER=$fake_four"
  "HOST_CAPACITY_ADMISSION=$fake_host_admission"
  "EXPECTED_CAPACITY_CWD=$BACKEND_ROOT"
  "EXPECTED_FOUR_SPACE_CWD=$PROJECT_ROOT"
  "VALIDATION_RUN_KEY=smoke-1"
  "TMPDIR=$ROOT"
)

env "${common_env[@]}" "$VALIDATION" | grep -q 'PRODUCTION_CAPACITY_FOUR_SPACE_VALIDATION_OK'
test "$(wc -l <"$host_admission_log" | tr -d ' ')" = 1
test -s "$evidence/production-capacity-host-admission.json"
test "$(grep -c 'https://app.example.test/health/ready' "$curl_log")" -ge 4
grep -q "image inspect $backend_image" "$docker_log"
grep -q "image inspect $frontend_image" "$docker_log"

python3 - "$evidence/production-capacity-latest.json" "$evidence/production-four-space-latest.json" \
  "$evidence/production-capacity-diagnostics.json" <<'PY'
import json
import sys

capacity = json.load(open(sys.argv[1], encoding='utf-8'))
four = json.load(open(sys.argv[2], encoding='utf-8'))
diagnostics = json.load(open(sys.argv[3], encoding='utf-8'))
assert capacity['ok'] is True and capacity['productionHost'] is True
assert capacity['temporaryResourcesCleaned'] is True
assert capacity['productionDatabaseConnected'] is False
assert len(capacity['results']) == 18
assert four['ok'] is True and four['productionHost'] is True
assert four['releaseTag'] == 'v1.0.19'
assert four['backendImageDigest'].startswith('sha256:')
assert four['frontendImageDigest'].startswith('sha256:')
assert four['temporaryResourcesCleaned'] is True
assert four['externalProvidersEnabled'] is False
assert set(four) == {
    'ok', 'releaseTag', 'backendImageDigest', 'frontendImageDigest', 'productionHost',
    'workspaces', 'checkCount', 'checks', 'storageDriver', 'syntheticDataOnly',
    'productionDatabaseConnected', 'externalProvidersEnabled', 'temporaryResourcesCleaned', 'completedAt'
}
assert diagnostics['sanitized'] is True
assert diagnostics['validationPassed'] is True
assert diagnostics['temporaryResourcesCleaned'] is True
PY
test -z "$(find "$ROOT" -maxdepth 1 -type d -name 'zhangling-production-validation.*' -print -quit)"

: >"$docker_log"
if env "${common_env[@]}" FAKE_HOST_CAPACITY_FAIL=true EVIDENCE_DIR="$ROOT/host-capacity-failure-evidence" \
  VALIDATION_RUN_KEY=smoke-host-capacity-failure "$VALIDATION" \
  >"$ROOT/host-capacity-failure.out" 2>"$ROOT/host-capacity-failure.err"; then
  echo 'insufficient host capacity unexpectedly passed' >&2
  exit 1
fi
grep -q 'PRODUCTION_CAPACITY_HOST_ADMISSION_FAILED' "$ROOT/host-capacity-failure.err"
test -s "$ROOT/host-capacity-failure-evidence/production-capacity-host-admission.json"
test ! -s "$docker_log"

sed "s|FRONTEND_IMAGE=$frontend_image|FRONTEND_IMAGE=ghcr.io/example/frontend@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc|" \
  "$manifest" >"$ROOT/mismatch.env"
if env "${common_env[@]}" DEPLOYED_MANIFEST="$ROOT/mismatch.env" EVIDENCE_DIR="$ROOT/mismatch-evidence" \
  "$VALIDATION" >"$ROOT/mismatch.out" 2>"$ROOT/mismatch.err"; then
  echo 'deployed release mismatch unexpectedly passed' >&2
  exit 1
fi
grep -q 'PRODUCTION_CAPACITY_FOUR_SPACE_DEPLOYED_RELEASE_MISMATCH' "$ROOT/mismatch.err"

if env "${common_env[@]}" FAKE_UNSAFE_FOUR=true EVIDENCE_DIR="$ROOT/unsafe-evidence" \
  VALIDATION_RUN_KEY=smoke-unsafe "$VALIDATION" >"$ROOT/unsafe.out" 2>"$ROOT/unsafe.err"; then
  echo 'unsafe four-space evidence unexpectedly passed' >&2
  exit 1
fi
grep -q 'PRODUCTION_FOUR_SPACE_SUMMARY_FACT_INVALID' "$ROOT/unsafe.err"
test ! -e "$ROOT/unsafe-evidence/production-four-space-latest.json"
test -z "$(find "$ROOT" -maxdepth 1 -type d -name 'zhangling-production-validation.*' -print -quit)"

if env "${common_env[@]}" FAKE_CAPACITY_FAIL=true EVIDENCE_DIR="$ROOT/failed-capacity-evidence" \
  VALIDATION_RUN_KEY=smoke-capacity-failure "$VALIDATION" >"$ROOT/failed-capacity.out" 2>"$ROOT/failed-capacity.err"; then
  echo 'failed capacity unexpectedly passed' >&2
  exit 1
fi
grep -q 'PRODUCTION_CAPACITY_VALIDATION_FAILED' "$ROOT/failed-capacity.err"
python3 - "$ROOT/failed-capacity-evidence/production-capacity-diagnostics.json" <<'PY'
import json
import sys

diagnostics = json.load(open(sys.argv[1], encoding='utf-8'))
assert diagnostics['sanitized'] is True
assert diagnostics['validationPassed'] is False
assert diagnostics['failedStage'] == '100-consultation'
assert diagnostics['temporaryResourcesCleaned'] is True
PY

echo 'PRODUCTION_CAPACITY_FOUR_SPACE_VALIDATION_SMOKE_OK'
