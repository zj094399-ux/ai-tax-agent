#!/bin/bash
set -Eeuo pipefail

PROJECT="${COMPOSE_PROJECT_NAME:-zhangling-four-space-validation}"
ROOT="${FOUR_SPACE_RUNTIME_ROOT:-$(mktemp -d "${TMPDIR:-/tmp}/zhangling-four-space.XXXXXX")}"
EVIDENCE_DIR="${FOUR_SPACE_EVIDENCE_DIR:-$ROOT/evidence}"
FINAL_EVIDENCE="${FOUR_SPACE_SUMMARY_OUTPUT:-}"
BACKEND_IMAGE="${BACKEND_IMAGE:-zhangling-ai:capacity}"
FRONTEND_IMAGE="${FRONTEND_IMAGE:-zhangling-frontend:capacity}"
APP_URL="${APP_URL:-http://127.0.0.1:3232}"
FRONTEND_URL="${FRONTEND_URL:-http://127.0.0.1:3233}"
HOST_NODE_BINARY="${HOST_NODE_BINARY:-node}"

export COMPOSE_PROJECT_NAME="$PROJECT"
export APP_PORT="${APP_PORT:-127.0.0.1:3232}"
export FRONTEND_PORT="${FRONTEND_PORT:-127.0.0.1:3233}"
export POSTGRES_PORT="${POSTGRES_PORT:-127.0.0.1:55435}"
export POSTGRES_DB=four_space_validation
export POSTGRES_USER=four_space_validation
export POSTGRES_PASSWORD=four-space-postgres-synthetic
export E2E_POSTGRES_URL="postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${POSTGRES_PORT##*:}/${POSTGRES_DB}"
export BACKEND_IMAGE FRONTEND_IMAGE
export STORAGE_DRIVER=postgres
export NODE_ENV=test
export ZHANGLING_DEPLOYMENT_TARGET=four-space-validation
export PRODUCTION_READINESS_REQUIRED=false
export MFA_ENFORCEMENT_REQUIRED=false
export ENCRYPTION_KEY=four-space-encryption-synthetic-2026
export BACKUP_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
export BACKUP_HOST_PATH="$ROOT/backups"
export WAL_ARCHIVE_HOST_PATH="$ROOT/wal"
export TOKEN_SECRET=four-space-token-secret-synthetic-2026
export CUSTOMER_INITIAL_PASSWORD=CustomerT38E2E2026
export SERVICE_INITIAL_PASSWORD=ServiceT38E2E2026
export ADMIN_INITIAL_PASSWORD=AdminT38E2E2026
export PLATFORM_ADMIN_USERNAME=platform_admin
export PLATFORM_ADMIN_INITIAL_PASSWORD=PlatformT38E2E2026
export SELF_HOSTED_TENANT_ID=tenant_t38
export SELF_HOSTED_TENANT_NAME=四空间验收机构
export SELF_HOSTED_ENTERPRISE_ID=enterprise_t38
export SELF_HOSTED_ENTERPRISE_NAME=四空间验收企业
export SELF_HOSTED_ADMIN_USERNAME=admin
export SELF_HOSTED_ADMIN_INITIAL_PASSWORD="$ADMIN_INITIAL_PASSWORD"
export SELF_HOSTED_CUSTOMER_USERNAME=customer
export SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD="$CUSTOMER_INITIAL_PASSWORD"
export EXTERNAL_CAPABILITY_POLICY=deferred
export PRODUCTION_CAPACITY_PROFILE=limited_2vcpu
export T77_SECRET_CONTAINER_GID=30000
export T77_SECRET_HOST_PATH="$ROOT/secrets"
export REAL_ATTACHMENT_UPLOAD_ENABLED=true
export E2E_EXPECT_UPLOAD_DISABLED=false
export MODEL_PROVIDER=disabled MODEL_GATEWAY_ENABLED=false DEEPSEEK_API_KEY=
export OCR_PROVIDER=local_deterministic OCR_ENDPOINT= OCR_API_KEY=
export ATTACHMENT_STORAGE_PROVIDER=postgres_object_store
export OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED=true
export OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID=postgres-object-store-v1
export ATTACHMENT_SECURITY_SCAN_ENABLED=true
export ATTACHMENT_SECURITY_SCAN_PROVIDER=restricted_file
export ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED=true
export ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID=restricted-file-v1
export ALERT_PROVIDER=disabled ALERT_WEBHOOK_URL=
export CENTRAL_LOGGING_PROVIDER=disabled DOCKER_LOGGING_DRIVER=local
export TRUSTED_WEB_ORIGINS="$FRONTEND_URL"
export AUDIT_RETENTION_DAYS=2555 LOG_RETENTION_DAYS=90 SECRET_ROTATION_DAYS=90 BACKUP_MIN_FREE_BYTES=1

compose() {
  docker compose -f apps/backend/docker-compose.yml "$@"
}

compose_fixture_node() {
  compose exec -T \
    -e "SELF_HOSTED_TENANT_ID=$SELF_HOSTED_TENANT_ID" \
    -e "SELF_HOSTED_TENANT_NAME=$SELF_HOSTED_TENANT_NAME" \
    -e "SELF_HOSTED_ENTERPRISE_ID=$SELF_HOSTED_ENTERPRISE_ID" \
    -e "SELF_HOSTED_ENTERPRISE_NAME=$SELF_HOSTED_ENTERPRISE_NAME" \
    -e "SELF_HOSTED_ADMIN_USERNAME=$SELF_HOSTED_ADMIN_USERNAME" \
    -e "SELF_HOSTED_ADMIN_INITIAL_PASSWORD=$SELF_HOSTED_ADMIN_INITIAL_PASSWORD" \
    -e "SELF_HOSTED_CUSTOMER_USERNAME=$SELF_HOSTED_CUSTOMER_USERNAME" \
    -e "SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD=$SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD" \
    app node "$@"
}

