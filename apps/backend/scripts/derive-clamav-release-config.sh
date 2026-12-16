#!/bin/bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
REQUESTED=""
SECRET_DIR=""
OUTPUT_ENV=""

fail() {
  printf '%s\n' "CLAMAV_RELEASE_GATE_FAILED:$1" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --requested)
      REQUESTED="${2:-}"
      shift 2
      ;;
    --secret-dir)
      SECRET_DIR="${2:-}"
      shift 2
      ;;
    --output-env)
      OUTPUT_ENV="${2:-}"
      shift 2
      ;;
    *) fail ARGUMENT_INVALID ;;
  esac
done

case "$REQUESTED" in
  true|false) ;;
  *) fail REQUEST_INVALID ;;
esac
[ -d "$SECRET_DIR" ] || fail SECRET_DIRECTORY_INVALID
[ -n "$OUTPUT_ENV" ] || fail OUTPUT_ENV_REQUIRED
[ ! -e "$OUTPUT_ENV" ] || fail OUTPUT_ENV_ALREADY_EXISTS
umask 077

write_disabled() {
  {
    printf 'REAL_ATTACHMENT_UPLOAD_ENABLED=false\n'
    printf 'ATTACHMENT_SECURITY_SCAN_ENABLED=false\n'
    printf 'ATTACHMENT_SECURITY_SCAN_PROVIDER=disabled\n'
    printf 'ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED=false\n'
    printf 'ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID=\n'
    printf 'ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_REF=\n'
    printf 'CLAMAV_SOCKET_PATH=\n'
    printf 'CLAMAV_SOCKET_DIRECTORY=\n'
    printf 'CLAMAV_SOCKET_GID=\n'
    printf 'CLAMAV_HOST=\n'
    printf 'CLAMAV_PORT=\n'
    printf 'CLAMAV_SOCKET_TIMEOUT_MS=8000\n'
    printf 'CLAMAV_MAX_STREAM_BYTES=1048576\n'
  } >"$OUTPUT_ENV"
}

if [ "$REQUESTED" = false ]; then
  write_disabled
  exit 0
fi

if [ "${ATTACHMENT_STORAGE_PROVIDER:-}" = postgres_object_store ]; then
  {
    printf 'REAL_ATTACHMENT_UPLOAD_ENABLED=true\n'
    printf 'ATTACHMENT_SECURITY_SCAN_ENABLED=true\n'
    printf 'ATTACHMENT_SECURITY_SCAN_PROVIDER=restricted_file\n'
    printf 'ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED=true\n'
    printf 'ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID=restricted-file-v1\n'
    printf 'ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_REF=\n'
    printf 'CLAMAV_SOCKET_PATH=\n'
    printf 'CLAMAV_SOCKET_DIRECTORY=\n'
    printf 'CLAMAV_SOCKET_GID=\n'
    printf 'CLAMAV_HOST=\n'
    printf 'CLAMAV_PORT=\n'
    printf 'CLAMAV_SOCKET_TIMEOUT_MS=8000\n'
    printf 'CLAMAV_MAX_STREAM_BYTES=1048576\n'
  } >"$OUTPUT_ENV"
  exit 0
fi

[[ "${T77_COMMIT_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || fail COMMIT_SHA_INVALID
[[ "${T77_WORKFLOW_RUN_ID:-}" =~ ^[1-9][0-9]{0,19}$ ]] || fail WORKFLOW_RUN_ID_INVALID
[[ "${T77_WORKFLOW_RUN_ATTEMPT:-}" =~ ^[1-9][0-9]{0,2}$ ]] \
  || fail WORKFLOW_RUN_ATTEMPT_INVALID
[[ "${T77_EXPECTED_TARGET_HOST_SHA256:-}" =~ ^[0-9a-f]{64}$ ]] \
  || fail EXPECTED_TARGET_HOST_INVALID
case "${T77_RELEASE_ENVIRONMENT:-}" in
  production|hongkong-gray|hk-gray) ;;
  *) fail RELEASE_ENVIRONMENT_INVALID ;;
esac
[ -n "${CLAMAV_CONFIG_PATH:-}" ] || fail CLAMAV_CONFIG_PATH_REQUIRED
[[ "${CLAMAV_SOCKET_PATH:-}" =~ ^/run/clamav/[A-Za-z0-9][A-Za-z0-9._-]{0,79}$ ]] \
  || fail CLAMAV_SOCKET_PATH_INVALID
