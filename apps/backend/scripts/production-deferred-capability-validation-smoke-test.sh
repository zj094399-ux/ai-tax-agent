#!/bin/bash
set -Eeuo pipefail

SCRIPT_ROOT="$(cd "$(dirname "$0")" && pwd)"
VALIDATION="$SCRIPT_ROOT/production-deferred-capability-validation.sh"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/zhangling-deferred-smoke.XXXXXX")"
trap 'rm -rf "$ROOT"' EXIT

fake_docker="$ROOT/docker"
docker_log="$ROOT/docker.log"
runtime_env="$ROOT/release-runtime.env"
deployed_manifest="$ROOT/release-manifest.env"
evidence_dir="$ROOT/evidence"
validator="$ROOT/validator.mjs"
printf '%s\n' 'EXTERNAL_CAPABILITY_POLICY=deferred' > "$runtime_env"
printf '%s\n' '// smoke-test validator placeholder' > "$validator"
cat > "$deployed_manifest" <<'EOF'
RELEASE_TAG=v1.0.18
BACKEND_IMAGE=ghcr.io/example/backend@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
EOF

cat > "$fake_docker" <<'SH'
#!/bin/bash
set -eu
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
result='{"ok":true,"policy":"deferred","capabilities":[{"capability":"model","provider":"disabled","classification":"deferred_safe","state":"disabled","reason":"MODEL_GATEWAY_NOT_CONFIGURED","configured":false,"productionValidated":false,"activationAllowed":false,"releaseImpact":"warn"},{"capability":"ocr","provider":"disabled","classification":"deferred_safe","state":"disabled","reason":"OCR_PROVIDER_NOT_CONFIGURED","configured":false,"productionValidated":false,"activationAllowed":false,"releaseImpact":"warn"},{"capability":"object_storage","provider":"local_filesystem","classification":"deferred_safe","state":"disabled","reason":"EXTERNAL_OBJECT_STORAGE_NOT_CONFIGURED","configured":false,"productionValidated":false,"activationAllowed":false,"releaseImpact":"warn"},{"capability":"alerting","provider":"disabled","classification":"deferred_safe","state":"disabled","reason":"ALERT_PROVIDER_NOT_CONFIGURED","configured":false,"productionValidated":false,"activationAllowed":false,"releaseImpact":"warn"},{"capability":"central_logging","provider":"disabled","classification":"deferred_safe","state":"disabled","reason":"CENTRAL_LOGGING_PROVIDER_NOT_CONFIGURED","configured":false,"productionValidated":false,"activationAllowed":false,"releaseImpact":"warn"},{"capability":"enterprise_messaging","provider":"disabled","classification":"optional_channel","state":"disabled","reason":"ENTERPRISE_MESSAGING_NOT_CONFIGURED","configured":false,"productionValidated":false,"activationAllowed":false,"releaseImpact":"warn"}],"handoffs":[{"capability":"model","manualActionRequired":true,"reasonCode":"MODEL_GATEWAY_NOT_CONFIGURED","finalStatus":"pending_manual"},{"capability":"ocr","manualActionRequired":true,"reasonCode":"OCR_PROVIDER_NOT_CONFIGURED","finalStatus":"pending_manual"},{"capability":"alerting","manualActionRequired":true,"reasonCode":"ALERT_PROVIDER_NOT_CONFIGURED","finalStatus":"pending_manual"}],"outboundCallCount":0,"syntheticDataOnly":true}'
if [ "${FAKE_UNSAFE_EVIDENCE:-false}" = true ]; then
  result="${result/MODEL_GATEWAY_NOT_CONFIGURED/fictional-sensitive-provider-text}"
fi
printf '%s\n' "$result"
SH
chmod +x "$fake_docker"

common_env=(
  "SUDO="
  "DOCKER=$fake_docker"
  "FAKE_DOCKER_LOG=$docker_log"
  "RELEASE_TAG=v1.0.18"
  "BACKEND_IMAGE=ghcr.io/example/backend@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  "RUNTIME_ENV_FILE=$runtime_env"
  "DEPLOYED_MANIFEST=$deployed_manifest"
  "EVIDENCE_DIR=$evidence_dir"
  "VALIDATOR_PATH=$validator"
  "TMPDIR=$ROOT"
)

env "${common_env[@]}" "$VALIDATION" | grep -q 'PRODUCTION_DEFERRED_CAPABILITY_VALIDATION_OK'
grep -q -- '--network none' "$docker_log"
grep -q -- '--read-only' "$docker_log"
python3 - "$evidence_dir/production-deferred-capabilities-latest.json" <<'PY'
import json
import sys

value = json.load(open(sys.argv[1], encoding='utf-8'))
assert value['ok'] is True
assert value['outboundCallCount'] == 0
assert value['networkMode'] == 'none'
assert value['databaseConnected'] is False
assert value['temporaryResourcesCleaned'] is True
assert len(value['capabilities']) == 6
assert len(value['handoffs']) == 3
PY
test -z "$(find "$ROOT" -maxdepth 1 -type d -name 'zhangling-deferred-validation.*' -print -quit)"

sed 's/RELEASE_TAG=v1.0.18/RELEASE_TAG=v1.0.17/' "$deployed_manifest" > "$ROOT/mismatch.env"
if env "${common_env[@]}" DEPLOYED_MANIFEST="$ROOT/mismatch.env" "$VALIDATION" \
  >"$ROOT/mismatch.out" 2>"$ROOT/mismatch.err"; then
  echo 'deployed release mismatch unexpectedly passed' >&2
  exit 1
fi
grep -q 'DEFERRED_DEPLOYED_RELEASE_MISMATCH' "$ROOT/mismatch.err"

if env "${common_env[@]}" FAKE_UNSAFE_EVIDENCE=true "$VALIDATION" \
  >"$ROOT/unsafe.out" 2>"$ROOT/unsafe.err"; then
  echo 'unsafe evidence unexpectedly passed' >&2
  exit 1
fi
grep -q 'DEFERRED_EVIDENCE_SCHEMA_INVALID' "$ROOT/unsafe.err"
test -z "$(find "$ROOT" -maxdepth 1 -type d -name 'zhangling-deferred-validation.*' -print -quit)"

echo 'PRODUCTION_DEFERRED_CAPABILITY_VALIDATION_SMOKE_OK'
