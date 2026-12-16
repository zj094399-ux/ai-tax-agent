#!/bin/bash
set -Eeuo pipefail

PHASE=""
PROBE_URL=""
MAX_AGE_SECONDS="${CLS_LOGLISTENER_EVIDENCE_MAX_AGE_SECONDS:-900}"
EXPECTED_RETENTION_DAYS="${LOG_RETENTION_DAYS:-90}"
LOGLISTENER_BINARY="/opt/loglistener/loglistener"
LOGLISTENER_SERVICE="loglistener"
NODE_BINARY="/usr/bin/node"
CURL_BINARY="/usr/bin/curl"
MACHINE_ID_PATH="/etc/machine-id"
QUERY_COMMAND="/usr/local/sbin/zhangling-t77-cls-live-query"
COLLECTION_CONFIG_PATH="${CLS_LOGLISTENER_COLLECTION_CONFIG_PATH:-}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMMAND_INTEGRITY_VALIDATOR="$SCRIPT_DIR/validate-t77-live-command-integrity.mjs"

fail() {
  printf '%s\n' "CLS_LOGLISTENER_HOST_INVALID:$1" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --phase)
      PHASE="${2:-}"
      shift 2
      ;;
    --probe-url)
      PROBE_URL="${2:-}"
      shift 2
      ;;
    *)
      fail ARGUMENT_INVALID
      ;;
  esac
done
case "$PHASE" in
  preflight|deploy-input|candidate|post-switch) ;;
  *) fail PHASE_INVALID ;;
esac

[ "$(id -u)" -eq 0 ] || fail ROOT_REQUIRED
command -v systemctl >/dev/null 2>&1 || fail SYSTEMCTL_REQUIRED

assert_trusted_file() {
  local path="$1"
  local label="$2"
  local require_executable="${3:-false}"
  [ -f "$path" ] || fail "${label}_MISSING"
  [ ! -L "$path" ] || fail "${label}_SYMLINK_FORBIDDEN"
  [ "$(readlink -f "$path")" = "$path" ] || fail "${label}_PATH_INDIRECTION_FORBIDDEN"
  [ "$(stat -c '%h' "$path")" = "1" ] || fail "${label}_HARDLINK_FORBIDDEN"
  [ "$(stat -c '%u' "$path")" = "0" ] || fail "${label}_OWNER_INVALID"
  if find "$path" -maxdepth 0 -perm /022 -print -quit | grep -q .; then
    fail "${label}_WRITABLE_BY_NON_ROOT"
  fi
  if [ "$require_executable" = true ] && [ ! -x "$path" ]; then
    fail "${label}_NOT_EXECUTABLE"
  fi
}

require_binding() {
  [[ "${T77_RELEASE_NONCE:-}" =~ ^release-probe-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$ ]] \
    || fail RELEASE_NONCE_INVALID
  [[ "${T77_COMMIT_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || fail COMMIT_SHA_INVALID
  [[ "${T77_WORKFLOW_RUN_ID:-}" =~ ^[1-9][0-9]{0,19}$ ]] || fail WORKFLOW_RUN_ID_INVALID
  [[ "${T77_WORKFLOW_RUN_ATTEMPT:-}" =~ ^[1-9][0-9]{0,2}$ ]] \
    || fail WORKFLOW_RUN_ATTEMPT_INVALID
  case "${T77_RELEASE_ENVIRONMENT:-}" in
    production|hongkong-gray|hk-gray) ;;
    *) fail ENVIRONMENT_INVALID ;;
  esac
  [[ "${T77_EXPECTED_TARGET_HOST_SHA256:-}" =~ ^[0-9a-f]{64}$ ]] \
    || fail TARGET_HOST_FINGERPRINT_EXPECTED_INVALID
  [[ "${CLS_REGION:-}" =~ ^ap-[a-z0-9]+([a-z0-9-]*[a-z0-9])?$ ]] \
    || fail CLS_REGION_INVALID
  for value_name in CLS_LOGSET_ID CLS_TOPIC_ID CLS_MACHINE_GROUP_ID CLS_COLLECTION_CONFIG_ID; do
    value="${!value_name:-}"
    [[ "$value" =~ ^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$ ]] \
      || fail "${value_name}_INVALID"
  done
}

require_binding
assert_trusted_file "$(readlink -f "$NODE_BINARY")" NODE true
assert_trusted_file "$(readlink -f "$CURL_BINARY")" CURL true
assert_trusted_file "$COMMAND_INTEGRITY_VALIDATOR" COMMAND_INTEGRITY_VALIDATOR false
assert_trusted_file "$MACHINE_ID_PATH" MACHINE_ID false
assert_trusted_file "$LOGLISTENER_BINARY" LOGLISTENER_BINARY true
assert_trusted_file "$QUERY_COMMAND" CLS_QUERY_COMMAND true
[ -n "$COLLECTION_CONFIG_PATH" ] || fail COLLECTION_CONFIG_PATH_REQUIRED
assert_trusted_file "$COLLECTION_CONFIG_PATH" COLLECTION_CONFIG false
if ! "$NODE_BINARY" "$COMMAND_INTEGRITY_VALIDATOR" >/dev/null; then
  fail LIVE_COMMAND_INTEGRITY_FAILED
fi

