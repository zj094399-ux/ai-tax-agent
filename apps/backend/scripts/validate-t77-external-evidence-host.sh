#!/bin/bash
set -Eeuo pipefail

KIND="${1:-}"
PHASE=""
MAX_AGE_SECONDS="${T77_EXTERNAL_EVIDENCE_MAX_AGE_SECONDS:-900}"
NODE_BINARY="/usr/bin/node"
MACHINE_ID_PATH="/etc/machine-id"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMMAND_INTEGRITY_VALIDATOR="$SCRIPT_DIR/validate-t77-live-command-integrity.mjs"
COS_PROBE_COMMAND="/usr/local/sbin/zhangling-t77-cos-live-probe"
ALERT_DISPATCH_COMMAND="/usr/local/sbin/zhangling-t77-alert-live-dispatch"
ALERT_RECEIPT_VERIFY_COMMAND="/usr/local/sbin/zhangling-t77-alert-receipt-verify"
ALERT_RECEIPT_PUBLIC_KEY_PATH="${ALERT_RECEIPT_PUBLIC_KEY_PATH:-/etc/zhangling-ai/alerting/receipt-public-key.pem}"

fail() {
  printf '%s\n' "T77_EXTERNAL_EVIDENCE_HOST_INVALID:$1" >&2
  exit 1
}

shift || true
while [ "$#" -gt 0 ]; do
  case "$1" in
    --phase)
      PHASE="${2:-}"
      shift 2
      ;;
    *)
      fail ARGUMENT_INVALID
      ;;
  esac
done

case "$KIND" in
  object-storage|alert) ;;
  *) fail KIND_INVALID ;;
esac
case "$PHASE" in
  preflight|deploy-input|candidate|post-switch) ;;
  *) fail PHASE_INVALID ;;
esac

[ "$(id -u)" -eq 0 ] || fail ROOT_REQUIRED
[ -x "$NODE_BINARY" ] || fail NODE_REQUIRED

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

assert_secret_file() {
  local path="$1"
  local label="$2"
  local owner=""
  [ -f "$path" ] || fail "${label}_MISSING"
  [ ! -L "$path" ] || fail "${label}_SYMLINK_FORBIDDEN"
  [ "$(readlink -f "$path")" = "$path" ] || fail "${label}_PATH_INDIRECTION_FORBIDDEN"
  [ "$(stat -c '%h' "$path")" = "1" ] || fail "${label}_HARDLINK_FORBIDDEN"
  owner="$(stat -c '%u' "$path")"
  if [ "$owner" != "0" ] && [ "$owner" != "${SUDO_UID:-}" ]; then
    fail "${label}_OWNER_INVALID"
  fi
  case "$(stat -c '%a' "$path")" in
    400|440) ;;
    *) fail "${label}_MODE_INVALID" ;;
  esac
  file_size="$(stat -c '%s' "$path")"
  if ! [[ "$file_size" =~ ^[0-9]+$ ]] || [ "$file_size" -lt 1 ] || [ "$file_size" -gt 16384 ]; then
    fail "${label}_SIZE_INVALID"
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
}

require_binding
assert_trusted_file "$(readlink -f "$NODE_BINARY")" NODE true
assert_trusted_file "$COMMAND_INTEGRITY_VALIDATOR" COMMAND_INTEGRITY_VALIDATOR false
assert_trusted_file "$MACHINE_ID_PATH" MACHINE_ID false
if ! "$NODE_BINARY" "$COMMAND_INTEGRITY_VALIDATOR" >/dev/null; then
  fail LIVE_COMMAND_INTEGRITY_FAILED
fi
target_host_sha256="$(sha256sum "$MACHINE_ID_PATH" | awk '{print $1}')"
[[ "$target_host_sha256" =~ ^[0-9a-f]{64}$ ]] || fail TARGET_HOST_FINGERPRINT_INVALID
if [ "$target_host_sha256" != "$T77_EXPECTED_TARGET_HOST_SHA256" ]; then
  fail TARGET_HOST_FINGERPRINT_MISMATCH
fi

common_probe_args=(
  --release-nonce "$T77_RELEASE_NONCE"
  --commit-sha "$T77_COMMIT_SHA"
  --workflow-run-id "$T77_WORKFLOW_RUN_ID"
  --workflow-run-attempt "$T77_WORKFLOW_RUN_ATTEMPT"
  --environment "$T77_RELEASE_ENVIRONMENT"
  --phase "$PHASE"
  --target-host-sha256 "$target_host_sha256"
)
common_validator_args=(
  --expected-release-nonce "$T77_RELEASE_NONCE"
  --expected-commit-sha "$T77_COMMIT_SHA"
  --expected-workflow-run-id "$T77_WORKFLOW_RUN_ID"
  --expected-workflow-run-attempt "$T77_WORKFLOW_RUN_ATTEMPT"
  --expected-environment "$T77_RELEASE_ENVIRONMENT"
  --expected-phase "$PHASE"
  --expected-target-host-sha256 "$target_host_sha256"
  --max-age-seconds "$MAX_AGE_SECONDS"
)

umask 077
raw_evidence="$(mktemp)"
dispatch_evidence=""
cleanup() {
  rm -f "$raw_evidence"
  if [ -n "$dispatch_evidence" ]; then rm -f "$dispatch_evidence"; fi
}
trap cleanup EXIT

