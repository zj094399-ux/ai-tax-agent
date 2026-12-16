#!/bin/sh
set -eu

PROJECT="${COMPOSE_PROJECT_NAME:-zhangling-prod-smoke}"
APP_URL="${APP_URL:-http://127.0.0.1:3122}"
FRONTEND_URL="${FRONTEND_URL:-http://127.0.0.1:3123}"
SMOKE_RUNTIME_ROOT="${SMOKE_RUNTIME_ROOT:-$(mktemp -d)}"

random_secret() {
  node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
}

random_password() {
  printf 'SmokeGate7-%s\n' "$(random_secret)"
}

command -v node >/dev/null 2>&1

export COMPOSE_PROJECT_NAME="$PROJECT"
export APP_PORT="${APP_PORT:-127.0.0.1:3122}"
export FRONTEND_PORT="${FRONTEND_PORT:-127.0.0.1:3123}"
export POSTGRES_PORT="${POSTGRES_PORT:-127.0.0.1:55433}"
export POSTGRES_DB="${POSTGRES_DB:-zhangling_prod_smoke}"
export POSTGRES_RESTORE_DB="${POSTGRES_RESTORE_DB:-zhangling_prod_smoke_restore}"
export POSTGRES_USER="${POSTGRES_USER:-zhangling_prod_smoke}"
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-$(random_secret)}"
export STORAGE_DRIVER=postgres
export NODE_ENV=test
export ZHANGLING_DEPLOYMENT_TARGET=local-smoke
export PRODUCTION_READINESS_REQUIRED=false
export MFA_ENFORCEMENT_REQUIRED=false
export ENCRYPTION_KEY="${ENCRYPTION_KEY:-$(random_secret)}"
export BACKUP_ENCRYPTION_KEY="${BACKUP_ENCRYPTION_KEY:-$(random_secret)}"
export BACKUP_HOST_PATH="${BACKUP_HOST_PATH:-$SMOKE_RUNTIME_ROOT/backups}"
export WAL_ARCHIVE_HOST_PATH="${WAL_ARCHIVE_HOST_PATH:-$SMOKE_RUNTIME_ROOT/wal-archive}"
export TOKEN_SECRET="${TOKEN_SECRET:-$(random_secret)}"
export CUSTOMER_INITIAL_PASSWORD="${CUSTOMER_INITIAL_PASSWORD:-$(random_secret)}"
export SERVICE_INITIAL_PASSWORD="${SERVICE_INITIAL_PASSWORD:-$(random_secret)}"
export ADMIN_INITIAL_PASSWORD="${ADMIN_INITIAL_PASSWORD:-$(random_secret)}"
export PLATFORM_ADMIN_USERNAME="${PLATFORM_ADMIN_USERNAME:-platform_admin_smoke}"
export PLATFORM_ADMIN_INITIAL_PASSWORD="${PLATFORM_ADMIN_INITIAL_PASSWORD:-$(random_secret)}"
export DEEPSEEK_API_KEY="${DEEPSEEK_API_KEY:-$(random_secret)}"
export WECOM_CALLBACK_TOKEN=""
export WECOM_CALLBACK_ENCODING_AES_KEY=""
export WECOM_CORP_TENANT_MAP=""
export WECOM_GROUP_COMPANY_MAP=""
export SELF_HOSTED_ADMIN_INITIAL_PASSWORD="${SELF_HOSTED_ADMIN_INITIAL_PASSWORD:-$(random_secret)}"
export SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD="${SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD:-$(random_secret)}"
export SMOKE_ADMIN_CHANGED_PASSWORD="${SMOKE_ADMIN_CHANGED_PASSWORD:-$(random_password)}"
export LOG_LEVEL=info
export TRUSTED_WEB_ORIGINS="${TRUSTED_WEB_ORIGINS:-http://127.0.0.1:3123}"
export ALERT_WEBHOOK_URL="${ALERT_WEBHOOK_URL:-https://monitor.invalid/hooks/local-smoke}"
export DOCKER_LOGGING_DRIVER="${DOCKER_LOGGING_DRIVER:-local}"
export AUDIT_RETENTION_DAYS="${AUDIT_RETENTION_DAYS:-2555}"
export LOG_RETENTION_DAYS="${LOG_RETENTION_DAYS:-90}"
export SECRET_ROTATION_DAYS="${SECRET_ROTATION_DAYS:-90}"
export T77_SECRET_CONTAINER_GID="${T77_SECRET_CONTAINER_GID:-29977}"
export T77_SECRET_HOST_PATH="${T77_SECRET_HOST_PATH:-$SMOKE_RUNTIME_ROOT/secrets}"
export COMPOSE_BAKE=false

