#!/bin/bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROBE_SCRIPT="$SCRIPT_DIR/run-clamav-validation-probes.mjs"
VALIDATOR_SCRIPT="$SCRIPT_DIR/validate-clamav-scan-evidence.mjs"
CONFIG_VALIDATOR_SCRIPT="$SCRIPT_DIR/validate-clamav-daemon-config.mjs"
ADAPTER_SCRIPT="$SCRIPT_DIR/../server/providers/clamav-scanner-adapter.js"
EVIDENCE_MODULE="$SCRIPT_DIR/../server/providers/clamav-scan-evidence.js"
NODE_BINARY="/usr/bin/node"
MACHINE_ID_PATH="/etc/machine-id"
CLAMAV_CONFIG_PATH="${CLAMAV_CONFIG_PATH:-/etc/clamav/clamd.conf}"
MAX_AGE_SECONDS="${CLAMAV_VALIDATION_MAX_AGE_SECONDS:-900}"
EVIDENCE_DIRECTORY="${CLAMAV_VALIDATION_EVIDENCE_DIRECTORY:-/var/lib/zhangling-ai/validation-evidence/clamav}"

fail() {
  printf '%s\n' "CLAMAV_SCAN_HOST_VALIDATION_FAILED:$1" >&2
  exit 1
}

[ "${1:-}" = "--print-evidence-id" ] || fail ARGUMENT_INVALID
[ "$(id -u)" -eq 0 ] || fail ROOT_REQUIRED

assert_trusted_file() {
  local path="$1"
  local label="$2"
  [ -f "$path" ] || fail "${label}_MISSING"
  [ ! -L "$path" ] || fail "${label}_SYMLINK_FORBIDDEN"
  [ "$(readlink -f "$path")" = "$path" ] || fail "${label}_PATH_INDIRECTION_FORBIDDEN"
  [ "$(stat -c '%h' "$path")" = "1" ] || fail "${label}_HARDLINK_FORBIDDEN"
  [ "$(stat -c '%u' "$path")" = "0" ] || fail "${label}_OWNER_INVALID"
  if find "$path" -maxdepth 0 -perm /022 -print -quit | grep -q .; then
    fail "${label}_WRITABLE_BY_NON_ROOT"
  fi
}

assert_trusted_directory() {
  local path="$1"
  [ -d "$path" ] || fail EVIDENCE_DIRECTORY_MISSING
  [ ! -L "$path" ] || fail EVIDENCE_DIRECTORY_SYMLINK_FORBIDDEN
  [ "$(readlink -f "$path")" = "$path" ] || fail EVIDENCE_DIRECTORY_INDIRECTION_FORBIDDEN
  [ "$(stat -c '%u' "$path")" = "0" ] || fail EVIDENCE_DIRECTORY_OWNER_INVALID
  if find "$path" -maxdepth 0 -perm /022 -print -quit | grep -q .; then
    fail EVIDENCE_DIRECTORY_WRITABLE_BY_NON_ROOT
  fi
}

case "${T77_RELEASE_ENVIRONMENT:-}" in
  production|hongkong-gray|hk-gray) ;;
  *) fail ENVIRONMENT_INVALID ;;
