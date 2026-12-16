#!/bin/bash
set -Eeuo pipefail

SCRIPT_ROOT="$(cd "$(dirname "$0")" && pwd)"
DOCKER="${DOCKER:-docker}"
CURL="${CURL:-curl}"
PYTHON="${PYTHON:-python3}"
SUDO="${SUDO-sudo}"
RELEASE_TAG="${RELEASE_TAG:?RELEASE_TAG is required}"
BACKEND_IMAGE="${BACKEND_IMAGE:?BACKEND_IMAGE is required}"
FRONTEND_IMAGE="${FRONTEND_IMAGE:?FRONTEND_IMAGE is required}"
RUNTIME_ENV_FILE="${RUNTIME_ENV_FILE:-/srv/tax-app/release-runtime.env}"
DEPLOYED_MANIFEST="${DEPLOYED_MANIFEST:-/srv/tax-app/release-manifest.env}"
PUBLIC_HEALTH_URL="${PUBLIC_HEALTH_URL:-https://app.tax.example/health/ready}"
EVIDENCE_DIR="${EVIDENCE_DIR:?EVIDENCE_DIR is required}"
CAPACITY_WRAPPER="${CAPACITY_WRAPPER:-$SCRIPT_ROOT/docker-capacity-smoke-test.sh}"
FOUR_SPACE_WRAPPER="${FOUR_SPACE_WRAPPER:-$SCRIPT_ROOT/docker-four-space-validation.sh}"
HOST_CAPACITY_ADMISSION="${HOST_CAPACITY_ADMISSION:-$SCRIPT_ROOT/production-capacity-host-admission.sh}"