[[ "${CLAMAV_SOCKET_OWNER:-}" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] \
  || fail CLAMAV_SOCKET_OWNER_INVALID
[[ "${CLAMAV_SOCKET_GROUP:-}" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] \
  || fail CLAMAV_SOCKET_GROUP_INVALID
[[ "${CLAMAV_SOCKET_GID:-}" =~ ^[0-9]+$ ]] || fail CLAMAV_SOCKET_GID_INVALID
[ "$CLAMAV_SOCKET_GID" -ge 2000 ] && [ "$CLAMAV_SOCKET_GID" -le 60000 ] \
  || fail CLAMAV_SOCKET_GID_INVALID
if [ -n "${T77_SECRET_CONTAINER_GID:-}" ] \
  && [ "$CLAMAV_SOCKET_GID" = "$T77_SECRET_CONTAINER_GID" ]; then
  fail CLAMAV_SOCKET_GID_NOT_DEDICATED
fi
[ -z "${CLAMAV_HOST:-}" ] && [ -z "${CLAMAV_PORT:-}" ] \
  || fail CLAMAV_TCP_TRANSPORT_FORBIDDEN

validation_root="/srv/tax-app/operations/clamav-validation/$T77_COMMIT_SHA"
evidence_directory="/srv/tax-app/operations/clamav-evidence"
sudo install -d -o root -g root -m 0700 \
  "$validation_root/scripts" \
  "$validation_root/server/providers" \
  "$evidence_directory"
sudo install -o root -g root -m 0555 \
  "$SCRIPT_DIR/validate-clamav-scan-host.sh" \
  "$SCRIPT_DIR/run-clamav-validation-probes.mjs" \
  "$SCRIPT_DIR/validate-clamav-scan-evidence.mjs" \
  "$SCRIPT_DIR/validate-clamav-daemon-config.mjs" \
  "$validation_root/scripts/"
sudo install -o root -g root -m 0444 \
  "$BACKEND_ROOT/server/providers/clamav-scanner-adapter.js" \
  "$BACKEND_ROOT/server/providers/clamav-scan-evidence.js" \
  "$validation_root/server/providers/"

evidence_id="$(
  sudo env \
    T77_COMMIT_SHA="$T77_COMMIT_SHA" \
    T77_WORKFLOW_RUN_ID="$T77_WORKFLOW_RUN_ID" \
    T77_WORKFLOW_RUN_ATTEMPT="$T77_WORKFLOW_RUN_ATTEMPT" \
    T77_RELEASE_ENVIRONMENT="$T77_RELEASE_ENVIRONMENT" \
    T77_EXPECTED_TARGET_HOST_SHA256="$T77_EXPECTED_TARGET_HOST_SHA256" \
    CLAMAV_VALIDATION_ALLOW_REAL_PROBES=true \
    CLAMAV_SOCKET_PATH="$CLAMAV_SOCKET_PATH" \
    CLAMAV_SOCKET_OWNER="$CLAMAV_SOCKET_OWNER" \
    CLAMAV_SOCKET_GROUP="$CLAMAV_SOCKET_GROUP" \
    CLAMAV_SOCKET_GID="$CLAMAV_SOCKET_GID" \
    CLAMAV_HOST= \
    CLAMAV_PORT= \
    CLAMAV_SOCKET_TIMEOUT_MS=8000 \
    CLAMAV_CONFIG_PATH="$CLAMAV_CONFIG_PATH" \
    CLAMAV_VALIDATION_EVIDENCE_DIRECTORY="$evidence_directory" \
    CLAMAV_SIGNATURE_MAX_AGE_SECONDS=259200 \
    bash "$validation_root/scripts/validate-clamav-scan-host.sh" \
      --print-evidence-id
)"
[[ "$evidence_id" =~ ^clamav-probe-[0-9a-fA-F-]{36}$ ]] || fail EVIDENCE_ID_INVALID
evidence_source="$evidence_directory/$evidence_id.json"
sudo test -f "$evidence_source" || fail EVIDENCE_FILE_MISSING
sudo install -o "$(id -u)" -g "$(id -g)" -m 0400 \
  "$evidence_source" \
  "$SECRET_DIR/attachment-security-scan-validation-evidence"

{
  printf 'REAL_ATTACHMENT_UPLOAD_ENABLED=true\n'
  printf 'ATTACHMENT_SECURITY_SCAN_ENABLED=true\n'
  printf 'ATTACHMENT_SECURITY_SCAN_PROVIDER=clamav\n'
  printf 'ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED=true\n'
  printf 'ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID=%s\n' "$evidence_id"
  printf '%s\n' \
    'ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_REF=file:attachment-security-scan-validation-evidence'
  printf 'CLAMAV_SOCKET_PATH=%s\n' "$CLAMAV_SOCKET_PATH"
  printf 'CLAMAV_SOCKET_DIRECTORY=%s\n' "$(dirname "$CLAMAV_SOCKET_PATH")"
  printf 'CLAMAV_SOCKET_GID=%s\n' "$CLAMAV_SOCKET_GID"
  printf 'CLAMAV_HOST=\n'
  printf 'CLAMAV_PORT=\n'
  printf 'CLAMAV_SOCKET_TIMEOUT_MS=8000\n'
  printf 'CLAMAV_MAX_STREAM_BYTES=1048576\n'
} >"$OUTPUT_ENV"
