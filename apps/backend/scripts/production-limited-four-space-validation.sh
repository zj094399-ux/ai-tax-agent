#!/bin/bash
set -Eeuo pipefail

SCRIPT_ROOT="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_ROOT/../../.." && pwd)"
DOCKER="${DOCKER:-docker}"
CURL="${CURL:-curl}"
PYTHON="${PYTHON:-python3}"
SUDO="${SUDO-sudo}"
RELEASE_TAG="${RELEASE_TAG:?RELEASE_TAG is required}"
COMMIT_SHA="${COMMIT_SHA:?COMMIT_SHA is required}"
BACKEND_IMAGE="${BACKEND_IMAGE:?BACKEND_IMAGE is required}"
FRONTEND_IMAGE="${FRONTEND_IMAGE:?FRONTEND_IMAGE is required}"
DEPLOYED_MANIFEST="${DEPLOYED_MANIFEST:-/srv/tax-app/release-manifest.env}"
PUBLIC_HEALTH_URL="${PUBLIC_HEALTH_URL:-https://app.tax.example/health/ready}"
EVIDENCE_DIR="${EVIDENCE_DIR:?EVIDENCE_DIR is required}"
FOUR_SPACE_WRAPPER="${FOUR_SPACE_WRAPPER:-$SCRIPT_ROOT/docker-four-space-validation.sh}"
HOST_ADMISSION="${HOST_ADMISSION:-$SCRIPT_ROOT/production-limited-host-admission.sh}"

if ! [[ "$RELEASE_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || \
  ! [[ "$COMMIT_SHA" =~ ^[a-f0-9]{40}$ ]] || \
  ! [[ "$BACKEND_IMAGE" =~ ^[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$ ]] || \
  ! [[ "$FRONTEND_IMAGE" =~ ^[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$ ]] || \
  ! [[ "$PUBLIC_HEALTH_URL" =~ ^https:// ]]; then
  echo 'PRODUCTION_LIMITED_FOUR_SPACE_INPUT_INVALID' >&2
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
  # CURL may intentionally be a wrapper in smoke tests.
  # shellcheck disable=SC2086
  $CURL "$@"
}

emit_sanitized_failure_diagnostics() {
  local log_file="$1"
  "$PYTHON" - "$log_file" <<'PY' >&2
import os
import re
import sys

path = sys.argv[1]
print('PRODUCTION_LIMITED_FOUR_SPACE_DIAGNOSTICS_BEGIN')
if not os.path.isfile(path):
    print('NO_DIAGNOSTIC_LOG')
else:
    with open(path, 'rb') as handle:
        handle.seek(0, os.SEEK_END)
        size = handle.tell()
        handle.seek(max(0, size - 65536))
        text = handle.read().decode('utf-8', errors='replace')
    ansi = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]')
    sensitive = re.compile(r'(?i)(authorization|bearer|cookie|credential|password|secret|token)')
    opaque = re.compile(r'\b[A-Za-z0-9_-]{80,}\b')
    safe_lines = []
    for raw_line in ansi.sub('', text).splitlines():
        if sensitive.search(raw_line):
            continue
        line = opaque.sub('[REDACTED_OPAQUE]', raw_line).strip()
        if line:
            safe_lines.append(line[:400])
    if safe_lines:
        print('\n'.join(safe_lines[-120:]))
    else:
        print('NO_SAFE_DIAGNOSTICS')
print('PRODUCTION_LIMITED_FOUR_SPACE_DIAGNOSTICS_END')
PY
}

