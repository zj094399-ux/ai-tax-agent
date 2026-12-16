#!/bin/bash
set -Eeuo pipefail

PHASE=""
PROBE_URL=""
OUTPUT_DIR=""
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

fail() {
  printf '%s\n' "T77_LIVE_VALIDATION_INVALID:$1" >&2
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
    --output-dir)
      OUTPUT_DIR="${2:-}"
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
[ -n "$PROBE_URL" ] || fail PROBE_URL_REQUIRED
[ -n "$OUTPUT_DIR" ] || fail OUTPUT_DIR_REQUIRED
[[ "${T77_RELEASE_NONCE:-}" =~ ^release-probe-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$ ]] \
  || fail RELEASE_NONCE_INVALID
[[ "${T77_COMMIT_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || fail COMMIT_SHA_INVALID
[[ "${T77_WORKFLOW_RUN_ID:-}" =~ ^[1-9][0-9]{0,19}$ ]] || fail WORKFLOW_RUN_ID_INVALID
[[ "${T77_WORKFLOW_RUN_ATTEMPT:-}" =~ ^[1-9][0-9]{0,2}$ ]] \
  || fail WORKFLOW_RUN_ATTEMPT_INVALID
case "${T77_RELEASE_ENVIRONMENT:-}" in
  production|hongkong-gray|hk-gray) ;;
  *) fail RELEASE_ENVIRONMENT_INVALID ;;
esac
[[ "${T77_EXPECTED_TARGET_HOST_SHA256:-}" =~ ^[0-9a-f]{64}$ ]] \
  || fail TARGET_HOST_FINGERPRINT_INVALID
[ -n "${T77_SECRET_HOST_PATH:-}" ] || fail SECRET_HOST_PATH_REQUIRED

umask 077
mkdir -p "$OUTPUT_DIR"
test -d "$OUTPUT_DIR"
test ! -L "$OUTPUT_DIR"

cos_evidence="$OUTPUT_DIR/t77-$PHASE-cos.json"
alert_evidence="$OUTPUT_DIR/t77-$PHASE-alert.json"
cls_evidence="$OUTPUT_DIR/t77-$PHASE-cls.json"
summary="$OUTPUT_DIR/t77-$PHASE-validation.json"
temporary_files=()
cleanup() {
  if [ "${#temporary_files[@]}" -gt 0 ]; then rm -f "${temporary_files[@]}"; fi
}
trap cleanup EXIT

cos_temp="$(mktemp "$OUTPUT_DIR/.t77-live.XXXXXX")"
temporary_files+=("$cos_temp")
sudo -n env \
  T77_RELEASE_NONCE="$T77_RELEASE_NONCE" \
  T77_COMMIT_SHA="$T77_COMMIT_SHA" \
  T77_WORKFLOW_RUN_ID="$T77_WORKFLOW_RUN_ID" \
  T77_WORKFLOW_RUN_ATTEMPT="$T77_WORKFLOW_RUN_ATTEMPT" \
  T77_RELEASE_ENVIRONMENT="$T77_RELEASE_ENVIRONMENT" \
  T77_EXPECTED_TARGET_HOST_SHA256="$T77_EXPECTED_TARGET_HOST_SHA256" \
  T77_EXTERNAL_EVIDENCE_MAX_AGE_SECONDS="${T77_EXTERNAL_EVIDENCE_MAX_AGE_SECONDS:-900}" \
  OBJECT_STORAGE_ENDPOINT="$OBJECT_STORAGE_ENDPOINT" \
  OBJECT_STORAGE_BUCKET="$OBJECT_STORAGE_BUCKET" \
  OBJECT_STORAGE_REGION="$OBJECT_STORAGE_REGION" \
  OBJECT_STORAGE_CREDENTIAL_FILE="$T77_SECRET_HOST_PATH/object-storage-credentials" \
  bash "$SCRIPT_DIR/validate-t77-external-evidence-host.sh" \
  object-storage --phase "$PHASE" >"$cos_temp"
mv "$cos_temp" "$cos_evidence"

