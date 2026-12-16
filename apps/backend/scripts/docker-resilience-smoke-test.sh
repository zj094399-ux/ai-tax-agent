#!/bin/sh
set -eu

PROJECT="${COMPOSE_PROJECT_NAME:-zhangling-resilience-smoke}"
APP_URL="${APP_URL:-http://127.0.0.1:3134}"
RESILIENCE_RUNTIME_ROOT="${RESILIENCE_RUNTIME_ROOT:-$(mktemp -d)}"
CAPACITY_EVIDENCE_DIR="${CAPACITY_EVIDENCE_DIR:-$RESILIENCE_RUNTIME_ROOT/evidence}"

case "$APP_URL" in
  http://127.0.0.1:*|http://localhost:*) ;;
  *) echo "RESILIENCE_TARGET_MUST_BE_LOCAL" >&2; exit 2 ;;
esac

random_secret() {
  node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
}

random_password() {
  printf 'Capacity1-%s' "$(random_secret)"
}

export COMPOSE_PROJECT_NAME="$PROJECT"
export APP_PORT="${APP_PORT:-127.0.0.1:3134}"
export FRONTEND_PORT="${FRONTEND_PORT:-127.0.0.1:3135}"
export POSTGRES_PORT="${POSTGRES_PORT:-127.0.0.1:55435}"
export POSTGRES_DB="${POSTGRES_DB:-zhangling_resilience_smoke}"
export POSTGRES_USER="${POSTGRES_USER:-zhangling_resilience_smoke}"
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-$(random_secret)}"
export STORAGE_DRIVER=postgres
export NODE_ENV=test
export ZHANGLING_DEPLOYMENT_TARGET=local-capacity
export PRODUCTION_READINESS_REQUIRED=false
export MFA_ENFORCEMENT_REQUIRED=false
export ENCRYPTION_KEY="${ENCRYPTION_KEY:-$(random_secret)}"
export BACKUP_ENCRYPTION_KEY="${BACKUP_ENCRYPTION_KEY:-$(random_secret)}"
export BACKUP_HOST_PATH="${BACKUP_HOST_PATH:-$RESILIENCE_RUNTIME_ROOT/backups}"
export WAL_ARCHIVE_HOST_PATH="${WAL_ARCHIVE_HOST_PATH:-$RESILIENCE_RUNTIME_ROOT/wal-archive}"
export TOKEN_SECRET="${TOKEN_SECRET:-$(random_secret)}"
export CUSTOMER_INITIAL_PASSWORD="${CUSTOMER_INITIAL_PASSWORD:-$(random_password)}"
export SERVICE_INITIAL_PASSWORD="${SERVICE_INITIAL_PASSWORD:-$(random_password)}"
export ADMIN_INITIAL_PASSWORD="${ADMIN_INITIAL_PASSWORD:-$(random_password)}"
export PLATFORM_ADMIN_USERNAME="${PLATFORM_ADMIN_USERNAME:-platform_admin_resilience}"
export PLATFORM_ADMIN_INITIAL_PASSWORD="${PLATFORM_ADMIN_INITIAL_PASSWORD:-$(random_password)}"
export DEEPSEEK_API_KEY="${DEEPSEEK_API_KEY:-$(random_secret)}"
export DEEPSEEK_BASE_URL="http://model-timeout:8080"
export MODEL_GATEWAY_TIMEOUT_MS=800
export MODEL_PROBE_TIMEOUT_MS=2000
export WECOM_CALLBACK_TOKEN=""
export WECOM_CALLBACK_ENCODING_AES_KEY=""
export WECOM_CORP_TENANT_MAP=""
export WECOM_GROUP_COMPANY_MAP=""
export SELF_HOSTED_ADMIN_INITIAL_PASSWORD="${SELF_HOSTED_ADMIN_INITIAL_PASSWORD:-$(random_password)}"
export SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD="${SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD:-$(random_password)}"
export CAPACITY_ADMIN_PASSWORD="${CAPACITY_ADMIN_PASSWORD:-$(random_password)}"
export CAPACITY_CUSTOMER_PASSWORD="${CAPACITY_CUSTOMER_PASSWORD:-$(random_password)}"
export TRUSTED_WEB_ORIGINS="http://127.0.0.1:3135"
export ALERT_WEBHOOK_URL="https://monitor.invalid/hooks/local-resilience"
export DOCKER_LOGGING_DRIVER=local
export AUDIT_RETENTION_DAYS=2555
export LOG_RETENTION_DAYS=90
export SECRET_ROTATION_DAYS=90
export BACKUP_MIN_FREE_BYTES=1
export COMPOSE_BAKE=false
export BACKEND_IMAGE="${BACKEND_IMAGE:-zhangling-ai:resilience}"

compose() {
  docker compose -f docker-compose.yml -f docker-compose.resilience.yml "$@"
}

clear_known_evidence() {
  for artifact in \
    100-login 500-login 1000-login model-timeout-business model-timeout-probe \
    app-restart postgres-restart postgres-network-interruption
  do
    rm -f "$CAPACITY_EVIDENCE_DIR/$artifact.json"
  done
}