if [ "$KIND" = object-storage ]; then
  assert_trusted_file "$COS_PROBE_COMMAND" COS_PROBE_COMMAND true
  [ -n "${OBJECT_STORAGE_ENDPOINT:-}" ] || fail OBJECT_STORAGE_ENDPOINT_REQUIRED
  [ -n "${OBJECT_STORAGE_BUCKET:-}" ] || fail OBJECT_STORAGE_BUCKET_REQUIRED
  [ -n "${OBJECT_STORAGE_REGION:-}" ] || fail OBJECT_STORAGE_REGION_REQUIRED
  [ -n "${OBJECT_STORAGE_CREDENTIAL_FILE:-}" ] || fail OBJECT_STORAGE_CREDENTIAL_FILE_REQUIRED
  assert_secret_file "$OBJECT_STORAGE_CREDENTIAL_FILE" OBJECT_STORAGE_CREDENTIAL

  object_storage_cam_principal_sha256="$(
    OBJECT_STORAGE_CREDENTIAL_FILE="$OBJECT_STORAGE_CREDENTIAL_FILE" \
      "$NODE_BINARY" --input-type=module - <<'NODE'
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';

const handle = await fs.open(
  process.env.OBJECT_STORAGE_CREDENTIAL_FILE,
  fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
);
try {
  const value = JSON.parse(await handle.readFile('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !Object.keys(value).every((key) => ['secretId', 'secretKey', 'securityToken'].includes(key))
    || typeof value.secretId !== 'string' || !value.secretId.trim()
    || typeof value.secretKey !== 'string' || !value.secretKey.trim()) {
    throw new Error('OBJECT_STORAGE_CREDENTIAL_INVALID');
  }
  process.stdout.write(crypto.createHash('sha256').update(value.secretId.trim()).digest('hex'));
} finally {
  await handle.close();
}
NODE
  )" || fail OBJECT_STORAGE_CREDENTIAL_INVALID

  if ! "$COS_PROBE_COMMAND" \
    --credential-file "$OBJECT_STORAGE_CREDENTIAL_FILE" \
    --endpoint "$OBJECT_STORAGE_ENDPOINT" \
    --bucket "$OBJECT_STORAGE_BUCKET" \
    --region "$OBJECT_STORAGE_REGION" \
    "${common_probe_args[@]}" >"$raw_evidence" 2>/dev/null; then
    fail COS_LIVE_PROBE_FAILED
  fi
  if ! "$NODE_BINARY" "$SCRIPT_DIR/validate-t77-external-evidence.mjs" \
    --kind object-storage \
    --evidence "$raw_evidence" \
    --expected-bucket "$OBJECT_STORAGE_BUCKET" \
    --expected-region "$OBJECT_STORAGE_REGION" \
    --expected-cam-principal-sha256 "$object_storage_cam_principal_sha256" \
    "${common_validator_args[@]}" >/dev/null; then
    fail COS_LIVE_EVIDENCE_INVALID
  fi
else
  assert_trusted_file "$ALERT_DISPATCH_COMMAND" ALERT_DISPATCH_COMMAND true
  assert_trusted_file "$ALERT_RECEIPT_VERIFY_COMMAND" ALERT_RECEIPT_VERIFY_COMMAND true
  assert_trusted_file "$ALERT_RECEIPT_PUBLIC_KEY_PATH" ALERT_RECEIPT_PUBLIC_KEY false
  [ -n "${ALERT_WEBHOOK_FILE:-}" ] || fail ALERT_WEBHOOK_FILE_REQUIRED
  [ -n "${ALERT_WEBHOOK_APPROVED_HOSTNAMES:-}" ] || fail ALERT_APPROVED_HOSTS_REQUIRED
  assert_secret_file "$ALERT_WEBHOOK_FILE" ALERT_WEBHOOK
  dispatch_evidence="$(mktemp)"
  alert_channel_binding_sha256="$(
    ALERT_WEBHOOK_FILE="$ALERT_WEBHOOK_FILE" \
      "$NODE_BINARY" --input-type=module - <<'NODE'
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';

const handle = await fs.open(
  process.env.ALERT_WEBHOOK_FILE,
  fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
);
try {
  const value = (await handle.readFile('utf8')).trim();
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('ALERT_WEBHOOK_INVALID');
  }
  process.stdout.write(crypto.createHash('sha256').update(value).digest('hex'));
} finally {
  await handle.close();
}
NODE
  )" || fail ALERT_WEBHOOK_INVALID

  if ! "$ALERT_DISPATCH_COMMAND" \
    --webhook-file "$ALERT_WEBHOOK_FILE" \
    --approved-hostnames "$ALERT_WEBHOOK_APPROVED_HOSTNAMES" \
    "${common_probe_args[@]}" >"$dispatch_evidence" 2>/dev/null; then
    fail ALERT_LIVE_DISPATCH_FAILED
  fi
  if ! "$ALERT_RECEIPT_VERIFY_COMMAND" \
    --dispatch-evidence "$dispatch_evidence" \
    --receipt-public-key "$ALERT_RECEIPT_PUBLIC_KEY_PATH" \
    "${common_probe_args[@]}" >"$raw_evidence" 2>/dev/null; then
    fail ALERT_RECEIPT_VERIFICATION_FAILED
  fi
  if ! "$NODE_BINARY" "$SCRIPT_DIR/validate-t77-external-evidence.mjs" \
    --kind alert \
    --evidence "$raw_evidence" \
    --expected-channel-binding-sha256 "$alert_channel_binding_sha256" \
    --receipt-public-key "$ALERT_RECEIPT_PUBLIC_KEY_PATH" \
    "${common_validator_args[@]}" >/dev/null; then
    fail ALERT_LIVE_EVIDENCE_INVALID
  fi
fi

cat "$raw_evidence"
