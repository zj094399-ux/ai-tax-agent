#!/bin/bash
set -Eeuo pipefail

fail() {
  printf '%s\n' "T77_PRODUCTION_CONFIG_INVALID:$1" >&2
  exit 1
}

require_value() {
  name="$1"
  eval "value=\${$name:-}"
  [ -n "$value" ] || fail "${name}_REQUIRED"
}

require_exact() {
  name="$1"
  expected="$2"
  eval "value=\${$name:-}"
  [ "$value" = "$expected" ] || fail "${name}_INVALID"
}

require_identifier() {
  name="$1"
  eval "value=\${$name:-}"
  case "$value" in
    ''|*[!A-Za-z0-9._:/-]*) fail "${name}_INVALID" ;;
  esac
  [ "${#value}" -ge 6 ] && [ "${#value}" -le 160 ] || fail "${name}_INVALID"
}

require_sha256() {
  name="$1"
  eval "value=\${$name:-}"
  case "$value" in
    ''|*[!0-9a-f]*) fail "${name}_INVALID" ;;
  esac
  [ "${#value}" -eq 64 ] || fail "${name}_INVALID"
}

require_commit_sha() {
  name="$1"
  eval "value=\${$name:-}"
  case "$value" in
    ''|*[!0-9a-f]*) fail "${name}_INVALID" ;;
  esac
  [ "${#value}" -eq 40 ] || fail "${name}_INVALID"
}

require_release_nonce() {
  case "${T77_RELEASE_NONCE:-}" in
    release-probe-????????-????-????-????-????????????) ;;
    *) fail T77_RELEASE_NONCE_INVALID ;;
  esac
}

case "${T77_ENHANCED_MODE:-false}" in
  true|false) ;;
  *) fail T77_ENHANCED_MODE_INVALID ;;
esac

if [ "${T77_ENHANCED_MODE:-false}" = true ]; then
require_exact ATTACHMENT_STORAGE_PROVIDER tencent_cos
require_value OBJECT_STORAGE_ENDPOINT
require_value OBJECT_STORAGE_BUCKET
require_value OBJECT_STORAGE_REGION
require_exact OBJECT_STORAGE_CREDENTIAL_REF file:object-storage-credentials
require_exact OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED true
require_identifier OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID
require_value OBJECT_STORAGE_CREDENTIALS
require_exact ATTACHMENT_DOWNLOAD_SIGNING_KEY_REF file:attachment-download-signing-key
require_value ATTACHMENT_DOWNLOAD_SIGNING_KEY
attachment_signing_key_bytes="$(
  printf '%s' "$ATTACHMENT_DOWNLOAD_SIGNING_KEY" |
    wc -c |
    tr -d '[:space:]'
)"
[ "$attachment_signing_key_bytes" -ge 32 ] || fail ATTACHMENT_DOWNLOAD_SIGNING_KEY_TOO_SHORT

case "$OBJECT_STORAGE_ENDPOINT" in
  *[!A-Za-z0-9.:/-]*) fail OBJECT_STORAGE_ENDPOINT_INVALID ;;
  https://*@*) fail OBJECT_STORAGE_ENDPOINT_INVALID ;;
  https://cos."$OBJECT_STORAGE_REGION".myqcloud.com|https://*".cos.$OBJECT_STORAGE_REGION.myqcloud.com")
    ;;
  *) fail OBJECT_STORAGE_ENDPOINT_INVALID ;;
esac
case "$OBJECT_STORAGE_BUCKET" in
  *[!a-z0-9-]*|''|*-|-[a-z0-9-]*) fail OBJECT_STORAGE_BUCKET_INVALID ;;
esac
case "$OBJECT_STORAGE_REGION" in
  *[!a-z0-9-]*|''|*-|-[a-z0-9-]*) fail OBJECT_STORAGE_REGION_INVALID ;;
esac

require_exact ALERT_PROVIDER https_webhook
require_exact ALERT_WEBHOOK_URL_REF file:alert-webhook-url
require_value ALERT_WEBHOOK_APPROVED_HOSTNAMES
require_exact ALERT_PROVIDER_PRODUCTION_VALIDATED true
require_identifier ALERT_PROVIDER_VALIDATION_EVIDENCE_ID
require_value ALERT_WEBHOOK_URL
case "$ALERT_WEBHOOK_URL" in
  https://*@*) fail ALERT_WEBHOOK_URL_INVALID ;;
  https://*) ;;
  *) fail ALERT_WEBHOOK_URL_INVALID ;;
esac
approved_alert_hosts="$(
  printf '%s' "$ALERT_WEBHOOK_APPROVED_HOSTNAMES" |
    tr '[:upper:]' '[:lower:]' |
    tr -d '[:space:]'
)"
case "$approved_alert_hosts" in
  ''|,*|*,|*,,*) fail ALERT_WEBHOOK_APPROVED_HOSTNAMES_INVALID ;;