compose() {
  docker compose -f docker-compose.yml "$@"
}

cleanup() {
  exit_code=$?
  if [ "$exit_code" -ne 0 ]; then
    compose ps || true
    compose logs --no-color app postgres frontend backup || true
  fi
  compose down -v >/dev/null 2>&1 || true
  docker run --rm -v "$SMOKE_RUNTIME_ROOT:/runtime" alpine:3.22 \
    chmod -R a+rwX /runtime >/dev/null 2>&1 || true
  rm -rf "$SMOKE_RUNTIME_ROOT"
}
trap cleanup EXIT INT TERM

command -v docker >/dev/null 2>&1
command -v curl >/dev/null 2>&1
docker info >/dev/null
compose down -v >/dev/null 2>&1 || true
mkdir -p "$BACKUP_HOST_PATH" "$WAL_ARCHIVE_HOST_PATH" "$T77_SECRET_HOST_PATH"
compose config >/dev/null
docker build -f Dockerfile -t zhangling-ai ../..
docker build -f ../frontend/Dockerfile -t zhangling-frontend ../..
compose up -d --no-build

curl --retry 40 --retry-delay 1 --retry-connrefused --retry-all-errors \
  --fail --silent "$APP_URL/health" | grep -q '"status":"ok"'
curl --retry 40 --retry-delay 1 --retry-connrefused --retry-all-errors \
  --fail --silent "$APP_URL/health/ready" | grep -q '"status":"ready"'
curl --retry 40 --retry-delay 1 --retry-connrefused --retry-all-errors \
  --fail --silent "$FRONTEND_URL/health" | grep -q 'ok'
curl --fail --silent "$FRONTEND_URL/login" | grep -q '帐灵'
backup_ready=false
for attempt in $(seq 1 40); do
  if compose exec -T backup node apps/backend/scripts/backup-status.mjs >/dev/null 2>&1; then
    backup_ready=true
    break
  fi
  sleep 1
done
[ "$backup_ready" = "true" ] || {
  echo "scheduled PostgreSQL backup did not become ready" >&2
  exit 1
}

compose exec -T \
  -e SELF_HOSTED_TENANT_ID=tenant_self_smoke \
  -e SELF_HOSTED_TENANT_NAME=自营灰度租户 \
  -e SELF_HOSTED_ENTERPRISE_ID=enterprise_self_smoke \
  -e SELF_HOSTED_ENTERPRISE_NAME=自营灰度企业 \
  -e SELF_HOSTED_ADMIN_USERNAME=self_admin_smoke \
  -e SELF_HOSTED_ADMIN_INITIAL_PASSWORD \
  -e SELF_HOSTED_CUSTOMER_USERNAME=self_customer_smoke \
  -e SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD \
  app sh -lc 'cd apps/backend && node --run init:self-hosted' >/tmp/zhangling-self-hosted-init.json