esac
[[ "${T77_COMMIT_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || fail COMMIT_SHA_INVALID
[[ "${T77_WORKFLOW_RUN_ID:-}" =~ ^[1-9][0-9]{0,19}$ ]] || fail WORKFLOW_RUN_ID_INVALID
[[ "${T77_WORKFLOW_RUN_ATTEMPT:-}" =~ ^[1-9][0-9]{0,2}$ ]] || fail WORKFLOW_RUN_ATTEMPT_INVALID
[ "${CLAMAV_VALIDATION_ALLOW_REAL_PROBES:-}" = "true" ] || fail REAL_PROBES_NOT_APPROVED
[[ "${CLAMAV_SOCKET_PATH:-}" =~ ^/run/clamav/[A-Za-z0-9][A-Za-z0-9._-]{0,79}$ ]] \
  || fail CLAMAV_SOCKET_PATH_INVALID
[ -z "${CLAMAV_HOST:-}" ] && [ -z "${CLAMAV_PORT:-}" ] \
  || fail CLAMAV_TCP_TRANSPORT_FORBIDDEN
[[ "${CLAMAV_SOCKET_OWNER:-}" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] \
  || fail CLAMAV_SOCKET_OWNER_INVALID
[[ "${CLAMAV_SOCKET_GROUP:-}" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] \
  || fail CLAMAV_SOCKET_GROUP_INVALID
[[ "${CLAMAV_SOCKET_GID:-}" =~ ^[0-9]+$ ]] || fail CLAMAV_SOCKET_GID_INVALID
[ "$CLAMAV_SOCKET_GID" -ge 2000 ] && [ "$CLAMAV_SOCKET_GID" -le 60000 ] \
  || fail CLAMAV_SOCKET_GID_INVALID

owner_record="$(getent passwd "$CLAMAV_SOCKET_OWNER")" || fail CLAMAV_SOCKET_OWNER_MISSING
IFS=: read -r owner_name _ owner_uid owner_gid _ _ owner_shell <<<"$owner_record"
[ "$owner_name" = "$CLAMAV_SOCKET_OWNER" ] || fail CLAMAV_SOCKET_OWNER_INVALID
case "$owner_shell" in
  */nologin|*/false) ;;
  *) fail CLAMAV_SOCKET_OWNER_LOGIN_FORBIDDEN ;;
esac
group_record="$(getent group "$CLAMAV_SOCKET_GROUP")" || fail CLAMAV_SOCKET_GROUP_MISSING
IFS=: read -r group_name _ group_gid group_members <<<"$group_record"
[ "$group_name" = "$CLAMAV_SOCKET_GROUP" ] || fail CLAMAV_SOCKET_GROUP_INVALID
[ "$group_gid" = "$CLAMAV_SOCKET_GID" ] || fail CLAMAV_SOCKET_GID_MISMATCH
if [ -n "$group_members" ]; then
  IFS=, read -ra members <<<"$group_members"
  for member in "${members[@]}"; do
    member_record="$(getent passwd "$member")" || fail CLAMAV_SOCKET_GROUP_MEMBER_INVALID
    member_shell="${member_record##*:}"
    case "$member_shell" in
      */nologin|*/false) ;;
      *) fail CLAMAV_SOCKET_GROUP_LOGIN_MEMBER_FORBIDDEN ;;
    esac
  done
fi

socket_directory="$(dirname "$CLAMAV_SOCKET_PATH")"
[ -d "$socket_directory" ] && [ ! -L "$socket_directory" ] \
  || fail CLAMAV_SOCKET_DIRECTORY_INVALID
[ "$(readlink -f "$socket_directory")" = "$socket_directory" ] \
  || fail CLAMAV_SOCKET_DIRECTORY_INDIRECTION_FORBIDDEN
[ "$(stat -c '%u' "$socket_directory")" = "$owner_uid" ] \
  || fail CLAMAV_SOCKET_DIRECTORY_OWNER_INVALID
[ "$(stat -c '%g' "$socket_directory")" = "$group_gid" ] \
  || fail CLAMAV_SOCKET_DIRECTORY_GROUP_INVALID
[ "$(stat -c '%a' "$socket_directory")" = "750" ] \
  || fail CLAMAV_SOCKET_DIRECTORY_MODE_INVALID
[ -S "$CLAMAV_SOCKET_PATH" ] && [ ! -L "$CLAMAV_SOCKET_PATH" ] \
  || fail CLAMAV_SOCKET_MISSING
[ "$(stat -c '%u' "$CLAMAV_SOCKET_PATH")" = "$owner_uid" ] \
  || fail CLAMAV_SOCKET_OWNER_MISMATCH
[ "$(stat -c '%g' "$CLAMAV_SOCKET_PATH")" = "$group_gid" ] \
  || fail CLAMAV_SOCKET_GROUP_MISMATCH
[ "$(stat -c '%a' "$CLAMAV_SOCKET_PATH")" = "660" ] \
  || fail CLAMAV_SOCKET_MODE_INVALID

assert_trusted_file "$(readlink -f "$NODE_BINARY")" NODE
assert_trusted_file "$MACHINE_ID_PATH" MACHINE_ID
assert_trusted_file "$(readlink -f "${BASH_SOURCE[0]}")" HOST_VALIDATOR_SCRIPT
assert_trusted_file "$(readlink -f "$PROBE_SCRIPT")" PROBE_SCRIPT
assert_trusted_file "$(readlink -f "$VALIDATOR_SCRIPT")" VALIDATOR_SCRIPT
assert_trusted_file "$(readlink -f "$CONFIG_VALIDATOR_SCRIPT")" CONFIG_VALIDATOR_SCRIPT
assert_trusted_file "$(readlink -f "$ADAPTER_SCRIPT")" ADAPTER_SCRIPT
assert_trusted_file "$(readlink -f "$EVIDENCE_MODULE")" EVIDENCE_MODULE
assert_trusted_file "$(readlink -f "$CLAMAV_CONFIG_PATH")" CLAMAV_CONFIG
assert_trusted_directory "$EVIDENCE_DIRECTORY"