esac
previous_ifs="$IFS"
IFS=,
for approved_alert_host in $approved_alert_hosts; do
  case "$approved_alert_host" in
    localhost|localhost.*|*'*'*|*/*|*:*|*[!a-z0-9.-]*|.*|*.|*..*)
      fail ALERT_WEBHOOK_APPROVED_HOSTNAMES_INVALID
      ;;
    *.*) ;;
    *) fail ALERT_WEBHOOK_APPROVED_HOSTNAMES_INVALID ;;
  esac
  IFS=.
  for approved_alert_label in $approved_alert_host; do
    case "$approved_alert_label" in
      ''|-*|*-|*[!a-z0-9-]*) fail ALERT_WEBHOOK_APPROVED_HOSTNAMES_INVALID ;;
    esac
  done
  IFS=,
  case "$approved_alert_host" in
    *[!0-9.]*) ;;
    *) fail ALERT_WEBHOOK_APPROVED_HOSTNAMES_INVALID ;;
  esac
done
IFS="$previous_ifs"
alert_authority="${ALERT_WEBHOOK_URL#https://}"
alert_authority="${alert_authority%%/*}"
alert_authority="${alert_authority%%\?*}"
alert_authority="${alert_authority%%\#*}"
case "$alert_authority" in
  *:*)
    alert_hostname="${alert_authority%%:*}"
    alert_port="${alert_authority#*:}"
    case "$alert_port" in
      ''|*[!0-9]*) fail ALERT_WEBHOOK_URL_INVALID ;;
    esac
    ;;
  *)
    alert_hostname="$alert_authority"
    ;;
esac
alert_hostname="$(
  printf '%s' "$alert_hostname" |
    tr '[:upper:]' '[:lower:]'
)"
case ",$approved_alert_hosts," in
  *",$alert_hostname,"*) ;;
  *) fail ALERT_WEBHOOK_HOST_NOT_APPROVED ;;
esac

require_exact CENTRAL_LOGGING_PROVIDER tencent_cls_loglistener
require_exact CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED true
require_identifier CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID
require_value CLS_LOGLISTENER_COLLECTION_CONFIG_PATH
require_value CLS_REGION
require_identifier CLS_LOGSET_ID
require_identifier CLS_TOPIC_ID
require_identifier CLS_MACHINE_GROUP_ID
require_identifier CLS_COLLECTION_CONFIG_ID
require_exact DOCKER_LOGGING_DRIVER json-file
require_exact LOCAL_LOG_MAX_SIZE 20m
require_exact LOCAL_LOG_MAX_FILE 5
[ -z "${CENTRAL_LOGGING_ENDPOINT:-}" ] || fail CENTRAL_LOGGING_ENDPOINT_FORBIDDEN
[ -z "${CENTRAL_LOGGING_CREDENTIAL_REF:-}" ] || fail CENTRAL_LOGGING_CREDENTIAL_REF_FORBIDDEN
[ -z "${CENTRAL_LOGGING_CREDENTIALS:-}" ] || fail CENTRAL_LOGGING_CREDENTIALS_FORBIDDEN

require_release_nonce
require_exact T77_RUNTIME_ATTESTATION_REF file:t77-runtime-attestation.json
require_commit_sha T77_COMMIT_SHA
require_identifier T77_WORKFLOW_RUN_ID
case "${T77_WORKFLOW_RUN_ATTEMPT:-}" in
  ''|*[!0-9]*) fail T77_WORKFLOW_RUN_ATTEMPT_INVALID ;;
esac
[ "$T77_WORKFLOW_RUN_ATTEMPT" -ge 1 ] \
  && [ "$T77_WORKFLOW_RUN_ATTEMPT" -le 100 ] \
  || fail T77_WORKFLOW_RUN_ATTEMPT_INVALID
case "${T77_RELEASE_ENVIRONMENT:-}" in
  production|hongkong-gray|hk-gray) ;;
  *) fail T77_RELEASE_ENVIRONMENT_INVALID ;;
esac
require_sha256 T77_EXPECTED_TARGET_HOST_SHA256
case "${T77_SECRET_CONTAINER_GID:-}" in
  ''|*[!0-9]*) fail T77_SECRET_CONTAINER_GID_INVALID ;;
esac
[ "$T77_SECRET_CONTAINER_GID" -ge 2000 ] \
  && [ "$T77_SECRET_CONTAINER_GID" -le 60000 ] \
  || fail T77_SECRET_CONTAINER_GID_INVALID

if [ "${REAL_ATTACHMENT_UPLOAD_ENABLED:-false}" = "true" ]; then
  require_exact ATTACHMENT_SECURITY_SCAN_ENABLED true
  require_exact ATTACHMENT_SECURITY_SCAN_PROVIDER clamav
  require_exact ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED true
  require_identifier ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID
  require_exact ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_REF \
    file:attachment-security-scan-validation-evidence
  [[ "${CLAMAV_SOCKET_PATH:-}" =~ ^/run/clamav/[A-Za-z0-9][A-Za-z0-9._-]{0,79}$ ]] \
    || fail CLAMAV_SOCKET_PATH_INVALID
  require_exact CLAMAV_SOCKET_DIRECTORY "$(dirname "$CLAMAV_SOCKET_PATH")"
  case "${CLAMAV_SOCKET_GID:-}" in
    ''|*[!0-9]*) fail CLAMAV_SOCKET_GID_INVALID ;;
  esac
  [ "$CLAMAV_SOCKET_GID" -ge 2000 ] \
    && [ "$CLAMAV_SOCKET_GID" -le 60000 ] \
    || fail CLAMAV_SOCKET_GID_INVALID
  [ "$CLAMAV_SOCKET_GID" != "$T77_SECRET_CONTAINER_GID" ] \
    || fail CLAMAV_SOCKET_GID_NOT_DEDICATED
  [ -z "${CLAMAV_HOST:-}" ] && [ -z "${CLAMAV_PORT:-}" ] \
    || fail CLAMAV_TCP_TRANSPORT_FORBIDDEN
  case "${CLAMAV_SOCKET_TIMEOUT_MS:-}" in
    ''|*[!0-9]*) fail CLAMAV_SOCKET_TIMEOUT_INVALID ;;
  esac
  [ "$CLAMAV_SOCKET_TIMEOUT_MS" -ge 100 ] \
    && [ "$CLAMAV_SOCKET_TIMEOUT_MS" -le 30000 ] \
    || fail CLAMAV_SOCKET_TIMEOUT_INVALID
  require_exact CLAMAV_MAX_STREAM_BYTES 1048576
fi
else
if [ "${REAL_ATTACHMENT_UPLOAD_ENABLED:-false}" = true ]; then
  require_exact ATTACHMENT_STORAGE_PROVIDER postgres_object_store
  require_exact OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED true
  require_exact OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID postgres-object-store-v1
else
  require_exact ATTACHMENT_STORAGE_PROVIDER local_filesystem
  require_exact OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED false
  [ -z "${OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID:-}" ] \
    || fail OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID_FORBIDDEN
fi
require_exact ATTACHMENT_DOWNLOAD_SIGNING_KEY_REF file:attachment-download-signing-key
require_value ATTACHMENT_DOWNLOAD_SIGNING_KEY
attachment_signing_key_bytes="$(
  printf '%s' "$ATTACHMENT_DOWNLOAD_SIGNING_KEY" |
    wc -c |
    tr -d '[:space:]'
)"
[ "$attachment_signing_key_bytes" -ge 32 ] || fail ATTACHMENT_DOWNLOAD_SIGNING_KEY_TOO_SHORT

require_exact ALERT_PROVIDER disabled
require_exact ALERT_PROVIDER_PRODUCTION_VALIDATED false
[ -z "${ALERT_PROVIDER_VALIDATION_EVIDENCE_ID:-}" ] \
  || fail ALERT_PROVIDER_VALIDATION_EVIDENCE_ID_FORBIDDEN

require_exact CENTRAL_LOGGING_PROVIDER disabled
require_exact CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED false
[ -z "${CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID:-}" ] \
  || fail CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID_FORBIDDEN
require_exact DOCKER_LOGGING_DRIVER local
require_exact LOCAL_LOG_MAX_SIZE 20m
require_exact LOCAL_LOG_MAX_FILE 5

require_release_nonce
require_exact T77_RUNTIME_ATTESTATION_REF disabled
require_commit_sha T77_COMMIT_SHA
require_identifier T77_WORKFLOW_RUN_ID
case "${T77_WORKFLOW_RUN_ATTEMPT:-}" in
  ''|*[!0-9]*) fail T77_WORKFLOW_RUN_ATTEMPT_INVALID ;;
esac
[ "$T77_WORKFLOW_RUN_ATTEMPT" -ge 1 ] \
  && [ "$T77_WORKFLOW_RUN_ATTEMPT" -le 100 ] \
  || fail T77_WORKFLOW_RUN_ATTEMPT_INVALID
case "${T77_RELEASE_ENVIRONMENT:-}" in
  production|hongkong-gray|hk-gray) ;;
  *) fail T77_RELEASE_ENVIRONMENT_INVALID ;;
esac
require_sha256 T77_EXPECTED_TARGET_HOST_SHA256
case "${T77_SECRET_CONTAINER_GID:-}" in
  ''|*[!0-9]*) fail T77_SECRET_CONTAINER_GID_INVALID ;;
esac
[ "$T77_SECRET_CONTAINER_GID" -ge 2000 ] \
  && [ "$T77_SECRET_CONTAINER_GID" -le 60000 ] \
  || fail T77_SECRET_CONTAINER_GID_INVALID
if [ "${REAL_ATTACHMENT_UPLOAD_ENABLED:-false}" = true ]; then
  require_exact ATTACHMENT_SECURITY_SCAN_ENABLED true
  require_exact ATTACHMENT_SECURITY_SCAN_PROVIDER restricted_file
  require_exact ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED true
  require_exact ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID restricted-file-v1
  [ -z "${ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_REF:-}" ] \
    || fail ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_REF_FORBIDDEN
  [ -z "${CLAMAV_SOCKET_PATH:-}" ] \
    && [ -z "${CLAMAV_SOCKET_DIRECTORY:-}" ] \
    && [ -z "${CLAMAV_SOCKET_GID:-}" ] \
    || fail CLAMAV_RUNTIME_FORBIDDEN
else
  require_exact ATTACHMENT_SECURITY_SCAN_ENABLED false
  require_exact ATTACHMENT_SECURITY_SCAN_PROVIDER disabled
  require_exact ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED false
  [ -z "${ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID:-}" ] \
    || fail ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID_FORBIDDEN
fi
fi

# T78 capabilities must either remain fully disabled or carry one fresh live
# validation evidence identifier for all three providers. Partial activation is
# rejected so a configured credential can never be mistaken for a usable
# production capability.
if [ "${MODEL_PROVIDER:-disabled}" = disabled ] \
  && [ "${MODEL_GATEWAY_ENABLED:-false}" = false ] \
  && [ "${SEARCH_EXECUTION_ENABLED:-false}" = false ] \
  && [ "${OCR_PROVIDER:-disabled}" = disabled ]; then
  require_exact MODEL_PROVIDER_PRODUCTION_VALIDATED false
  require_exact SEARCH_PROVIDER_PRODUCTION_VALIDATED false
  require_exact OCR_PROVIDER_PRODUCTION_VALIDATED false
else
  require_exact MODEL_PROVIDER deepseek
  require_exact MODEL_GATEWAY_ENABLED true
  require_exact DEEPSEEK_BASE_URL https://api.deepseek.com
  require_exact DEEPSEEK_MODEL deepseek-v4-flash
  require_exact MODEL_GATEWAY_TIMEOUT_MS 30000
  require_exact MODEL_PROBE_TIMEOUT_MS 30000
  require_value DEEPSEEK_API_KEY
  require_exact MODEL_PROVIDER_PRODUCTION_VALIDATED true
  require_identifier MODEL_PROVIDER_VALIDATION_EVIDENCE_ID

  require_exact SEARCH_EXECUTION_ENABLED true
  require_exact BOCHA_SEARCH_API_URL https://api.bochaai.com/v1/web-search
  require_value BOCHA_SEARCH_API_KEY
  require_exact SEARCH_PROVIDER_PRODUCTION_VALIDATED true
  require_identifier SEARCH_PROVIDER_VALIDATION_EVIDENCE_ID

  require_exact OCR_PROVIDER tencent_cloud
  require_exact TENCENT_OCR_ENDPOINT ocr.tencentcloudapi.com
  require_exact TENCENT_OCR_REGION ap-guangzhou
  require_value TENCENT_OCR_SECRET_ID
  require_value TENCENT_OCR_SECRET_KEY
  require_exact OCR_PROVIDER_PRODUCTION_VALIDATED true
  require_identifier OCR_PROVIDER_VALIDATION_EVIDENCE_ID

  [ "$MODEL_PROVIDER_VALIDATION_EVIDENCE_ID" = "$SEARCH_PROVIDER_VALIDATION_EVIDENCE_ID" ] \
    || fail T78_VALIDATION_EVIDENCE_MISMATCH
  [ "$MODEL_PROVIDER_VALIDATION_EVIDENCE_ID" = "$OCR_PROVIDER_VALIDATION_EVIDENCE_ID" ] \
    || fail T78_VALIDATION_EVIDENCE_MISMATCH
  case "$MODEL_PROVIDER_VALIDATION_EVIDENCE_ID" in
    t78-live-????????-????-????-????-????????????) ;;
    *) fail T78_VALIDATION_EVIDENCE_INVALID ;;
  esac
fi
require_exact API_EXECUTION_ENABLED false

printf '%s\n' T77_PRODUCTION_CONFIG_OK
