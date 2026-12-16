#!/bin/bash
set -Eeuo pipefail

SCRIPT_ROOT="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_ROOT/../../.." && pwd)"

if [ -n "${LIMITED_CAPACITY_RAW_INPUT:-}" ]; then
  INPUT="$LIMITED_CAPACITY_RAW_INPUT"
  OUTPUT="${LIMITED_CAPACITY_EVIDENCE_OUTPUT:?LIMITED_CAPACITY_EVIDENCE_OUTPUT is required}"
  test -s "$INPUT"
  umask 077
  pending="$OUTPUT.pending"
  rm -f "$pending"
  node "$SCRIPT_ROOT/summarize-limited-capacity-evidence.mjs" "$INPUT" "$pending"
  chmod 0600 "$pending"
  mv -f "$pending" "$OUTPUT"
  echo LIMITED_PRODUCTION_CAPACITY_VALIDATION_OK
  exit 0
fi

DOCKER="${DOCKER:-docker}"
CURL="${CURL:-curl}"
SUDO="${SUDO-sudo}"
DOCKER_PRESERVE_ENV="COMPOSE_PROJECT_NAME,APP_PORT,POSTGRES_PORT,FRONTEND_PORT"
DOCKER_PRESERVE_ENV+=",BACKUP_HOST_PATH,WAL_ARCHIVE_HOST_PATH,POSTGRES_DB,POSTGRES_USER,POSTGRES_PASSWORD"
DOCKER_PRESERVE_ENV+=",BACKEND_IMAGE,STORAGE_DRIVER,NODE_ENV,ZHANGLING_DEPLOYMENT_TARGET"
DOCKER_PRESERVE_ENV+=",PRODUCTION_READINESS_REQUIRED,EXTERNAL_CAPABILITY_POLICY,PRODUCTION_CAPACITY_PROFILE"
DOCKER_PRESERVE_ENV+=",T77_SECRET_CONTAINER_GID"
DOCKER_PRESERVE_ENV+=",HTTP_ADMISSION_TOTAL_ACTIVE,HTTP_ADMISSION_STANDARD_ACTIVE,HTTP_ADMISSION_QUEUE_MAX"
DOCKER_PRESERVE_ENV+=",HTTP_ADMISSION_QUEUE_TIMEOUT_MS,HTTP_ADMISSION_RETRY_AFTER_SECONDS"
DOCKER_PRESERVE_ENV+=",LAUNCH_MAX_ORGANIZATIONS,LAUNCH_MAX_CUSTOMER_ACCOUNTS_PER_ORG,LAUNCH_MAX_FINANCE_USERS_PER_ORG"
DOCKER_PRESERVE_ENV+=",REAL_ATTACHMENT_UPLOAD_ENABLED,CAPACITY_SYNTHETIC_VALIDATION,CAPACITY_SYNTHETIC_TOKEN"
DOCKER_PRESERVE_ENV+=",ENCRYPTION_KEY,TOKEN_SECRET,BACKUP_ENCRYPTION_KEY"
DOCKER_PRESERVE_ENV+=",CUSTOMER_INITIAL_PASSWORD,SERVICE_INITIAL_PASSWORD,ADMIN_INITIAL_PASSWORD"
DOCKER_PRESERVE_ENV+=",PLATFORM_ADMIN_USERNAME,PLATFORM_ADMIN_INITIAL_PASSWORD"
DOCKER_PRESERVE_ENV+=",SELF_HOSTED_ADMIN_INITIAL_PASSWORD,SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD"
DOCKER_PRESERVE_ENV+=",MFA_ENFORCEMENT_REQUIRED,TRUSTED_WEB_ORIGINS,MODEL_PROVIDER,MODEL_GATEWAY_ENABLED"
DOCKER_PRESERVE_ENV+=",DEEPSEEK_API_KEY,OCR_PROVIDER,OCR_ENDPOINT,OCR_API_KEY"
DOCKER_PRESERVE_ENV+=",OCR_PROVIDER_PRODUCTION_VALIDATED,OCR_PROVIDER_VALIDATION_EVIDENCE_ID"
DOCKER_PRESERVE_ENV+=",ATTACHMENT_STORAGE_PROVIDER,OBJECT_STORAGE_ENDPOINT,OBJECT_STORAGE_BUCKET"
DOCKER_PRESERVE_ENV+=",OBJECT_STORAGE_REGION,OBJECT_STORAGE_CREDENTIAL_REF"
DOCKER_PRESERVE_ENV+=",OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED,OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID"
DOCKER_PRESERVE_ENV+=",WECOM_CALLBACK_TOKEN,WECOM_CALLBACK_ENCODING_AES_KEY,WECOM_CORP_TENANT_MAP,WECOM_GROUP_COMPANY_MAP"
DOCKER_PRESERVE_ENV+=",FEISHU_VERIFICATION_TOKEN,FEISHU_ENCRYPT_KEY,DINGTALK_CALLBACK_SECRET"
DOCKER_PRESERVE_ENV+=",ENTERPRISE_MESSAGING_PROVIDER_PRODUCTION_VALIDATED,ENTERPRISE_MESSAGING_PROVIDER_VALIDATION_EVIDENCE_ID"
DOCKER_PRESERVE_ENV+=",ALERT_PROVIDER,ALERT_WEBHOOK_URL,ALERT_PROVIDER_PRODUCTION_VALIDATED,ALERT_PROVIDER_VALIDATION_EVIDENCE_ID"
DOCKER_PRESERVE_ENV+=",CENTRAL_LOGGING_PROVIDER"
DOCKER_PRESERVE_ENV+=",CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED,CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID"
DOCKER_PRESERVE_ENV+=",API_EXECUTION_ENABLED,PROVIDER_EXECUTION_ENV,AUDIT_RETENTION_DAYS,LOG_RETENTION_DAYS"
DOCKER_PRESERVE_ENV+=",SECRET_ROTATION_DAYS,BACKUP_MIN_FREE_BYTES,DOCKER_LOGGING_DRIVER,COMPOSE_BAKE"
RELEASE_TAG="${RELEASE_TAG:?RELEASE_TAG is required}"
COMMIT_SHA="${COMMIT_SHA:?COMMIT_SHA is required}"
BACKEND_IMAGE="${BACKEND_IMAGE:?BACKEND_IMAGE is required}"
DEPLOYED_MANIFEST="${DEPLOYED_MANIFEST:-/srv/tax-app/release-manifest.env}"
PUBLIC_HEALTH_URL="${PUBLIC_HEALTH_URL:-https://app.tax.example/health/ready}"
EVIDENCE_DIR="${EVIDENCE_DIR:?EVIDENCE_DIR is required}"
SOAK_SECONDS="${LIMITED_SOAK_SECONDS:-1800}"
SMOKE_MODE="${LIMITED_CAPACITY_SMOKE:-false}"