alert_temp="$(mktemp "$OUTPUT_DIR/.t77-live.XXXXXX")"
temporary_files+=("$alert_temp")
sudo -n env \
  T77_RELEASE_NONCE="$T77_RELEASE_NONCE" \
  T77_COMMIT_SHA="$T77_COMMIT_SHA" \
  T77_WORKFLOW_RUN_ID="$T77_WORKFLOW_RUN_ID" \
  T77_WORKFLOW_RUN_ATTEMPT="$T77_WORKFLOW_RUN_ATTEMPT" \
  T77_RELEASE_ENVIRONMENT="$T77_RELEASE_ENVIRONMENT" \
  T77_EXPECTED_TARGET_HOST_SHA256="$T77_EXPECTED_TARGET_HOST_SHA256" \
  T77_EXTERNAL_EVIDENCE_MAX_AGE_SECONDS="${T77_EXTERNAL_EVIDENCE_MAX_AGE_SECONDS:-900}" \
  ALERT_WEBHOOK_FILE="$T77_SECRET_HOST_PATH/alert-webhook-url" \
  ALERT_WEBHOOK_APPROVED_HOSTNAMES="$ALERT_WEBHOOK_APPROVED_HOSTNAMES" \
  ALERT_RECEIPT_PUBLIC_KEY_PATH="$ALERT_RECEIPT_PUBLIC_KEY_PATH" \
  bash "$SCRIPT_DIR/validate-t77-external-evidence-host.sh" \
  alert --phase "$PHASE" >"$alert_temp"
mv "$alert_temp" "$alert_evidence"

cls_temp="$(mktemp "$OUTPUT_DIR/.t77-live.XXXXXX")"
temporary_files+=("$cls_temp")
sudo -n env \
  T77_RELEASE_NONCE="$T77_RELEASE_NONCE" \
  T77_COMMIT_SHA="$T77_COMMIT_SHA" \
  T77_WORKFLOW_RUN_ID="$T77_WORKFLOW_RUN_ID" \
  T77_WORKFLOW_RUN_ATTEMPT="$T77_WORKFLOW_RUN_ATTEMPT" \
  T77_RELEASE_ENVIRONMENT="$T77_RELEASE_ENVIRONMENT" \
  T77_EXPECTED_TARGET_HOST_SHA256="$T77_EXPECTED_TARGET_HOST_SHA256" \
  T77_APPROVED_PUBLIC_HEALTH_URL="$T77_APPROVED_PUBLIC_HEALTH_URL" \
  CLS_LOGLISTENER_EVIDENCE_MAX_AGE_SECONDS="${CLS_LOGLISTENER_EVIDENCE_MAX_AGE_SECONDS:-900}" \
  CLS_LOGLISTENER_COLLECTION_CONFIG_PATH="$CLS_LOGLISTENER_COLLECTION_CONFIG_PATH" \
  CLS_REGION="$CLS_REGION" \
  CLS_LOGSET_ID="$CLS_LOGSET_ID" \
  CLS_TOPIC_ID="$CLS_TOPIC_ID" \
  CLS_MACHINE_GROUP_ID="$CLS_MACHINE_GROUP_ID" \
  CLS_COLLECTION_CONFIG_ID="$CLS_COLLECTION_CONFIG_ID" \
  LOG_RETENTION_DAYS="$LOG_RETENTION_DAYS" \
  bash "$SCRIPT_DIR/validate-cls-loglistener-host.sh" \
  --phase "$PHASE" --probe-url "$PROBE_URL" >"$cls_temp"
mv "$cls_temp" "$cls_evidence"

summary_temp="$(mktemp "$OUTPUT_DIR/.t77-live.XXXXXX")"
temporary_files+=("$summary_temp")
node --input-type=module - \
  "$PHASE" "$cos_evidence" "$alert_evidence" "$cls_evidence" "$summary_temp" <<'NODE'
import crypto from 'node:crypto';
import fs from 'node:fs';

const [phase, cosPath, alertPath, clsPath, outputPath] = process.argv.slice(2);
const read = (path) => JSON.parse(fs.readFileSync(path, 'utf8'));
const sha256 = (path) => crypto.createHash('sha256').update(fs.readFileSync(path)).digest('hex');
const evidence = {
  schemaVersion: 1,
  phase,
  releaseNonce: process.env.T77_RELEASE_NONCE,
  commitSha: process.env.T77_COMMIT_SHA,
  workflowRunId: process.env.T77_WORKFLOW_RUN_ID,
  workflowRunAttempt: Number(process.env.T77_WORKFLOW_RUN_ATTEMPT),
  environment: process.env.T77_RELEASE_ENVIRONMENT,
  targetHostSha256: process.env.T77_EXPECTED_TARGET_HOST_SHA256,
  validatedAt: new Date().toISOString(),
  evidence: {
    objectStorage: { sha256: sha256(cosPath), record: read(cosPath) },
    alerting: { sha256: sha256(alertPath), record: read(alertPath) },
    centralLogging: { sha256: sha256(clsPath), record: read(clsPath) }
  }
};
fs.writeFileSync(outputPath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
NODE
mv "$summary_temp" "$summary"
chmod 0600 "$cos_evidence" "$alert_evidence" "$cls_evidence" "$summary"
printf '%s\n' "T77_LIVE_VALIDATION_OK:$PHASE:$summary"