if ! "$NODE_BINARY" "$CONFIG_VALIDATOR_SCRIPT" \
  --config "$CLAMAV_CONFIG_PATH" \
  --expected-socket-path "$CLAMAV_SOCKET_PATH" \
  --expected-socket-group "$CLAMAV_SOCKET_GROUP" >/dev/null; then
  fail CLAMAV_CONFIG_INVALID
fi

target_host_sha256="$(sha256sum "$MACHINE_ID_PATH" | awk '{print $1}')"
[[ "$target_host_sha256" =~ ^[0-9a-f]{64}$ ]] || fail TARGET_HOST_FINGERPRINT_INVALID
[[ "${T77_EXPECTED_TARGET_HOST_SHA256:-}" =~ ^[0-9a-f]{64}$ ]] \
  || fail EXPECTED_TARGET_HOST_FINGERPRINT_REQUIRED
if [ "$target_host_sha256" != "$T77_EXPECTED_TARGET_HOST_SHA256" ]; then
  fail TARGET_HOST_FINGERPRINT_MISMATCH
fi
clamd_host_sha256="$(
  printf '%s' "unix:${CLAMAV_SOCKET_PATH}" | sha256sum | awk '{print $1}'
)"
[[ "$clamd_host_sha256" =~ ^[0-9a-f]{64}$ ]] || fail CLAMAV_HOST_FINGERPRINT_INVALID

umask 077
raw_evidence="$(mktemp)"
cleanup() {
  rm -f "$raw_evidence"
}
trap cleanup EXIT

export T77_TARGET_HOST_SHA256="$target_host_sha256"
if ! "$NODE_BINARY" "$PROBE_SCRIPT" >"$raw_evidence" 2>/dev/null; then
  fail LIVE_PROBES_FAILED
fi
[ ! -L "$raw_evidence" ] || fail EVIDENCE_SYMLINK_FORBIDDEN
[ "$(stat -c '%u' "$raw_evidence")" = "0" ] || fail EVIDENCE_OWNER_INVALID
evidence_size="$(stat -c '%s' "$raw_evidence")"
[[ "$evidence_size" =~ ^[0-9]+$ ]] || fail EVIDENCE_SIZE_INVALID
[ "$evidence_size" -ge 256 ] && [ "$evidence_size" -le 16384 ] || fail EVIDENCE_SIZE_INVALID

if ! validation_result="$(
  "$NODE_BINARY" "$VALIDATOR_SCRIPT" \
    --evidence "$raw_evidence" \
    --expected-release-sha "$T77_COMMIT_SHA" \
    --expected-workflow-run-id "$T77_WORKFLOW_RUN_ID" \
    --expected-workflow-run-attempt "$T77_WORKFLOW_RUN_ATTEMPT" \
    --expected-environment "$T77_RELEASE_ENVIRONMENT" \
    --expected-target-host-sha256 "$target_host_sha256" \
    --expected-clamd-host-sha256 "$clamd_host_sha256" \
    --max-age-seconds "$MAX_AGE_SECONDS" \
    --max-signature-age-seconds "${CLAMAV_SIGNATURE_MAX_AGE_SECONDS:-259200}"
)"; then
  fail EVIDENCE_INVALID
fi
evidence_id="$(
  printf '%s' "$validation_result" |
    "$NODE_BINARY" -e '
      let value = "";
      process.stdin.on("data", (chunk) => value += chunk);
      process.stdin.on("end", () => {
        const parsed = JSON.parse(value);
        if (!/^clamav-probe-[0-9a-f-]{36}$/i.test(parsed.evidenceId || "")) process.exit(1);
        process.stdout.write(parsed.evidenceId);
      });
    '
)" || fail EVIDENCE_ID_INVALID

evidence_target="$EVIDENCE_DIRECTORY/$evidence_id.json"
[ ! -e "$evidence_target" ] || fail EVIDENCE_ID_ALREADY_EXISTS
install -o root -g root -m 0400 "$raw_evidence" "$evidence_target"
assert_trusted_file "$evidence_target" PERSISTED_EVIDENCE
printf '%s\n' "$evidence_id"