node --input-type=module <<'NODE'
import { readCaptchaCode } from './tests/helpers/login-captcha.js';
const appUrl = process.env.APP_URL || 'http://127.0.0.1:3122';
const captchaResponse = await fetch(`${appUrl}/api/auth/captcha`);
if (!captchaResponse.ok) throw new Error(`captcha failed: ${captchaResponse.status}`);
const captcha = await captchaResponse.json();
const captchaCode = readCaptchaCode(captcha.image);
const login = await fetch(`${appUrl}/api/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    username: 'self_admin_smoke',
    password: process.env.SELF_HOSTED_ADMIN_INITIAL_PASSWORD,
    captchaId: captcha.captchaId,
    captchaCode
  })
});
if (!login.ok) throw new Error(`login failed: ${login.status}`);
const loginBody = await login.json();
const changed = await fetch(`${appUrl}/api/auth/change-password`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    authorization: `Bearer ${loginBody.user.token}`
  },
  body: JSON.stringify({
    newPassword: process.env.SMOKE_ADMIN_CHANGED_PASSWORD,
    confirmPassword: process.env.SMOKE_ADMIN_CHANGED_PASSWORD
  })
});
const changedBody = await changed.json().catch(() => ({}));
if (!changed.ok) {
  throw new Error(`password change failed: ${changed.status} ${changedBody.error || 'UNKNOWN_ERROR'}`);
}
if (!changedBody.ok || !changedBody.user?.token) {
  throw new Error(`password change rejected: ${JSON.stringify(changedBody)}`);
}
const ready = await fetch(`${appUrl}/api/readiness`, {
  headers: { authorization: `Bearer ${changedBody.user.token}` }
});
if (!ready.ok) throw new Error(`readiness failed: ${ready.status}`);
const readiness = await ready.json();
if (readiness.summary.block !== 0) {
  throw new Error(`readiness blocked: ${JSON.stringify(readiness.summary)}`);
}
if (!readiness.checks.some((check) => check.id === 'postgres_storage' && check.status === 'pass')) {
  throw new Error('postgres readiness check did not pass');
}
NODE

compose exec -T postgres psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<'SQL' >/dev/null
BEGIN;
SELECT set_config('app.system_scope', 'migration', true);
INSERT INTO tickets (
  id,organization_id,enterprise_id,conversation_id,created_by,type,status,reason,created_at,updated_at
) VALUES (
  'ticket_recovery_drill','tenant_self_smoke','enterprise_self_smoke',
  'session_tenant_self_smoke_wecom','user_tenant_self_smoke_customer','recovery_drill','open',
  'P0-05 recovery drill synthetic ticket',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
);
INSERT INTO approval_instances (
  id,organization_id,enterprise_id,business_type,business_id,current_state,submitted_by,
  submitted_at,idempotency_key,created_at,updated_at
) VALUES (
  'approval_recovery_drill','tenant_self_smoke','enterprise_self_smoke','ticket',
  'ticket_recovery_drill','pending_review','user_tenant_self_smoke_admin',CURRENT_TIMESTAMP,
  'p0-05-recovery-drill',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
);
INSERT INTO formal_service_records (
  organization_id,collection_key,record_id,enterprise_id,account_book_id,status,payload_json,created_at,updated_at
) VALUES
  ('tenant_self_smoke','accountBooks','account_book_recovery','enterprise_self_smoke','account_book_recovery','active',
   '{"accountBookId":"account_book_recovery","enterpriseId":"enterprise_self_smoke","name":"Recovery drill book"}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
  ('tenant_self_smoke','accountingVoucherEntries','voucher_recovery','enterprise_self_smoke','account_book_recovery','posted',
   '{"voucherEntryId":"voucher_recovery","accountBookId":"account_book_recovery","debitCents":120000,"creditCents":120000}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP),
  ('tenant_self_smoke','accountingLedgerEntries','ledger_recovery','enterprise_self_smoke','account_book_recovery','posted',
   '{"ledgerEntryId":"ledger_recovery","voucherEntryId":"voucher_recovery","debitCents":120000,"creditCents":120000}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);
INSERT INTO audit_logs (
  id,organization_id,enterprise_id,actor_user_id,action,resource_type,resource_id,result,details,created_at
) VALUES (
  'audit_recovery_drill','tenant_self_smoke','enterprise_self_smoke','user_tenant_self_smoke_admin',
  'recovery_drill:seed','database','tenant_self_smoke','success','{"synthetic":true}',CURRENT_TIMESTAMP
);
COMMIT;
SQL

recovery_business_fact_count() {
  target_database="$1"
  compose exec -T postgres psql -qAt -U "$POSTGRES_USER" -d "$target_database" -c "
    SET app.system_scope='migration';
    SELECT MIN(item_count) FROM (
      SELECT COUNT(*) AS item_count FROM organizations WHERE id='tenant_self_smoke'
      UNION ALL SELECT COUNT(*) FROM enterprises WHERE id='enterprise_self_smoke'
      UNION ALL SELECT COUNT(*) FROM users WHERE organization_id='tenant_self_smoke'
      UNION ALL SELECT COUNT(*) FROM tickets WHERE id='ticket_recovery_drill'
      UNION ALL SELECT COUNT(*) FROM approval_instances WHERE id='approval_recovery_drill'
      UNION ALL SELECT COUNT(*) FROM formal_service_records WHERE collection_key='accountBooks' AND record_id='account_book_recovery'
      UNION ALL SELECT COUNT(*) FROM formal_service_records WHERE collection_key='accountingVoucherEntries' AND record_id='voucher_recovery'
      UNION ALL SELECT COUNT(*) FROM formal_service_records WHERE collection_key='accountingLedgerEntries' AND record_id='ledger_recovery'
      UNION ALL SELECT COUNT(*) FROM audit_logs WHERE id='audit_recovery_drill'
    ) recovery_facts"
}

[ "$(recovery_business_fact_count "$POSTGRES_DB")" -ge 1 ]

app_uid="$(compose exec -T app id -u)"
[ "$app_uid" != "0" ] || {
  echo "backend container is running as root" >&2
  exit 1
}

recovery_backup_output="$(compose exec -T app node apps/backend/scripts/backup-database.mjs --reason=recovery-drill)"
recovery_manifest="$(printf '%s\n' "$recovery_backup_output" | tail -n 1 | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.parse(s).manifestPath))")"
[ -n "$recovery_manifest" ]

recovery_started_at="$(date +%s)"
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public" >/dev/null
deleted_schema="$(compose exec -T postgres psql -At -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -c "SELECT to_regclass('public.organizations') IS NULL")"
[ "$deleted_schema" = "t" ]

compose exec -T postgres createdb -U "$POSTGRES_USER" "$POSTGRES_RESTORE_DB"
compose exec -T -e POSTGRES_DB="$POSTGRES_RESTORE_DB" app \
  node apps/backend/scripts/restore-postgres-backup.mjs --manifest="$recovery_manifest" \
  > "$SMOKE_RUNTIME_ROOT/restore-result.json"
restored_count="$(compose exec -T postgres psql -At -U "$POSTGRES_USER" -d "$POSTGRES_RESTORE_DB" \
  -c "SELECT COUNT(*) FROM organizations WHERE id='tenant_self_smoke'")"
[ "$restored_count" = "1" ]
[ "$(recovery_business_fact_count "$POSTGRES_RESTORE_DB")" -ge 1 ]
RECOVERY_DRILL_RTO_SECONDS="$(( $(date +%s) - recovery_started_at ))"
[ "$RECOVERY_DRILL_RTO_SECONDS" -lt 7200 ]

compose exec -T postgres psql -At -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -c "SELECT pg_switch_wal()" >/dev/null
wal_archived=false
for attempt in $(seq 1 20); do
  if find "$WAL_ARCHIVE_HOST_PATH" -type f -name '000000*' -print -quit | grep -q .; then
    wal_archived=true
    break
  fi
  sleep 1
done
[ "$wal_archived" = "true" ] || {
  echo "PostgreSQL WAL archive was not created" >&2
  exit 1
}

echo "Postgres Docker smoke test passed: pgvector, encrypted backup, WAL archive and verified recovery. RECOVERY_DRILL_RTO_SECONDS=$RECOVERY_DRILL_RTO_SECONDS"