run_sudo test -s "$DEPLOYED_MANIFEST"
test -r "$FOUR_SPACE_WRAPPER"
test -r "$HOST_ADMISSION"
deployed_tag="$(run_sudo sed -n 's/^RELEASE_TAG=//p' "$DEPLOYED_MANIFEST")"
deployed_sha="$(run_sudo sed -n 's/^GIT_SHA=//p' "$DEPLOYED_MANIFEST")"
deployed_backend="$(run_sudo sed -n 's/^BACKEND_IMAGE=//p' "$DEPLOYED_MANIFEST")"
deployed_frontend="$(run_sudo sed -n 's/^FRONTEND_IMAGE=//p' "$DEPLOYED_MANIFEST")"
if [ "$deployed_tag" != "$RELEASE_TAG" ] || [ "$deployed_sha" != "$COMMIT_SHA" ] || \
  [ "$deployed_backend" != "$BACKEND_IMAGE" ] || [ "$deployed_frontend" != "$FRONTEND_IMAGE" ]; then
  echo 'PRODUCTION_LIMITED_FOUR_SPACE_DEPLOYED_RELEASE_MISMATCH' >&2
  exit 1
fi

mkdir -p "$EVIDENCE_DIR"
chmod 0700 "$EVIDENCE_DIR"
run_curl --fail --silent --show-error --max-time 15 --retry 2 "$PUBLIC_HEALTH_URL" >/dev/null
run_docker image inspect "$BACKEND_IMAGE" >/dev/null
run_docker image inspect "$FRONTEND_IMAGE" >/dev/null