cleanup() {
  exit_code=$?
  if [ "$exit_code" -ne 0 ]; then
    compose ps || true
    compose logs --no-color app postgres model-timeout || true
  fi
  compose unpause postgres >/dev/null 2>&1 || true
  compose down -v >/dev/null 2>&1 || true
  docker run --rm -v "$RESILIENCE_RUNTIME_ROOT:/runtime" alpine:3.22 \
    chmod -R a+rwX /runtime >/dev/null 2>&1 || true
  rm -rf "$RESILIENCE_RUNTIME_ROOT"
}
trap cleanup EXIT INT TERM

wait_ready() {
  started_at="$1"
  attempt=0
  while [ "$attempt" -lt 120 ]; do
    if curl --max-time 3 --fail --silent "$APP_URL/health/ready" | grep -q '"status":"ready"'; then
      echo "$(( $(date +%s) - started_at ))"
      return 0
    fi
    attempt="$((attempt + 1))"
    sleep 1
  done
  return 1
}

write_recovery_evidence() {
  name="$1"
  recovery_seconds="$2"
  outage_observed="$3"
  node --input-type=module - "$CAPACITY_EVIDENCE_DIR/$name.json" "$name" "$recovery_seconds" "$outage_observed" <<'NODE'
import fs from 'node:fs';
const [file, scenario, recoverySeconds, outageObserved] = process.argv.slice(2);
fs.writeFileSync(file, `${JSON.stringify({
  generatedAt: new Date().toISOString(),
  scenario,
  recoverySeconds: Number(recoverySeconds),
  faultInjected: true,
  outageObserved: outageObserved === 'true',
  postRecoveryReady: true,
  businessFactPreserved: true,
  evaluation: { passed: true, failures: [] }
}, null, 2)}\n`);
NODE
}

check_bootstrap() {
  token="$1"
  curl --max-time 10 --fail --silent \
    -H "authorization: Bearer $token" \
    "$APP_URL/api/bootstrap" | grep -q '"currentUser"'
}

business_fact_count() {
  task_id="$1"
  compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc \
    "SELECT COUNT(*) FROM tax_tasks WHERE id='$task_id'"
}

command -v docker >/dev/null 2>&1
command -v curl >/dev/null 2>&1
docker info >/dev/null
compose down -v >/dev/null 2>&1 || true
mkdir -p "$BACKUP_HOST_PATH" "$WAL_ARCHIVE_HOST_PATH" "$CAPACITY_EVIDENCE_DIR"
clear_known_evidence

if [ "${RESILIENCE_BUILD:-true}" = "true" ]; then
  docker build -f Dockerfile -t "$BACKEND_IMAGE" ../..
fi
compose up -d --no-build postgres model-timeout app
wait_ready "$(date +%s)" >/dev/null

compose exec -T \
  -e SELF_HOSTED_TENANT_ID=tenant_resilience \
  -e SELF_HOSTED_TENANT_NAME=恢复验收机构 \
  -e SELF_HOSTED_ENTERPRISE_ID=enterprise_resilience \
  -e SELF_HOSTED_ENTERPRISE_NAME=恢复验收客户 \
  -e SELF_HOSTED_ADMIN_USERNAME=resilience_admin \
  -e SELF_HOSTED_ADMIN_INITIAL_PASSWORD \
  -e SELF_HOSTED_CUSTOMER_USERNAME=resilience_customer \
  -e SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD \
  app sh -lc 'cd apps/backend && node --run init:self-hosted' >/dev/null

compose exec -T \
  -e CAPACITY_USER_COUNT=1000 \
  -e CAPACITY_ORGANIZATION_ID=tenant_resilience \
  -e CAPACITY_ENTERPRISE_ID=enterprise_resilience \
  -e CAPACITY_BASE_CUSTOMER_ID=user_tenant_resilience_customer \
  app node apps/backend/scripts/seed-capacity-identities.mjs \
  >"$RESILIENCE_RUNTIME_ROOT/capacity-identities.json"

for stage in 100 500 1000; do
  case "$stage" in
    100) minimum_success=99.9; maximum_p95=1500 ;;
    500) minimum_success=99.5; maximum_p95=2500 ;;
    1000) minimum_success=99.0; maximum_p95=4000 ;;
  esac
  CAPACITY_LOGIN_PASSWORD="$SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD" \
    node scripts/capacity-runner.mjs \
      --base-url="$APP_URL" \
      --scenario=login \
      --allow-auth-scenario \
      --username-prefix=capacity_customer_ \
      --concurrency="$stage" \
      --requests-per-user=1 \
      --min-success-rate="$minimum_success" \
      --max-p95-ms="$maximum_p95" \
      --output="$CAPACITY_EVIDENCE_DIR/${stage}-login.json"
done