unlock_fixture_secret() {
  chmod 0700 "$T77_SECRET_HOST_PATH" 2>/dev/null || true
  chmod 0600 "$T77_SECRET_HOST_PATH/attachment-download-signing-key" 2>/dev/null || true
}

cleanup() {
  exit_code=$?
  if [ "$exit_code" -ne 0 ] && [ "${FOUR_SPACE_DEBUG:-false}" = true ]; then
    docker compose -f apps/backend/docker-compose.yml logs --no-color --tail 200 app postgres >&2 || true
  fi
  docker compose -f apps/backend/docker-compose.yml down -v >/dev/null 2>&1 || true
  unlock_fixture_secret
  rm -rf "$ROOT"
}
trap cleanup EXIT INT TERM

mkdir -p "$BACKUP_HOST_PATH" "$WAL_ARCHIVE_HOST_PATH" "$EVIDENCE_DIR"
chmod 0700 "$ROOT" "$EVIDENCE_DIR"
mkdir -p "$T77_SECRET_HOST_PATH"
printf '%s\n' 'four-space-download-signing-key-synthetic-2026' \
  > "$T77_SECRET_HOST_PATH/attachment-download-signing-key"
chmod 0555 "$T77_SECRET_HOST_PATH"
chmod 0444 "$T77_SECRET_HOST_PATH/attachment-download-signing-key"
if [ -n "$FINAL_EVIDENCE" ]; then
  mkdir -p "$(dirname "$FINAL_EVIDENCE")"
  chmod 0700 "$(dirname "$FINAL_EVIDENCE")"
fi
if [ "${FOUR_SPACE_BUILD:-true}" = true ]; then
  docker build -f apps/backend/Dockerfile -t "$BACKEND_IMAGE" .
  docker build -f apps/frontend/Dockerfile -t "$FRONTEND_IMAGE" .
fi
compose up -d --no-build postgres app frontend
curl --retry 60 --retry-delay 1 --retry-connrefused --retry-all-errors --fail --silent "$APP_URL/health/ready" >/dev/null
curl --retry 60 --retry-delay 1 --retry-connrefused --retry-all-errors --fail --silent "$FRONTEND_URL/health" >/dev/null

compose_fixture_node apps/backend/scripts/init-self-hosted-tenant.mjs >/dev/null
compose_fixture_node apps/backend/scripts/seed-four-space-validation.mjs >/dev/null

E2E_FRONTEND_URL="$FRONTEND_URL" E2E_PUBLIC_WEBSITE_URL="$FRONTEND_URL/index.html" \
  E2E_ARTIFACT_DIR="$EVIDENCE_DIR" E2E_POSTGRES_URL="$E2E_POSTGRES_URL" \
  "$HOST_NODE_BINARY" apps/frontend/e2e/t38-four-space-e2e.mjs

compose_fixture_node apps/backend/scripts/verify-four-space-operational-alert.mjs >/dev/null

pending="$EVIDENCE_DIR/production-four-space-latest.json"
validated="${FINAL_EVIDENCE:-$ROOT/.production-four-space.validated.json}"
python3 - "$pending" "$validated" <<'PY'
import json
import os
import sys

source, target = sys.argv[1:3]
value = json.load(open(source, encoding='utf-8'))
expected = {'ok','workspaces','checkCount','checks','storageDriver','syntheticDataOnly','productionDatabaseConnected','externalProvidersEnabled','temporaryResourcesCleaned','completedAt'}
assert set(value) == expected
assert value['ok'] is True and value['storageDriver'] == 'postgres'
assert value['syntheticDataOnly'] is True and value['productionDatabaseConnected'] is False
assert value['externalProvidersEnabled'] is False
assert value['workspaces'] == ['customer','finance_operator','organization_admin','platform_operations']
assert value['checkCount'] >= 21 and len(value['checks']) == value['checkCount']
value['temporaryResourcesCleaned'] = False
temporary = target + '.tmp'
with open(temporary, 'w', encoding='utf-8') as handle:
    json.dump(value, handle, ensure_ascii=False, indent=2)
    handle.write('\n')
os.chmod(temporary, 0o600)
os.replace(temporary, target)
PY

trap - EXIT INT TERM
compose down -v >/dev/null
unlock_fixture_secret
rm -rf "$ROOT"
if [ -n "$FINAL_EVIDENCE" ]; then
  python3 - "$FINAL_EVIDENCE" <<'PY'
import json
import os
import sys

target = sys.argv[1]
value = json.load(open(target, encoding='utf-8'))
assert value['ok'] is True and value['temporaryResourcesCleaned'] is False
value['temporaryResourcesCleaned'] = True
temporary = target + '.tmp'
with open(temporary, 'w', encoding='utf-8') as handle:
    json.dump(value, handle, ensure_ascii=False, indent=2)
    handle.write('\n')
os.chmod(temporary, 0o600)
os.replace(temporary, target)
PY
fi
echo 'PRODUCTION_FOUR_SPACE_VALIDATION_OK'