run_key="${VALIDATION_RUN_KEY:-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}-$$}"
if ! [[ "$run_key" =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo 'PRODUCTION_LIMITED_FOUR_SPACE_RUN_KEY_INVALID' >&2
  exit 1
fi
project="zlv-limited-four-$run_key"
if [ "${#project}" -gt 63 ]; then
  echo 'PRODUCTION_LIMITED_FOUR_SPACE_PROJECT_INVALID' >&2
  exit 1
fi

runtime_dir="$(mktemp -d "${TMPDIR:-/tmp}/zhangling-limited-four-space.XXXXXX")"
chmod 0700 "$runtime_dir"
umask 077
owner_uid="$(id -u)"
owner_gid="$(id -g)"
host_node_binary="${HOST_NODE_BINARY:-$(command -v node)}"
if [[ "$host_node_binary" != /* ]] || [ ! -x "$host_node_binary" ]; then
  echo 'PRODUCTION_LIMITED_FOUR_SPACE_HOST_NODE_INVALID' >&2
  exit 1
fi
host_node_major="$("$host_node_binary" -p 'Number(process.versions.node.split(".")[0])')"
if ! [[ "$host_node_major" =~ ^[0-9]+$ ]] || [ "$host_node_major" -lt 22 ]; then
  echo 'PRODUCTION_LIMITED_FOUR_SPACE_HOST_NODE_RUNTIME_UNSUPPORTED' >&2
  exit 1
fi

cleanup_project() {
  local ids=""
  ids="$(run_docker ps -aq --filter "label=com.docker.compose.project=$project" 2>/dev/null || true)"
  if [ -n "$ids" ]; then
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
  cleanup_project
  run_sudo rm -rf "$runtime_dir"
  exit "$exit_code"
}
trap cleanup EXIT INT TERM

LIMITED_HOST_ADMISSION_OUTPUT="$runtime_dir/production-limited-four-space-host-admission.json" \
  bash "$HOST_ADMISSION" >/dev/null

read -r app_port frontend_port postgres_port < <("$PYTHON" - <<'PY'
import socket
sockets=[]
ports=[]
for _ in range(3):
    sock=socket.socket()
    sock.bind(('127.0.0.1', 0))
    sockets.append(sock)
    ports.append(sock.getsockname()[1])
print(*ports)
for sock in sockets:
    sock.close()
PY
)

raw="$runtime_dir/production-four-space.raw.json"
if ! run_sudo env \
  COMPOSE_PROJECT_NAME="$project" \
  APP_PORT="127.0.0.1:$app_port" \
  FRONTEND_PORT="127.0.0.1:$frontend_port" \
  POSTGRES_PORT="127.0.0.1:$postgres_port" \
  APP_URL="http://127.0.0.1:$app_port" \
  FRONTEND_URL="http://127.0.0.1:$frontend_port" \
  FOUR_SPACE_BUILD=false \
  BACKEND_IMAGE="$BACKEND_IMAGE" \
  FRONTEND_IMAGE="$FRONTEND_IMAGE" \
  FOUR_SPACE_RUNTIME_ROOT="$runtime_dir/four-space-runtime" \
  FOUR_SPACE_SUMMARY_OUTPUT="$raw" \
  HOST_NODE_BINARY="$host_node_binary" \
  bash -c 'cd "$1" && exec bash "$2"' _ "$REPO_ROOT" "$FOUR_SPACE_WRAPPER" \
    >"$runtime_dir/four-space.log" 2>&1; then
  emit_sanitized_failure_diagnostics "$runtime_dir/four-space.log"
  echo 'PRODUCTION_LIMITED_FOUR_SPACE_VALIDATION_FAILED' >&2
  exit 1
fi

test -z "$(run_docker ps -aq --filter "label=com.docker.compose.project=$project")"
test -z "$(run_docker volume ls -q --filter "label=com.docker.compose.project=$project")"
test -z "$(run_docker network ls -q --filter "label=com.docker.compose.project=$project")"
run_curl --fail --silent --show-error --max-time 15 --retry 2 "$PUBLIC_HEALTH_URL" >/dev/null

source_summary="$runtime_dir/production-four-space.source.json"
run_sudo install -m 0600 -o "$owner_uid" -g "$owner_gid" "$raw" "$source_summary"
target="$EVIDENCE_DIR/production-limited-four-space-latest.json"
"$PYTHON" - "$source_summary" "$target.pending" "$RELEASE_TAG" "$COMMIT_SHA" \
  "${BACKEND_IMAGE##*@}" "${FRONTEND_IMAGE##*@}" <<'PY'
import json
import os
import sys

source, target, release_tag, commit_sha, backend_digest, frontend_digest = sys.argv[1:7]
value = json.load(open(source, encoding='utf-8'))
expected = {'ok','workspaces','checkCount','checks','storageDriver','syntheticDataOnly','productionDatabaseConnected','externalProvidersEnabled','temporaryResourcesCleaned','completedAt'}
if set(value) != expected:
    raise SystemExit('PRODUCTION_LIMITED_FOUR_SPACE_SCHEMA_INVALID')
workspaces = ['customer','finance_operator','organization_admin','platform_operations']
checks = value.get('checks')
if not (value['ok'] is True and value['workspaces'] == workspaces
        and isinstance(checks, list) and value['checkCount'] == len(checks) and len(checks) >= 21
        and all(isinstance(item, str) and 1 <= len(item) <= 200 for item in checks)
        and value['storageDriver'] == 'postgres' and value['syntheticDataOnly'] is True
        and value['productionDatabaseConnected'] is False and value['externalProvidersEnabled'] is False
        and value['temporaryResourcesCleaned'] is True):
    raise SystemExit('PRODUCTION_LIMITED_FOUR_SPACE_FACT_INVALID')
safe = {
    'schemaVersion': 1,
    'sanitized': True,
    'ok': True,
    'releaseTag': release_tag,
    'commitSha': commit_sha,
    'backendImageDigest': backend_digest,
    'frontendImageDigest': frontend_digest,
    'profile': 'limited_2vcpu',
    'productionHost': True,
    'workspaces': workspaces,
    'checkCount': len(checks),
    'checks': checks,
    'storageDriver': 'postgres',
    'syntheticDataOnly': True,
    'productionDatabaseConnected': False,
    'externalProvidersEnabled': False,
    'temporaryResourcesCleaned': True,
    'completedAt': value['completedAt']
}
serialized = json.dumps(safe, ensure_ascii=False)
for forbidden in ('password', 'authorization', 'bearer ', 'credential', 'secret', 'token'):
    if forbidden in serialized.lower():
        raise SystemExit('PRODUCTION_LIMITED_FOUR_SPACE_SENSITIVE_FIELD')
with open(target, 'w', encoding='utf-8') as handle:
    json.dump(safe, handle, ensure_ascii=False, separators=(',', ':'))
    handle.write('\n')
os.chmod(target, 0o600)
PY
mv -f "$target.pending" "$target"
echo "PRODUCTION_LIMITED_FOUR_SPACE_VALIDATION_OK $RELEASE_TAG"