node --input-type=module >"$RESILIENCE_RUNTIME_ROOT/session.json" <<'NODE'
import { withLoginCaptcha } from './tests/helpers/login-captcha.js';
const baseUrl = process.env.APP_URL || 'http://127.0.0.1:3134';
async function loginAndChangePassword(username, password, newPassword) {
  const credentials = await withLoginCaptcha(baseUrl, { username, password });
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials)
  });
  if (!response.ok) throw new Error(`resilience login failed for ${username}: ${response.status}`);
  const login = await response.json();
  const changed = await fetch(`${baseUrl}/api/auth/change-password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${login.user.token}` },
    body: JSON.stringify({ currentPassword: password, newPassword })
  });
  if (!changed.ok) throw new Error(`resilience password change failed for ${username}: ${changed.status}`);
  return (await changed.json()).user.token;
}
const adminToken = await loginAndChangePassword(
  'resilience_admin', process.env.SELF_HOSTED_ADMIN_INITIAL_PASSWORD, process.env.CAPACITY_ADMIN_PASSWORD
);
const customerToken = await loginAndChangePassword(
  'resilience_customer', process.env.SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD, process.env.CAPACITY_CUSTOMER_PASSWORD
);
process.stdout.write(JSON.stringify({ adminToken, customerToken }));
NODE

admin_token="$(node -e "const f=require('fs');process.stdout.write(JSON.parse(f.readFileSync(process.argv[1])).adminToken)" "$RESILIENCE_RUNTIME_ROOT/session.json")"
customer_token="$(node -e "const f=require('fs');process.stdout.write(JSON.parse(f.readFileSync(process.argv[1])).customerToken)" "$RESILIENCE_RUNTIME_ROOT/session.json")"
check_bootstrap "$admin_token"

APP_URL="$APP_URL" CUSTOMER_TOKEN="$customer_token" \
  node --input-type=module >"$CAPACITY_EVIDENCE_DIR/model-timeout-business.json" <<'NODE'
const startedAt = Date.now();
const response = await fetch(`${process.env.APP_URL}/api/chat/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.CUSTOMER_TOKEN}` },
  body: JSON.stringify({ message: '我要开票，恢复演练合成事项' }),
  signal: AbortSignal.timeout(5000)
});
const body = await response.json();
const elapsedMs = Date.now() - startedAt;
const unsafeSuccess = /AI已完成|自动开票完成|已正式开票/.test(String(body.response || ''));
const failures = [];
if (!response.ok || body.ok !== true || !body.taskId) failures.push('BUSINESS_FALLBACK_FAILED');
if (elapsedMs > 5000) failures.push('BUSINESS_FALLBACK_TOO_SLOW');
if (unsafeSuccess) failures.push('MISLEADING_AI_SUCCESS');
process.stdout.write(`${JSON.stringify({
  generatedAt: new Date().toISOString(),
  scenario: 'model-timeout-business-fallback',
  elapsedMs,
  status: response.status,
  taskId: body.taskId || null,
  response: body.response || '',
  evaluation: { passed: failures.length === 0, failures }
}, null, 2)}\n`);
if (failures.length) process.exitCode = 1;
NODE

compose exec -T app node --input-type=module - <<'NODE' >"$CAPACITY_EVIDENCE_DIR/model-timeout-probe.json"
import { probeModelGateway } from './apps/backend/server/model-gateway/index.js';
const result = await probeModelGateway();
const failures = result.error === 'MODEL_PROVIDER_TIMEOUT' ? [] : ['MODEL_TIMEOUT_NOT_OBSERVED'];
process.stdout.write(`${JSON.stringify({
  generatedAt: new Date().toISOString(),
  scenario: 'model-timeout-probe',
  result,
  evaluation: { passed: failures.length === 0, failures }
}, null, 2)}\n`);
if (failures.length) process.exitCode = 1;
NODE

recovery_task_id="$(node -e "const f=require('fs');process.stdout.write(JSON.parse(f.readFileSync(process.argv[1])).taskId)" "$CAPACITY_EVIDENCE_DIR/model-timeout-business.json")"
[ "$(business_fact_count "$recovery_task_id")" = "1" ]

started_at="$(date +%s)"
compose restart app >/dev/null
app_recovery_seconds="$(wait_ready "$started_at")"
check_bootstrap "$admin_token"
[ "$(business_fact_count "$recovery_task_id")" = "1" ]
write_recovery_evidence app-restart "$app_recovery_seconds" false

started_at="$(date +%s)"
compose restart postgres >/dev/null
postgres_recovery_seconds="$(wait_ready "$started_at")"
check_bootstrap "$admin_token"
[ "$(business_fact_count "$recovery_task_id")" = "1" ]
write_recovery_evidence postgres-restart "$postgres_recovery_seconds" false

compose pause postgres >/dev/null
outage_observed=false
if ! curl --max-time 3 --fail --silent "$APP_URL/health/ready" >/dev/null; then
  outage_observed=true
fi
started_at="$(date +%s)"
compose unpause postgres >/dev/null
network_recovery_seconds="$(wait_ready "$started_at")"
[ "$outage_observed" = "true" ]
check_bootstrap "$admin_token"
[ "$(business_fact_count "$recovery_task_id")" = "1" ]
write_recovery_evidence postgres-network-interruption "$network_recovery_seconds" "$outage_observed"

echo "Resilience smoke passed: captcha login load, model timeout fallback, app restart, PostgreSQL restart and network recovery."
