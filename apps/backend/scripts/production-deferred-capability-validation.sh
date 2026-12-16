#!/bin/bash
set -Eeuo pipefail

DOCKER="${DOCKER:-docker}"
PYTHON="${PYTHON:-python3}"
SUDO="${SUDO-sudo}"
RELEASE_TAG="${RELEASE_TAG:?RELEASE_TAG is required}"
BACKEND_IMAGE="${BACKEND_IMAGE:?BACKEND_IMAGE is required}"
RUNTIME_ENV_FILE="${RUNTIME_ENV_FILE:-/srv/tax-app/release-runtime.env}"
DEPLOYED_MANIFEST="${DEPLOYED_MANIFEST:-/srv/tax-app/release-manifest.env}"
EVIDENCE_DIR="${EVIDENCE_DIR:?EVIDENCE_DIR is required}"
VALIDATOR_PATH="${VALIDATOR_PATH:-$(cd "$(dirname "$0")" && pwd)/validate-production-deferred-capabilities.mjs}"

if ! [[ "$RELEASE_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || \
  ! [[ "$BACKEND_IMAGE" =~ ^[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$ ]]; then
  echo 'DEFERRED_VALIDATION_INPUT_INVALID' >&2
  exit 1
fi

run_sudo() {
  if [ -n "$SUDO" ]; then
    # SUDO and DOCKER may intentionally be wrappers in smoke tests.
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

run_sudo test -s "$RUNTIME_ENV_FILE"
run_sudo test -s "$DEPLOYED_MANIFEST"
test -s "$VALIDATOR_PATH"
deployed_tag="$(run_sudo sed -n 's/^RELEASE_TAG=//p' "$DEPLOYED_MANIFEST")"
deployed_image="$(run_sudo sed -n 's/^BACKEND_IMAGE=//p' "$DEPLOYED_MANIFEST")"
if [ "$deployed_tag" != "$RELEASE_TAG" ] || [ "$deployed_image" != "$BACKEND_IMAGE" ]; then
  echo 'DEFERRED_DEPLOYED_RELEASE_MISMATCH' >&2
  exit 1
fi

runtime_dir="$(mktemp -d "${TMPDIR:-/tmp}/zhangling-deferred-validation.XXXXXX")"
chmod 0700 "$runtime_dir"
mkdir -p "$EVIDENCE_DIR"
chmod 0700 "$EVIDENCE_DIR"

cleanup() {
  rm -rf "$runtime_dir"
}
trap cleanup EXIT

raw_result="$runtime_dir/validator-result.json"
if ! run_docker run --rm \
  --network none \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m \
  --env-file "$RUNTIME_ENV_FILE" \
  --volume "$VALIDATOR_PATH:/app/apps/backend/scripts/validate-production-deferred-capabilities.mjs:ro" \
  "$BACKEND_IMAGE" \
  node apps/backend/scripts/validate-production-deferred-capabilities.mjs \
  >"$raw_result" 2>/dev/null; then
  echo 'PRODUCTION_DEFERRED_CAPABILITY_VALIDATION_FAILED' >&2
  exit 1
fi

evidence_path="$EVIDENCE_DIR/production-deferred-capabilities-latest.json"
pending_path="$EVIDENCE_DIR/.production-deferred-capabilities.pending.json"
if ! "$PYTHON" - "$raw_result" "$pending_path" "$RELEASE_TAG" "${BACKEND_IMAGE##*@}" <<'PY'
import datetime
import json
import os
import sys

source, target, release_tag, digest = sys.argv[1:5]
lines = [line for line in open(source, encoding='utf-8') if line.strip()]
if not lines:
    raise SystemExit(1)
value = json.loads(lines[-1])
if set(value) != {'ok', 'policy', 'capabilities', 'handoffs', 'outboundCallCount', 'syntheticDataOnly'}:
    raise SystemExit(1)
if value.get('ok') is not True or value.get('policy') != 'deferred':
    raise SystemExit(1)
if value.get('outboundCallCount') != 0 or value.get('syntheticDataOnly') is not True:
    raise SystemExit(1)
expected_capabilities = {
    'model': ('disabled', 'deferred_safe', 'disabled', 'MODEL_GATEWAY_NOT_CONFIGURED', False, 'warn'),
    'ocr': ('disabled', 'deferred_safe', 'disabled', 'OCR_PROVIDER_NOT_CONFIGURED', False, 'warn'),
    'object_storage': ('local_filesystem', 'deferred_safe', 'disabled', 'EXTERNAL_OBJECT_STORAGE_NOT_CONFIGURED', False, 'warn'),
    'alerting': ('disabled', 'deferred_safe', 'disabled', 'ALERT_PROVIDER_NOT_CONFIGURED', False, 'warn'),
    'central_logging': ('disabled', 'deferred_safe', 'disabled', 'CENTRAL_LOGGING_PROVIDER_NOT_CONFIGURED', False, 'warn'),
    'enterprise_messaging': ('disabled', 'optional_channel', 'disabled', 'ENTERPRISE_MESSAGING_NOT_CONFIGURED', False, 'warn')
}
capability_keys = {'capability', 'provider', 'classification', 'state', 'reason', 'configured', 'productionValidated', 'activationAllowed', 'releaseImpact'}
capabilities = value.get('capabilities')
if not isinstance(capabilities, list) or len(capabilities) != 6:
    raise SystemExit(1)
for item in capabilities:
    if set(item) != capability_keys:
        raise SystemExit(1)
    actual = (
        item.get('provider'), item.get('classification'), item.get('state'),
        item.get('reason'), item.get('configured'), item.get('releaseImpact')
    )
    if expected_capabilities.get(item.get('capability')) != actual:
        raise SystemExit(1)
    if item.get('productionValidated') is not False or item.get('activationAllowed') is not False:
        raise SystemExit(1)
handoff_keys = {'capability', 'manualActionRequired', 'reasonCode', 'finalStatus'}
handoffs = value.get('handoffs')
if not isinstance(handoffs, list) or len(handoffs) != 3:
    raise SystemExit(1)
if {item.get('capability') for item in handoffs} != {'model', 'ocr', 'alerting'}:
    raise SystemExit(1)
expected_handoff_reasons = {
    'model': 'MODEL_GATEWAY_NOT_CONFIGURED',
    'ocr': 'OCR_PROVIDER_NOT_CONFIGURED',
    'alerting': 'ALERT_PROVIDER_NOT_CONFIGURED'
}
for item in handoffs:
    if (set(item) != handoff_keys
            or item.get('manualActionRequired') is not True
            or item.get('finalStatus') != 'pending_manual'
            or expected_handoff_reasons.get(item.get('capability')) != item.get('reasonCode')):
        raise SystemExit(1)
evidence = {
    'ok': True,
    'releaseTag': release_tag,
    'backendImageDigest': digest,
    'policy': 'deferred',
    'capabilities': capabilities,
    'handoffs': handoffs,
    'outboundCallCount': 0,
    'syntheticDataOnly': True,
    'networkMode': 'none',
    'databaseConnected': False,
    'temporaryResourcesCleaned': False,
    'completedAt': datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z')
}
with open(target, 'w', encoding='utf-8') as handle:
    json.dump(evidence, handle, ensure_ascii=False, indent=2)
    handle.write('\n')
os.chmod(target, 0o600)
PY
then
  echo 'DEFERRED_EVIDENCE_SCHEMA_INVALID' >&2
  exit 1
fi

cleanup
trap - EXIT
"$PYTHON" - "$pending_path" "$evidence_path" <<'PY'
import json
import os
import sys

source, target = sys.argv[1:3]
value = json.load(open(source, encoding='utf-8'))
value['temporaryResourcesCleaned'] = True
temporary = target + '.tmp'
with open(temporary, 'w', encoding='utf-8') as handle:
    json.dump(value, handle, ensure_ascii=False, indent=2)
    handle.write('\n')
os.chmod(temporary, 0o600)
os.replace(temporary, target)
os.remove(source)
PY

echo "PRODUCTION_DEFERRED_CAPABILITY_VALIDATION_OK $RELEASE_TAG"