systemctl is-active --quiet "$LOGLISTENER_SERVICE" || fail SERVICE_NOT_ACTIVE
main_pid="$(systemctl show "$LOGLISTENER_SERVICE" --property=MainPID --value)"
[[ "$main_pid" =~ ^[1-9][0-9]*$ ]] || fail SERVICE_MAIN_PID_INVALID
process_exe="$(readlink -f "/proc/$main_pid/exe")" || fail SERVICE_MAIN_EXE_UNAVAILABLE
binary_real_path="$(readlink -f "$LOGLISTENER_BINARY")"
[ "$process_exe" = "$binary_real_path" ] || fail SERVICE_MAIN_EXE_MISMATCH
exec_start="$(systemctl show "$LOGLISTENER_SERVICE" --property=ExecStart --value)"
case "$exec_start" in
  *"$binary_real_path"*) ;;
  *) fail SERVICE_EXEC_START_MISMATCH ;;
esac

case "$PROBE_URL" in
  http://127.0.0.1:3101/health/ready|http://127.0.0.1:3102/health/ready) ;;
  "${T77_APPROVED_PUBLIC_HEALTH_URL:-https://app.tax.example/health/ready}") ;;
  *) fail PROBE_URL_NOT_APPROVED ;;
esac

target_host_sha256="$(sha256sum "$MACHINE_ID_PATH" | awk '{print $1}')"
binary_sha256="$(sha256sum "$binary_real_path" | awk '{print $1}')"
collection_config_sha256="$(sha256sum "$COLLECTION_CONFIG_PATH" | awk '{print $1}')"
for digest in "$target_host_sha256" "$binary_sha256" "$collection_config_sha256"; do
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]] || fail LOCAL_FINGERPRINT_INVALID
done
if [ "$target_host_sha256" != "$T77_EXPECTED_TARGET_HOST_SHA256" ]; then
  fail TARGET_HOST_FINGERPRINT_MISMATCH
fi

query_probe_id="cls-query-$(cat /proc/sys/kernel/random/uuid)"
[[ "$query_probe_id" =~ ^cls-query-[0-9a-fA-F-]{36}$ ]] || fail QUERY_PROBE_ID_INVALID
probe_emitted_at="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
if ! "$CURL_BINARY" --fail --silent --show-error --max-time 15 \
  -H 'x-operations-trace-probe: 1' \
  -H "x-trace-id: $query_probe_id" \
  "$PROBE_URL" >/dev/null; then
  fail APPLICATION_TRACE_PROBE_FAILED
fi

common_args=(
  --release-nonce "$T77_RELEASE_NONCE"
  --commit-sha "$T77_COMMIT_SHA"
  --workflow-run-id "$T77_WORKFLOW_RUN_ID"
  --workflow-run-attempt "$T77_WORKFLOW_RUN_ATTEMPT"
  --environment "$T77_RELEASE_ENVIRONMENT"
  --phase "$PHASE"
  --target-host-sha256 "$target_host_sha256"
  --loglistener-binary-sha256 "$binary_sha256"
  --collection-config-sha256 "$collection_config_sha256"
  --region "$CLS_REGION"
  --logset-id "$CLS_LOGSET_ID"
  --topic-id "$CLS_TOPIC_ID"
  --machine-group-id "$CLS_MACHINE_GROUP_ID"
  --collection-config-id "$CLS_COLLECTION_CONFIG_ID"
  --query-probe-id "$query_probe_id"
  --probe-emitted-at "$probe_emitted_at"
)

umask 077
raw_evidence="$(mktemp)"
trap 'rm -f "$raw_evidence"' EXIT
if ! "$QUERY_COMMAND" "${common_args[@]}" >"$raw_evidence" 2>/dev/null; then
  fail CLS_LIVE_QUERY_FAILED
fi

version_output="$("$LOGLISTENER_BINARY" -v 2>&1)" || fail VERSION_CHECK_FAILED
validator_args=(
  --evidence "$raw_evidence"
  --max-age-seconds "$MAX_AGE_SECONDS"
  --expected-retention-days "$EXPECTED_RETENTION_DAYS"
  --expected-release-nonce "$T77_RELEASE_NONCE"
  --expected-commit-sha "$T77_COMMIT_SHA"
  --expected-workflow-run-id "$T77_WORKFLOW_RUN_ID"
  --expected-workflow-run-attempt "$T77_WORKFLOW_RUN_ATTEMPT"
  --expected-environment "$T77_RELEASE_ENVIRONMENT"
  --expected-phase "$PHASE"
  --expected-target-host-sha256 "$target_host_sha256"
  --expected-loglistener-binary-sha256 "$binary_sha256"
  --expected-collection-config-sha256 "$collection_config_sha256"
  --expected-region "$CLS_REGION"
  --expected-logset-id "$CLS_LOGSET_ID"
  --expected-topic-id "$CLS_TOPIC_ID"
  --expected-machine-group-id "$CLS_MACHINE_GROUP_ID"
  --expected-collection-config-id "$CLS_COLLECTION_CONFIG_ID"
  --expected-query-probe-id "$query_probe_id"
)
if ! CLS_LOGLISTENER_VERSION_OUTPUT="$version_output" \
  "$NODE_BINARY" "$SCRIPT_DIR/validate-cls-loglistener-evidence.mjs" \
  "${validator_args[@]}" >/dev/null; then
  fail CLS_LIVE_EVIDENCE_INVALID
fi

cat "$raw_evidence"