if ! [[ "$RELEASE_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || \
  ! [[ "$COMMIT_SHA" =~ ^[a-f0-9]{40}$ ]] || \
  ! [[ "$SOAK_SECONDS" =~ ^[0-9]+$ ]]; then
  echo LIMITED_CAPACITY_INPUT_INVALID >&2
  exit 1
fi
if [ "$SMOKE_MODE" = "true" ]; then
  if [ "$SOAK_SECONDS" -lt 1 ] || [ "$SOAK_SECONDS" -gt 30 ]; then
    echo LIMITED_CAPACITY_SMOKE_SOAK_INVALID >&2
    exit 1
  fi
else
  if ! [[ "$BACKEND_IMAGE" =~ ^[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$ ]] \
    || [ "$SOAK_SECONDS" -ne 1800 ] || ! [[ "$PUBLIC_HEALTH_URL" =~ ^https:// ]]; then
    echo LIMITED_CAPACITY_PRODUCTION_INPUT_INVALID >&2
    exit 1
  fi
fi

run_sudo() {
  if [ -n "$SUDO" ]; then
    # shellcheck disable=SC2086
    $SUDO "$@"
  else
    "$@"
  fi
}

run_docker() {
  if [ -n "$SUDO" ]; then
    # shellcheck disable=SC2086
    $SUDO --preserve-env="$DOCKER_PRESERVE_ENV" $DOCKER "$@"
  else
    "$DOCKER" "$@"
  fi
}

run_curl() {
  # CURL may intentionally be a wrapper in smoke tests.
  # shellcheck disable=SC2086
  $CURL "$@"
}

random_secret() {
  node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64url'))"
}

random_password() {
  printf 'Zl9%s' "$(random_secret)"
}

free_port() {
  python3 - <<'PY'
import socket
s=socket.socket(); s.bind(('127.0.0.1',0)); print(s.getsockname()[1]); s.close()
PY
}

run_sudo test -s "$DEPLOYED_MANIFEST"
deployed_tag="$(run_sudo sed -n 's/^RELEASE_TAG=//p' "$DEPLOYED_MANIFEST")"
deployed_sha="$(run_sudo sed -n 's/^GIT_SHA=//p' "$DEPLOYED_MANIFEST")"
deployed_backend="$(run_sudo sed -n 's/^BACKEND_IMAGE=//p' "$DEPLOYED_MANIFEST")"
if [ "$deployed_tag" != "$RELEASE_TAG" ] || [ "$deployed_sha" != "$COMMIT_SHA" ] \
  || [ "$deployed_backend" != "$BACKEND_IMAGE" ]; then
  echo LIMITED_CAPACITY_DEPLOYED_RELEASE_MISMATCH >&2
  exit 1
fi

run_docker image inspect "$BACKEND_IMAGE" >/dev/null
backend_digest="${BACKEND_IMAGE##*@}"
if [ "$SMOKE_MODE" = "true" ]; then
  backend_digest="$(run_docker image inspect --format '{{.Id}}' "$BACKEND_IMAGE")"
fi
if ! [[ "$backend_digest" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  echo LIMITED_CAPACITY_BACKEND_DIGEST_INVALID >&2
  exit 1
fi

run_key="${VALIDATION_RUN_KEY:-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}-$$}"
if ! [[ "$run_key" =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo LIMITED_CAPACITY_RUN_KEY_INVALID >&2
  exit 1
fi
project="zlv-limited-$run_key"
if [ "${#project}" -gt 63 ]; then
  echo LIMITED_CAPACITY_PROJECT_INVALID >&2
  exit 1
fi

runtime_dir="$(mktemp -d "${TMPDIR:-/tmp}/zhangling-limited-capacity.XXXXXX")"
chmod 0700 "$runtime_dir"
umask 077
export COMPOSE_PROJECT_NAME="$project"
export APP_PORT="127.0.0.1:$(free_port)"
export POSTGRES_PORT="127.0.0.1:$(free_port)"
export FRONTEND_PORT="127.0.0.1:$(free_port)"
APP_URL="http://$APP_PORT"
export BACKUP_HOST_PATH="$runtime_dir/backups"
export WAL_ARCHIVE_HOST_PATH="$runtime_dir/wal-archive"
export POSTGRES_DB="zhangling_limited_validation"
export POSTGRES_USER="zhangling_limited_validation"
export POSTGRES_PASSWORD="$(random_secret)"
export BACKEND_IMAGE
export STORAGE_DRIVER=postgres
export NODE_ENV=test
export ZHANGLING_DEPLOYMENT_TARGET=local-capacity
export PRODUCTION_READINESS_REQUIRED=true
export EXTERNAL_CAPABILITY_POLICY=deferred
export PRODUCTION_CAPACITY_PROFILE=limited_2vcpu
export HTTP_ADMISSION_TOTAL_ACTIVE=10
export HTTP_ADMISSION_STANDARD_ACTIVE=8
export HTTP_ADMISSION_QUEUE_MAX=20
export HTTP_ADMISSION_QUEUE_TIMEOUT_MS=3000
export HTTP_ADMISSION_RETRY_AFTER_SECONDS=5
export LAUNCH_MAX_ORGANIZATIONS=5
export LAUNCH_MAX_CUSTOMER_ACCOUNTS_PER_ORG=100
export LAUNCH_MAX_FINANCE_USERS_PER_ORG=5
export T77_SECRET_CONTAINER_GID=30000
export REAL_ATTACHMENT_UPLOAD_ENABLED=false
export CAPACITY_SYNTHETIC_VALIDATION=true
export CAPACITY_SYNTHETIC_TOKEN="$(random_secret)"
export ENCRYPTION_KEY="$(random_secret)"
export TOKEN_SECRET="$(random_secret)"
export BACKUP_ENCRYPTION_KEY="$(random_secret)"
export CUSTOMER_INITIAL_PASSWORD="$(random_secret)"
export SERVICE_INITIAL_PASSWORD="$(random_secret)"
export ADMIN_INITIAL_PASSWORD="$(random_secret)"
export PLATFORM_ADMIN_USERNAME=zhanglingai
export PLATFORM_ADMIN_INITIAL_PASSWORD="$(random_secret)"
export SELF_HOSTED_ADMIN_INITIAL_PASSWORD="$(random_secret)"
export SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD="$(random_secret)"
export CAPACITY_ADMIN_PASSWORD="$(random_password)"
export CAPACITY_CUSTOMER_PASSWORD="$(random_password)"
export MFA_ENFORCEMENT_REQUIRED=false
export TRUSTED_WEB_ORIGINS=https://validation.invalid
export MODEL_PROVIDER=disabled
export MODEL_GATEWAY_ENABLED=false
export DEEPSEEK_API_KEY=""
export OCR_PROVIDER=disabled
export OCR_ENDPOINT=""
export OCR_API_KEY=""
export OCR_PROVIDER_PRODUCTION_VALIDATED=false
export OCR_PROVIDER_VALIDATION_EVIDENCE_ID=""
export ATTACHMENT_STORAGE_PROVIDER=local_filesystem
export OBJECT_STORAGE_ENDPOINT=""
export OBJECT_STORAGE_BUCKET=""
export OBJECT_STORAGE_REGION=""
export OBJECT_STORAGE_CREDENTIAL_REF=""
export OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED=false
export OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID=""
export WECOM_CALLBACK_TOKEN=""
export WECOM_CALLBACK_ENCODING_AES_KEY=""
export WECOM_CORP_TENANT_MAP=""
export WECOM_GROUP_COMPANY_MAP=""
export FEISHU_VERIFICATION_TOKEN=""
export FEISHU_ENCRYPT_KEY=""
export DINGTALK_CALLBACK_SECRET=""
export ENTERPRISE_MESSAGING_PROVIDER_PRODUCTION_VALIDATED=false
export ENTERPRISE_MESSAGING_PROVIDER_VALIDATION_EVIDENCE_ID=""
export ALERT_PROVIDER=disabled
export ALERT_WEBHOOK_URL=""
export ALERT_PROVIDER_PRODUCTION_VALIDATED=false
export ALERT_PROVIDER_VALIDATION_EVIDENCE_ID=""
export CENTRAL_LOGGING_PROVIDER=disabled
export CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED=false
export CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID=""
export API_EXECUTION_ENABLED=false
export PROVIDER_EXECUTION_ENV=sandbox
export AUDIT_RETENTION_DAYS=2555
export LOG_RETENTION_DAYS=90
export SECRET_ROTATION_DAYS=90
export BACKUP_MIN_FREE_BYTES=1
export DOCKER_LOGGING_DRIVER=local
export COMPOSE_BAKE=false

compose() {
  run_docker compose -p "$project" -f "$REPO_ROOT/apps/backend/docker-compose.yml" "$@"
}

cleaned=false
cleanup() {
  exit_code=$?
  set +e
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  run_docker run --rm -v "$runtime_dir:/runtime" alpine:3.22 chmod -R a+rwX /runtime >/dev/null 2>&1 || true
  rm -rf "$runtime_dir" >/dev/null 2>&1 || run_sudo rm -rf "$runtime_dir" >/dev/null 2>&1 || true
  exit "$exit_code"
}
trap cleanup EXIT INT TERM

check_public_readiness() {
  [ "$SMOKE_MODE" = "true" ] && return 0
  run_curl --fail --silent --show-error --max-time 15 --retry 2 "$PUBLIC_HEALTH_URL" >/dev/null
}

assert_project_clean() {
  test -z "$(run_docker ps -aq --filter "label=com.docker.compose.project=$project")"
  test -z "$(run_docker volume ls -q --filter "label=com.docker.compose.project=$project")"
  test -z "$(run_docker network ls -q --filter "label=com.docker.compose.project=$project")"
}

check_public_readiness
mkdir -p "$BACKUP_HOST_PATH" "$WAL_ARCHIVE_HOST_PATH"
compose down -v --remove-orphans >/dev/null 2>&1 || true
compose up -d --no-build postgres app
run_curl --retry 60 --retry-delay 1 --retry-connrefused --retry-all-errors \
  --fail --silent "$APP_URL/health/ready" | grep -q '"status":"ready"'

compose exec -T app sh -lc '
  test "$PRODUCTION_CAPACITY_PROFILE" = limited_2vcpu
  test "$HTTP_ADMISSION_TOTAL_ACTIVE" = 10
  test "$HTTP_ADMISSION_STANDARD_ACTIVE" = 8
  test "$HTTP_ADMISSION_QUEUE_MAX" = 20
  test "$HTTP_ADMISSION_QUEUE_TIMEOUT_MS" = 3000
  test "$HTTP_ADMISSION_RETRY_AFTER_SECONDS" = 5
  test "$MODEL_PROVIDER" = disabled
  test "$MODEL_GATEWAY_ENABLED" = false
  test "$OCR_PROVIDER" = disabled
  test "$REAL_ATTACHMENT_UPLOAD_ENABLED" = false
  test "$API_EXECUTION_ENABLED" = false
'

compose exec -T \
  -e SELF_HOSTED_TENANT_ID=tenant_capacity \
  -e SELF_HOSTED_TENANT_NAME=容量验收机构 \
  -e SELF_HOSTED_ENTERPRISE_ID=enterprise_capacity \
  -e SELF_HOSTED_ENTERPRISE_NAME=容量验收客户 \
  -e SELF_HOSTED_ADMIN_USERNAME=capacity_admin \
  -e SELF_HOSTED_ADMIN_INITIAL_PASSWORD \
  -e SELF_HOSTED_CUSTOMER_USERNAME=capacity_customer \
  -e SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD \
  app sh -lc 'cd apps/backend && node --run init:self-hosted' >/dev/null

LOGIN_CAPTCHA_HELPER="$REPO_ROOT/apps/backend/tests/helpers/login-captcha.js" \
APP_URL="$APP_URL" node --input-type=module >"$runtime_dir/session.json" <<'NODE'
import { pathToFileURL } from 'node:url';
const { withLoginCaptcha } = await import(pathToFileURL(process.env.LOGIN_CAPTCHA_HELPER).href);
const baseUrl = process.env.APP_URL;
async function login(username, password, nextPassword) {
  const credentials = await withLoginCaptcha(baseUrl, { username, password });
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials)
  });
  if (!response.ok) throw new Error(`LIMITED_CAPACITY_LOGIN_${response.status}`);
  const payload = await response.json();
  const changed = await fetch(`${baseUrl}/api/auth/change-password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${payload.user.token}` },
    body: JSON.stringify({ newPassword: nextPassword, confirmPassword: nextPassword })
  });
  if (!changed.ok) throw new Error(`LIMITED_CAPACITY_PASSWORD_${changed.status}`);
  return (await changed.json()).user.token;
}
const adminToken = await login('capacity_admin', process.env.SELF_HOSTED_ADMIN_INITIAL_PASSWORD, process.env.CAPACITY_ADMIN_PASSWORD);
const customerToken = await login('capacity_customer', process.env.SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD, process.env.CAPACITY_CUSTOMER_PASSWORD);
process.stdout.write(JSON.stringify({ adminToken, customerToken }));
NODE

admin_token="$(node -e "const v=require(process.argv[1]);process.stdout.write(v.adminToken)" "$runtime_dir/session.json")"

LIMITED_CAPACITY_BASE_URL="$APP_URL" \
CAPACITY_AUTH_TOKEN="$admin_token" \
CAPACITY_SYNTHETIC_TOKEN="$CAPACITY_SYNTHETIC_TOKEN" \
LIMITED_SOAK_SECONDS="$SOAK_SECONDS" \
LIMITED_CAPACITY_RUNNER_OUTPUT="$runtime_dir/runtime.json" \
  node "$SCRIPT_ROOT/limited-capacity-runner.mjs"

compose exec -T \
  -e CAPACITY_USER_COUNT=10 \
  -e CAPACITY_ORGANIZATION_ID=tenant_capacity \
  -e CAPACITY_ENTERPRISE_ID=enterprise_capacity \
  app node apps/backend/scripts/seed-capacity-identities.mjs \
  >"$runtime_dir/capacity-identities.json"

CAPACITY_AUTH_TOKEN="$admin_token" node "$SCRIPT_ROOT/capacity-runner.mjs" \
  --base-url="$APP_URL" \
  --scenario=consultation \
  --concurrency=10 \
  --requests-per-user=1 \
  --allow-write-scenario \
  --run-id=limited-write-10 \
  --session-prefix=capacity_session_ \
  --tokens-file="$runtime_dir/capacity-identities.json" \
  --min-success-rate=99.5 \
  --max-p95-ms=2000 \
  --output="$runtime_dir/consultation.json" >/dev/null

compose exec -T \
  -e CAPACITY_VERIFY_KIND=consultation \
  -e CAPACITY_EXPECTED_WRITES=10 \
  -e CAPACITY_RUN_ID=limited-write-10 \
  -e CAPACITY_ORGANIZATION_ID=tenant_capacity \
  -e CAPACITY_ENTERPRISE_ID=enterprise_capacity \
  app node apps/backend/scripts/verify-capacity-integrity.mjs \
  >"$runtime_dir/integrity.json"

compose exec -T \
  -e CAPACITY_APPROVAL_ID=limited_approval_race \
  -e CAPACITY_ORGANIZATION_ID=tenant_capacity \
  -e CAPACITY_ENTERPRISE_ID=enterprise_capacity \
  app node apps/backend/scripts/seed-capacity-approval.mjs >/dev/null

CAPACITY_AUTH_TOKEN="$admin_token" node "$SCRIPT_ROOT/approval-race-runner.mjs" \
  --base-url="$APP_URL" \
  --approval-id=limited_approval_race \
  --version=1 \
  --concurrency=10 \
  --output="$runtime_dir/approval-race.json" >/dev/null

compose exec -T \
  -e CAPACITY_VERIFY_KIND=approval \
  -e CAPACITY_APPROVAL_ID=limited_approval_race \
  -e CAPACITY_APPROVAL_CONCURRENCY=10 \
  -e CAPACITY_APPROVAL_SUCCESSES=1 \
  -e CAPACITY_APPROVAL_CONFLICTS=9 \
  -e CAPACITY_APPROVAL_UNEXPECTED=0 \
  -e CAPACITY_ORGANIZATION_ID=tenant_capacity \
  app node apps/backend/scripts/verify-capacity-integrity.mjs \
  >"$runtime_dir/approval-integrity.json"

node --input-type=module - "$runtime_dir" "$RELEASE_TAG" "$COMMIT_SHA" "$backend_digest" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
const [dir, releaseTag, commitSha, backendImageDigest] = process.argv.slice(2);
const read = (name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const runtime = read('runtime.json');
const integrity = read('integrity.json');
const approval = read('approval-race.json');
const approvalIntegrity = read('approval-integrity.json');
if (integrity.evaluation?.passed !== true || approvalIntegrity.evaluation?.passed !== true) {
  throw new Error('LIMITED_CAPACITY_INTEGRITY_FAILED');
}
const raw = {
  releaseTag,
  commitSha,
  backendImageDigest,
  productionDatabaseConnected: false,
  realDataUsed: false,
  providersDisabled: true,
  ...runtime,
  integrity: {
    duplicateWrites: Number(integrity.duplicates),
    lostWrites: Number(integrity.expected) - Number(integrity.matched),
    scopeViolations: Number(integrity.scopeViolations)
  },
  approvalWinners: Number(approval.successes)
};
fs.writeFileSync(path.join(dir, 'raw.json'), `${JSON.stringify(raw)}\n`, { mode: 0o600 });
NODE

run_curl --fail --silent "$APP_URL/health/ready" | grep -q '"status":"ready"'
compose down -v --remove-orphans >/dev/null
assert_project_clean
cleaned=true
check_public_readiness

run_sudo install -d -m 0700 "$EVIDENCE_DIR"
if [ "$SMOKE_MODE" = "true" ]; then
  run_sudo install -m 0600 "$runtime_dir/raw.json" "$EVIDENCE_DIR/limited-capacity-smoke-raw.json"
  echo LIMITED_PRODUCTION_CAPACITY_ORCHESTRATION_SMOKE_OK
else
  raw_copy="$runtime_dir/raw-copy.json"
  cp "$runtime_dir/raw.json" "$raw_copy"
  LIMITED_CAPACITY_RAW_INPUT="$raw_copy" \
  LIMITED_CAPACITY_EVIDENCE_OUTPUT="$runtime_dir/evidence.json" \
    bash "$0" >/dev/null
  run_sudo install -m 0600 -o "$(id -u)" -g "$(id -g)" "$runtime_dir/evidence.json" \
    "$EVIDENCE_DIR/production-limited-capacity-latest.json"
  echo LIMITED_PRODUCTION_CAPACITY_VALIDATION_OK
fi