if ! [[ "$RELEASE_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || \
  ! [[ "$BACKEND_IMAGE" =~ ^[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$ ]] || \
  ! [[ "$FRONTEND_IMAGE" =~ ^[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$ ]] || \
  ! [[ "$PUBLIC_HEALTH_URL" =~ ^https:// ]]; then
  echo 'PRODUCTION_CAPACITY_FOUR_SPACE_INPUT_INVALID' >&2
  exit 1
fi

run_sudo() {
  if [ -n "$SUDO" ]; then
    # SUDO may intentionally be a wrapper command in smoke tests.
    # shellcheck disable=SC2086
    $SUDO "$@"
  else
    "$@"
  fi
}

run_docker() {
  if [ -n "$SUDO" ]; then
    # shellcheck disable=SC2086
    $SUDO $DOCKER "$@"
  else
    # shellcheck disable=SC2086
    $DOCKER "$@"
  fi
}

run_curl() {
  # CURL may intentionally contain a wrapper command in smoke tests.
  # shellcheck disable=SC2086
  $CURL "$@"
}

run_sudo test -s "$RUNTIME_ENV_FILE"
run_sudo test -s "$DEPLOYED_MANIFEST"
if [ ! -r "$CAPACITY_WRAPPER" ] || [ ! -r "$FOUR_SPACE_WRAPPER" ] || \
  [ ! -r "$HOST_CAPACITY_ADMISSION" ]; then
  echo 'PRODUCTION_CAPACITY_FOUR_SPACE_WRAPPER_UNREADABLE' >&2
  exit 1
fi

deployed_tag="$(run_sudo sed -n 's/^RELEASE_TAG=//p' "$DEPLOYED_MANIFEST")"
deployed_backend="$(run_sudo sed -n 's/^BACKEND_IMAGE=//p' "$DEPLOYED_MANIFEST")"
deployed_frontend="$(run_sudo sed -n 's/^FRONTEND_IMAGE=//p' "$DEPLOYED_MANIFEST")"
if [ "$deployed_tag" != "$RELEASE_TAG" ] || \
  [ "$deployed_backend" != "$BACKEND_IMAGE" ] || \
  [ "$deployed_frontend" != "$FRONTEND_IMAGE" ]; then
  echo 'PRODUCTION_CAPACITY_FOUR_SPACE_DEPLOYED_RELEASE_MISMATCH' >&2
  exit 1
fi

mkdir -p "$EVIDENCE_DIR"
chmod 0700 "$EVIDENCE_DIR"
host_admission_output="$EVIDENCE_DIR/production-capacity-host-admission.json"
if ! MINIMUM_EFFECTIVE_CPU_CORES=4 \
  CAPACITY_HOST_ADMISSION_OUTPUT="$host_admission_output" \
  bash "$HOST_CAPACITY_ADMISSION"; then
  echo 'PRODUCTION_CAPACITY_HOST_ADMISSION_FAILED' >&2
  exit 1
fi

run_docker image inspect "$BACKEND_IMAGE" >/dev/null
run_docker image inspect "$FRONTEND_IMAGE" >/dev/null

run_key="${VALIDATION_RUN_KEY:-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}-$$}"
if ! [[ "$run_key" =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo 'PRODUCTION_CAPACITY_FOUR_SPACE_RUN_KEY_INVALID' >&2
  exit 1
fi
capacity_project="zlv-cap-$run_key"
four_space_project="zlv-four-$run_key"
if [ "$capacity_project" = "$four_space_project" ] || [ "${#capacity_project}" -gt 63 ] || [ "${#four_space_project}" -gt 63 ]; then
  echo 'PRODUCTION_CAPACITY_FOUR_SPACE_PROJECT_INVALID' >&2
  exit 1
fi

runtime_dir="$(mktemp -d "${TMPDIR:-/tmp}/zhangling-production-validation.XXXXXX")"
chmod 0700 "$runtime_dir"
umask 077
owner_uid="$(id -u)"
owner_gid="$(id -g)"

cleanup_project() {
  local project="$1" ids=""
  ids="$(run_docker ps -aq --filter "label=com.docker.compose.project=$project" 2>/dev/null || true)"
  if [ -n "$ids" ]; then
    # Docker identifiers contain no whitespace other than line separators.
    # shellcheck disable=SC2086
    run_docker rm -f $ids >/dev/null 2>&1 || true
  fi
  ids="$(run_docker volume ls -q --filter "label=com.docker.compose.project=$project" 2>/dev/null || true)"
  if [ -n "$ids" ]; then
    # shellcheck disable=SC2086
    run_docker volume rm -f $ids >/dev/null 2>&1 || true
  fi
  ids="$(run_docker network ls -q --filter "label=com.docker.compose.project=$project" 2>/dev/null || true)"
  if [ -n "$ids" ]; then
    # shellcheck disable=SC2086
    run_docker network rm $ids >/dev/null 2>&1 || true
  fi
}

cleanup() {
  local exit_code=$?
  set +e
  cleanup_project "$capacity_project"
  cleanup_project "$four_space_project"
  run_sudo rm -rf "$runtime_dir"
  exit "$exit_code"
}
trap cleanup EXIT INT TERM

assert_project_clean() {
  local project="$1"
  test -z "$(run_docker ps -aq --filter "label=com.docker.compose.project=$project")"
  test -z "$(run_docker volume ls -q --filter "label=com.docker.compose.project=$project")"
  test -z "$(run_docker network ls -q --filter "label=com.docker.compose.project=$project")"
}

check_public_readiness() {
  run_curl --fail --silent --show-error --max-time 15 --retry 2 "$PUBLIC_HEALTH_URL" >/dev/null
}

publish_capacity_diagnostics() {
  local source="$1"
  local owned="$runtime_dir/production-capacity-diagnostics.json"
  local target="$EVIDENCE_DIR/production-capacity-diagnostics.json"
  run_sudo test -s "$source"
  run_sudo install -m 0600 -o "$owner_uid" -g "$owner_gid" "$source" "$owned"
  "$PYTHON" - "$owned" "$RELEASE_TAG" "${BACKEND_IMAGE##*@}" <<'PY'
import json
import sys

path, release_tag, backend_digest = sys.argv[1:4]
value = json.load(open(path, encoding='utf-8'))
expected = {
    'schemaVersion', 'sanitized', 'releaseTag', 'backendImageDigest', 'productionHost',
    'isolatedPostgres', 'productionDatabaseConnected', 'syntheticDataOnly',
    'validationPassed', 'failedStage', 'sampleCounts', 'peaks', 'stagePeaks',
    'temporaryResourcesCleaned', 'completedAt'
}
if set(value) != expected:
    raise SystemExit('PRODUCTION_CAPACITY_DIAGNOSTICS_SCHEMA_INVALID')
if not (value['schemaVersion'] == 1 and value['sanitized'] is True
        and value['releaseTag'] == release_tag and value['backendImageDigest'] == backend_digest
        and value['productionHost'] is True and value['isolatedPostgres'] is True
        and value['productionDatabaseConnected'] is False and value['syntheticDataOnly'] is True
        and value['temporaryResourcesCleaned'] is True):
    raise SystemExit('PRODUCTION_CAPACITY_DIAGNOSTICS_FACT_INVALID')
serialized = json.dumps(value, ensure_ascii=False)
for forbidden in ('password', 'authorization', 'bearer ', 'querytext', 'target', 'containername'):
    if forbidden in serialized.lower():
        raise SystemExit('PRODUCTION_CAPACITY_DIAGNOSTICS_SENSITIVE_FIELD')
PY
  install -m 0600 "$owned" "$target.pending"
  mv -f "$target.pending" "$target"
}

ports="$($PYTHON - <<'PY'
import socket

sockets = []
try:
    for _ in range(6):
        sock = socket.socket()
        sock.bind(('127.0.0.1', 0))
        sockets.append(sock)
    print(' '.join(str(sock.getsockname()[1]) for sock in sockets))
finally:
    for sock in sockets:
        sock.close()
PY
)"
read -r capacity_app_port capacity_frontend_port capacity_postgres_port \
  four_app_port four_frontend_port four_postgres_port <<<"$ports"

check_public_readiness

capacity_raw="$runtime_dir/production-capacity.raw.json"
capacity_diagnostics_raw="$runtime_dir/production-capacity-diagnostics.raw.json"
if ! run_sudo env \
  COMPOSE_PROJECT_NAME="$capacity_project" \
  APP_PORT="127.0.0.1:$capacity_app_port" \
  FRONTEND_PORT="127.0.0.1:$capacity_frontend_port" \
  POSTGRES_PORT="127.0.0.1:$capacity_postgres_port" \
  APP_URL="http://127.0.0.1:$capacity_app_port" \
  CAPACITY_BUILD=false \
  BACKEND_IMAGE="$BACKEND_IMAGE" \
  CAPACITY_RUNTIME_ROOT="$runtime_dir/capacity-runtime" \
  CAPACITY_WRITE_STAGES="100 500 1000" \
  CAPACITY_SEED_USER_COUNT=1000 \
  CAPACITY_SUMMARY_OUTPUT="$capacity_raw" \
  CAPACITY_DIAGNOSTICS_OUTPUT="$capacity_diagnostics_raw" \
  CAPACITY_RELEASE_TAG="$RELEASE_TAG" \
  CAPACITY_BACKEND_DIGEST="${BACKEND_IMAGE##*@}" \
  CAPACITY_PRODUCTION_HOST=true \
  bash -c 'cd "$1" && exec bash "$2"' _ "$SCRIPT_ROOT/.." "$CAPACITY_WRAPPER" \
    >"$runtime_dir/capacity.log" 2>&1; then
  cleanup_project "$capacity_project"
  if assert_project_clean "$capacity_project"; then
    publish_capacity_diagnostics "$capacity_diagnostics_raw" || true
  fi
  tail -n 200 "$runtime_dir/capacity.log" >&2 || true
  echo 'PRODUCTION_CAPACITY_VALIDATION_FAILED' >&2
  exit 1
fi
assert_project_clean "$capacity_project"
publish_capacity_diagnostics "$capacity_diagnostics_raw"
check_public_readiness

four_space_raw="$runtime_dir/production-four-space.raw.json"
if ! run_sudo env \
  COMPOSE_PROJECT_NAME="$four_space_project" \
  APP_PORT="127.0.0.1:$four_app_port" \
  FRONTEND_PORT="127.0.0.1:$four_frontend_port" \
  POSTGRES_PORT="127.0.0.1:$four_postgres_port" \
  APP_URL="http://127.0.0.1:$four_app_port" \
  FRONTEND_URL="http://127.0.0.1:$four_frontend_port" \
  FOUR_SPACE_BUILD=false \
  BACKEND_IMAGE="$BACKEND_IMAGE" \
  FRONTEND_IMAGE="$FRONTEND_IMAGE" \
  FOUR_SPACE_RUNTIME_ROOT="$runtime_dir/four-space-runtime" \
  FOUR_SPACE_SUMMARY_OUTPUT="$four_space_raw" \
  bash -c 'cd "$1" && exec bash "$2"' _ "$SCRIPT_ROOT/../../.." "$FOUR_SPACE_WRAPPER" \
    >"$runtime_dir/four-space.log" 2>&1; then
  tail -n 200 "$runtime_dir/four-space.log" >&2 || true
  echo 'PRODUCTION_FOUR_SPACE_VALIDATION_FAILED' >&2
  exit 1
fi
assert_project_clean "$four_space_project"
check_public_readiness

capacity_summary="$runtime_dir/production-capacity-latest.json"
four_space_summary="$runtime_dir/production-four-space-latest.json"
run_sudo install -m 0600 -o "$owner_uid" -g "$owner_gid" "$capacity_raw" "$capacity_summary"
run_sudo install -m 0600 -o "$owner_uid" -g "$owner_gid" "$four_space_raw" "$runtime_dir/four-space-source.json"

"$PYTHON" - "$capacity_summary" "$runtime_dir/four-space-source.json" "$four_space_summary" \
  "$RELEASE_TAG" "${BACKEND_IMAGE##*@}" "${FRONTEND_IMAGE##*@}" <<'PY'
import json
import os
import sys

capacity_path, four_source, four_target, release_tag, backend_digest, frontend_digest = sys.argv[1:7]
capacity = json.load(open(capacity_path, encoding='utf-8'))
capacity_keys = {
    'ok', 'releaseTag', 'backendImageDigest', 'productionHost', 'isolatedPostgres',
    'productionDatabaseConnected', 'syntheticDataOnly', 'externalProvidersEnabled',
    'attachmentStorage', 'results', 'integrity', 'temporaryResourcesCleaned', 'completedAt'
}
if set(capacity) != capacity_keys:
    raise SystemExit('PRODUCTION_CAPACITY_SUMMARY_SCHEMA_INVALID')
if not (capacity['ok'] is True and capacity['releaseTag'] == release_tag
        and capacity['backendImageDigest'] == backend_digest and capacity['productionHost'] is True
        and capacity['isolatedPostgres'] is True and capacity['productionDatabaseConnected'] is False
        and capacity['syntheticDataOnly'] is True and capacity['externalProvidersEnabled'] is False
        and capacity['temporaryResourcesCleaned'] is True):
    raise SystemExit('PRODUCTION_CAPACITY_SUMMARY_FACT_INVALID')
results = capacity.get('results')
if not isinstance(results, list) or not results or any(item.get('passed') is not True for item in results):
    raise SystemExit('PRODUCTION_CAPACITY_RESULTS_INVALID')
observed = {(item.get('concurrency'), item.get('scenario')) for item in results}
required = {(stage, scenario) for stage in (100, 500, 1000)
            for scenario in ('bootstrap', 'tickets', 'approvals', 'accounting-books', 'consultation', 'upload')}
if not required.issubset(observed):
    raise SystemExit('PRODUCTION_CAPACITY_STAGE_MISSING')
integrity = capacity.get('integrity')
if integrity != {'writesPassed': True, 'approvalRacePassed': True, 'scopeViolations': 0, 'duplicates': 0}:
    raise SystemExit('PRODUCTION_CAPACITY_INTEGRITY_INVALID')

four = json.load(open(four_source, encoding='utf-8'))
four_keys = {
    'ok', 'workspaces', 'checkCount', 'checks', 'storageDriver', 'syntheticDataOnly',
    'productionDatabaseConnected', 'externalProvidersEnabled', 'temporaryResourcesCleaned', 'completedAt'
}
if set(four) != four_keys:
    raise SystemExit('PRODUCTION_FOUR_SPACE_SUMMARY_SCHEMA_INVALID')
if not (four['ok'] is True and four['storageDriver'] == 'postgres'
        and four['workspaces'] == ['customer', 'finance_operator', 'organization_admin', 'platform_operations']
        and four['checkCount'] >= 21 and len(four['checks']) == four['checkCount']
        and four['syntheticDataOnly'] is True and four['productionDatabaseConnected'] is False
        and four['externalProvidersEnabled'] is False and four['temporaryResourcesCleaned'] is True):
    raise SystemExit('PRODUCTION_FOUR_SPACE_SUMMARY_FACT_INVALID')
safe = {
    'ok': True,
    'releaseTag': release_tag,
    'backendImageDigest': backend_digest,
    'frontendImageDigest': frontend_digest,
    'productionHost': True,
    **four
}
with open(four_target, 'w', encoding='utf-8') as handle:
    json.dump(safe, handle, ensure_ascii=False, indent=2)
    handle.write('\n')
os.chmod(four_target, 0o600)
PY

assert_project_clean "$capacity_project"
assert_project_clean "$four_space_project"
check_public_readiness

for source in "$capacity_summary" "$four_space_summary"; do
  target="$EVIDENCE_DIR/$(basename "$source")"
  pending="$target.pending"
  install -m 0600 "$source" "$pending"
  mv -f "$pending" "$target"
done

echo "PRODUCTION_CAPACITY_FOUR_SPACE_VALIDATION_OK $RELEASE_TAG"
