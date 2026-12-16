#!/bin/sh
set -eu

PROJECT="${COMPOSE_PROJECT_NAME:-zhangling-capacity-smoke}"
APP_URL="${APP_URL:-http://127.0.0.1:3132}"
CAPACITY_RUNTIME_ROOT="${CAPACITY_RUNTIME_ROOT:-$(mktemp -d)}"
CAPACITY_EVIDENCE_DIR="${CAPACITY_EVIDENCE_DIR:-$CAPACITY_RUNTIME_ROOT/evidence}"
CAPACITY_WRITE_CONCURRENCY="${CAPACITY_WRITE_CONCURRENCY:-100}"
CAPACITY_WRITE_STAGES="${CAPACITY_WRITE_STAGES:-100 500 1000}"
CAPACITY_READ_STAGES="${CAPACITY_READ_STAGES:-100 500 1000}"
CAPACITY_READ_WARMUP_CONCURRENCY="${CAPACITY_READ_WARMUP_CONCURRENCY:-10}"
CAPACITY_SEED_USER_COUNT="${CAPACITY_SEED_USER_COUNT:-1000}"
CAPACITY_APPROVAL_CONCURRENCY="${CAPACITY_APPROVAL_CONCURRENCY:-100}"
CAPACITY_APPROVAL_ID="${CAPACITY_APPROVAL_ID:-capacity_approval_race}"
CAPACITY_SUMMARY_OUTPUT="${CAPACITY_SUMMARY_OUTPUT:-}"
CAPACITY_DIAGNOSTICS_OUTPUT="${CAPACITY_DIAGNOSTICS_OUTPUT:-}"
CAPACITY_STAGE_FILE="${CAPACITY_STAGE_FILE:-$CAPACITY_RUNTIME_ROOT/current-stage}"
app_sampler_pid=""
infrastructure_sampler_pid=""

random_secret() {
  node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
}

export COMPOSE_PROJECT_NAME="$PROJECT"
export APP_PORT="${APP_PORT:-127.0.0.1:3132}"
export FRONTEND_PORT="${FRONTEND_PORT:-127.0.0.1:3133}"
export POSTGRES_PORT="${POSTGRES_PORT:-127.0.0.1:55434}"
export POSTGRES_DB="${POSTGRES_DB:-zhangling_capacity_smoke}"
export POSTGRES_USER="${POSTGRES_USER:-zhangling_capacity_smoke}"
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-$(random_secret)}"
export STORAGE_DRIVER=postgres
export NODE_ENV=test
export ZHANGLING_DEPLOYMENT_TARGET=local-capacity
export PRODUCTION_READINESS_REQUIRED=false
export MFA_ENFORCEMENT_REQUIRED=false
export ENCRYPTION_KEY="${ENCRYPTION_KEY:-$(random_secret)}"
export BACKUP_ENCRYPTION_KEY="${BACKUP_ENCRYPTION_KEY:-$(random_secret)}"
export BACKUP_HOST_PATH="${BACKUP_HOST_PATH:-$CAPACITY_RUNTIME_ROOT/backups}"
export WAL_ARCHIVE_HOST_PATH="${WAL_ARCHIVE_HOST_PATH:-$CAPACITY_RUNTIME_ROOT/wal-archive}"
export TOKEN_SECRET="${TOKEN_SECRET:-$(random_secret)}"
export CUSTOMER_INITIAL_PASSWORD="${CUSTOMER_INITIAL_PASSWORD:-$(random_secret)}"
export SERVICE_INITIAL_PASSWORD="${SERVICE_INITIAL_PASSWORD:-$(random_secret)}"
export ADMIN_INITIAL_PASSWORD="${ADMIN_INITIAL_PASSWORD:-$(random_secret)}"
export PLATFORM_ADMIN_USERNAME="${PLATFORM_ADMIN_USERNAME:-platform_admin_capacity}"
export PLATFORM_ADMIN_INITIAL_PASSWORD="${PLATFORM_ADMIN_INITIAL_PASSWORD:-$(random_secret)}"
export DEEPSEEK_API_KEY="${DEEPSEEK_API_KEY:-$(random_secret)}"
export DEEPSEEK_BASE_URL="http://127.0.0.1:9"
export WECOM_CALLBACK_TOKEN=""
export WECOM_CALLBACK_ENCODING_AES_KEY=""
export WECOM_CORP_TENANT_MAP=""
export WECOM_GROUP_COMPANY_MAP=""
export SELF_HOSTED_ADMIN_INITIAL_PASSWORD="${SELF_HOSTED_ADMIN_INITIAL_PASSWORD:-$(random_secret)}"
export SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD="${SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD:-$(random_secret)}"
export CAPACITY_ADMIN_PASSWORD="${CAPACITY_ADMIN_PASSWORD:-$(random_secret)}"
export CAPACITY_CUSTOMER_PASSWORD="${CAPACITY_CUSTOMER_PASSWORD:-$(random_secret)}"
export TRUSTED_WEB_ORIGINS="http://127.0.0.1:3133"
export ALERT_WEBHOOK_URL="https://monitor.invalid/hooks/local-capacity"
export DOCKER_LOGGING_DRIVER=local
export AUDIT_RETENTION_DAYS=2555
export LOG_RETENTION_DAYS=90
export SECRET_ROTATION_DAYS=90
export BACKUP_MIN_FREE_BYTES=1
export COMPOSE_BAKE=false

compose() {
  docker compose -f docker-compose.yml "$@"
}

cleanup() {
  exit_code=$?
  stop_sampling
  failed_stage="$(cat "$CAPACITY_STAGE_FILE" 2>/dev/null || true)"
  if [ -n "$CAPACITY_DIAGNOSTICS_OUTPUT" ] && [ -d "$CAPACITY_EVIDENCE_DIR" ]; then
    validation_passed=false
    [ "$exit_code" -eq 0 ] && validation_passed=true
    [ "$exit_code" -eq 0 ] && failed_stage=none
    node scripts/summarize-production-capacity-diagnostics.mjs \
      --evidence-dir="$CAPACITY_EVIDENCE_DIR" \
      --output="$CAPACITY_DIAGNOSTICS_OUTPUT" \
      --release-tag="${CAPACITY_RELEASE_TAG:-v0.0.0}" \
      --backend-digest="${CAPACITY_BACKEND_DIGEST:-sha256:0000000000000000000000000000000000000000000000000000000000000000}" \
      --production-host="${CAPACITY_PRODUCTION_HOST:-false}" \
      --validation-passed="$validation_passed" \
      --failed-stage="${failed_stage:-none}" || true
  fi
  if [ "$exit_code" -ne 0 ]; then
    compose ps || true
    compose logs --no-color app postgres || true
  fi
  compose down -v >/dev/null 2>&1 || true
  docker run --rm -v "$CAPACITY_RUNTIME_ROOT:/runtime" alpine:3.22 \
    chmod -R a+rwX /runtime >/dev/null 2>&1 || true
  rm -rf "$CAPACITY_RUNTIME_ROOT"
  if [ -n "$CAPACITY_DIAGNOSTICS_OUTPUT" ] && [ -s "$CAPACITY_DIAGNOSTICS_OUTPUT" ]; then
    node scripts/summarize-production-capacity-diagnostics.mjs \
      --mark-cleaned="$CAPACITY_DIAGNOSTICS_OUTPUT" || true
  fi
  # temporaryResourcesCleaned becomes true only after the raw runtime directory is gone.
  if [ "$exit_code" -eq 0 ] && [ -n "$CAPACITY_SUMMARY_OUTPUT" ] && [ -s "$CAPACITY_SUMMARY_OUTPUT" ]; then
    node scripts/summarize-production-capacity-evidence.mjs \
      --mark-cleaned="$CAPACITY_SUMMARY_OUTPUT"
  fi
}
trap cleanup EXIT INT TERM

write_stage() {
  _capacity_stage_value="$1"
  case "$_capacity_stage_value" in
    initialization|seed-identities|approval-race) ;;
    100-*|500-*|1000-*)
      _capacity_stage_scenario="${_capacity_stage_value#*-}"
      case "$_capacity_stage_scenario" in
        bootstrap|tickets|approvals|accounting-books|consultation|upload) ;;
        *) echo 'CAPACITY_STAGE_INVALID' >&2; exit 1 ;;
      esac
      ;;
    *) echo 'CAPACITY_STAGE_INVALID' >&2; exit 1 ;;
  esac
  _capacity_stage_pending="$CAPACITY_STAGE_FILE.pending"
  printf '%s\n' "$_capacity_stage_value" >"$_capacity_stage_pending"
  mv -f "$_capacity_stage_pending" "$CAPACITY_STAGE_FILE"
}

stop_sampling() {
  touch "$CAPACITY_RUNTIME_ROOT/stop-sampling" 2>/dev/null || true
  if [ -n "$app_sampler_pid" ]; then
    kill -TERM "$app_sampler_pid" 2>/dev/null || true
    wait "$app_sampler_pid" 2>/dev/null || true
    app_sampler_pid=""
  fi
  if [ -n "$infrastructure_sampler_pid" ]; then
    wait "$infrastructure_sampler_pid" 2>/dev/null || true
    infrastructure_sampler_pid=""
  fi
}

sample_infrastructure() {
  app_container="$(compose ps -q app)"
  postgres_container="$(compose ps -q postgres)"
  previous_cpu_total=0
  previous_cpu_idle=0
  previous_cpu_iowait=0
  previous_cpu_steal=0
  logical_cpu_count="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 0)"
  cpu_quota_cores=0
  if [ -r /sys/fs/cgroup/cpu.max ]; then
    read -r cpu_quota cpu_period < /sys/fs/cgroup/cpu.max
    if [ "$cpu_quota" != "max" ] && [ "$cpu_period" -gt 0 ] 2>/dev/null; then
      cpu_quota_cores="$(awk -v quota="$cpu_quota" -v period="$cpu_period" 'BEGIN { printf "%.3f", quota / period }')"
    fi
  elif [ -r /sys/fs/cgroup/cpu/cpu.cfs_quota_us ] && [ -r /sys/fs/cgroup/cpu/cpu.cfs_period_us ]; then
    cpu_quota="$(cat /sys/fs/cgroup/cpu/cpu.cfs_quota_us)"
    cpu_period="$(cat /sys/fs/cgroup/cpu/cpu.cfs_period_us)"
    if [ "$cpu_quota" -gt 0 ] 2>/dev/null && [ "$cpu_period" -gt 0 ] 2>/dev/null; then
      cpu_quota_cores="$(awk -v quota="$cpu_quota" -v period="$cpu_period" 'BEGIN { printf "%.3f", quota / period }')"
    fi
  fi
  while [ ! -f "$CAPACITY_RUNTIME_ROOT/stop-sampling" ]; do
    captured_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    stage="$(cat "$CAPACITY_STAGE_FILE")"
    docker stats --no-stream \
      --format "{\"capturedAt\":\"$captured_at\",\"stage\":\"$stage\",\"name\":\"{{.Name}}\",\"cpu\":\"{{.CPUPerc}}\",\"memoryPercent\":\"{{.MemPerc}}\",\"pids\":\"{{.PIDs}}\"}" \
      "$app_container" "$postgres_container" >>"$CAPACITY_EVIDENCE_DIR/docker-resources.ndjson" || true
    compose exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "
      SELECT json_build_object(
        'capturedAt', clock_timestamp(),
        'stage', '$stage',
        'connections', (SELECT COUNT(*) FROM pg_stat_activity WHERE datname=current_database()),
        'activeQueries', (SELECT COUNT(*) FROM pg_stat_activity WHERE datname=current_database() AND state='active' AND pid<>pg_backend_pid()),
        'waitingQueries', (SELECT COUNT(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event IS NOT NULL AND pid<>pg_backend_pid()),
        'lockWaiters', (SELECT COUNT(*) FROM pg_locks WHERE NOT granted),
        'longestActiveQueryMs', COALESCE((SELECT MAX(EXTRACT(EPOCH FROM (clock_timestamp()-query_start))*1000) FROM pg_stat_activity WHERE datname=current_database() AND state='active' AND pid<>pg_backend_pid()),0),
        'waitEventTypes', COALESCE((
          SELECT json_object_agg(wait_event_type, event_count)
          FROM (
            SELECT COALESCE(wait_event_type, 'None') AS wait_event_type, COUNT(*) AS event_count
            FROM pg_stat_activity
            WHERE datname=current_database() AND pid<>pg_backend_pid()
            GROUP BY COALESCE(wait_event_type, 'None')
          ) wait_types
        ), '{}'::json)
      );
    " >>"$CAPACITY_EVIDENCE_DIR/postgres-resources.ndjson" 2>/dev/null || true
    read -r load1 load5 load15 _ < /proc/loadavg
    read -r _ cpu_user cpu_nice cpu_system cpu_idle cpu_iowait cpu_irq cpu_softirq cpu_steal _ < /proc/stat
    cpu_total=$((cpu_user + cpu_nice + cpu_system + cpu_idle + cpu_iowait + cpu_irq + cpu_softirq + cpu_steal))
    cpu_idle_total=$((cpu_idle + cpu_iowait))
    cpu_utilization_percent=0
    cpu_iowait_percent=0
    cpu_steal_percent=0
    if [ "$previous_cpu_total" -gt 0 ] && [ "$cpu_total" -gt "$previous_cpu_total" ]; then
      cpu_delta=$((cpu_total - previous_cpu_total))
      cpu_idle_delta=$((cpu_idle_total - previous_cpu_idle))
      cpu_iowait_delta=$((cpu_iowait - previous_cpu_iowait))
      cpu_steal_delta=$((cpu_steal - previous_cpu_steal))
      cpu_utilization_percent="$(awk -v total="$cpu_delta" -v idle="$cpu_idle_delta" 'BEGIN { printf "%.3f", (total-idle) * 100 / total }')"
      cpu_iowait_percent="$(awk -v total="$cpu_delta" -v iowait="$cpu_iowait_delta" 'BEGIN { printf "%.3f", iowait * 100 / total }')"
      cpu_steal_percent="$(awk -v total="$cpu_delta" -v steal="$cpu_steal_delta" 'BEGIN { printf "%.3f", steal * 100 / total }')"
    fi
    previous_cpu_total="$cpu_total"
    previous_cpu_idle="$cpu_idle_total"
    previous_cpu_iowait="$cpu_iowait"
    previous_cpu_steal="$cpu_steal"
    memory_total_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
    memory_available_kb="$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)"
    memory_available_percent="$(awk -v available="$memory_available_kb" -v total="$memory_total_kb" 'BEGIN { if (total > 0) printf "%.3f", available * 100 / total; else print "0" }')"
    printf '{"capturedAt":"%s","stage":"%s","load1":%s,"load5":%s,"load15":%s,"cpuUtilizationPercent":%s,"cpuIowaitPercent":%s,"cpuStealPercent":%s,"logicalCpuCount":%s,"cpuQuotaCores":%s,"memoryAvailablePercent":%s}\n' \
      "$captured_at" "$stage" "$load1" "$load5" "$load15" "$cpu_utilization_percent" "$cpu_iowait_percent" "$cpu_steal_percent" "$logical_cpu_count" "$cpu_quota_cores" "$memory_available_percent" \
      >>"$CAPACITY_EVIDENCE_DIR/host-resources.ndjson"
    sleep 1
  done
}

command -v docker >/dev/null 2>&1
command -v curl >/dev/null 2>&1
docker info >/dev/null
compose down -v >/dev/null 2>&1 || true
mkdir -p "$BACKUP_HOST_PATH" "$WAL_ARCHIVE_HOST_PATH" "$CAPACITY_EVIDENCE_DIR"
write_stage initialization

if [ "${CAPACITY_BUILD:-true}" = "true" ]; then
  docker build -f Dockerfile -t zhangling-ai:capacity ../..
fi
export BACKEND_IMAGE="${BACKEND_IMAGE:-zhangling-ai:capacity}"
compose up -d --no-build postgres app

curl --retry 60 --retry-delay 1 --retry-connrefused --retry-all-errors \
  --fail --silent "$APP_URL/health/ready" | grep -q '"status":"ready"'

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

node --input-type=module >"$CAPACITY_RUNTIME_ROOT/session.json" <<'NODE'
import { withLoginCaptcha } from './tests/helpers/login-captcha.js';

const baseUrl = process.env.APP_URL || 'http://127.0.0.1:3132';

async function loginAndChangePassword(username, password, newPassword) {
  const credentials = await withLoginCaptcha(baseUrl, { username, password });
  const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(credentials)
  });
  if (!loginResponse.ok) throw new Error(`capacity login failed for ${username}: ${loginResponse.status}`);
  const login = await loginResponse.json();
  const changedResponse = await fetch(`${baseUrl}/api/auth/change-password`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${login.user.token}`
    },
    body: JSON.stringify({ newPassword, confirmPassword: newPassword })
  });
  if (!changedResponse.ok) throw new Error(`capacity password change failed for ${username}: ${changedResponse.status}`);
  return (await changedResponse.json()).user.token;
}

const adminToken = await loginAndChangePassword(
  'capacity_admin',
  process.env.SELF_HOSTED_ADMIN_INITIAL_PASSWORD,
  process.env.CAPACITY_ADMIN_PASSWORD
);
const customerToken = await loginAndChangePassword(
  'capacity_customer',
  process.env.SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD,
  process.env.CAPACITY_CUSTOMER_PASSWORD
);
process.stdout.write(JSON.stringify({ adminToken, customerToken }));
NODE

admin_token="$(node -e "const f=require('fs');process.stdout.write(JSON.parse(f.readFileSync(process.argv[1])).adminToken)" "$CAPACITY_RUNTIME_ROOT/session.json")"
customer_token="$(node -e "const f=require('fs');process.stdout.write(JSON.parse(f.readFileSync(process.argv[1])).customerToken)" "$CAPACITY_RUNTIME_ROOT/session.json")"

mkdir -p "$CAPACITY_RUNTIME_ROOT/warmup"
for scenario in bootstrap tickets approvals accounting-books; do
  CAPACITY_AUTH_TOKEN="$admin_token" node scripts/capacity-runner.mjs \
    --base-url="$APP_URL" \
    --scenario="$scenario" \
    --concurrency="$CAPACITY_READ_WARMUP_CONCURRENCY" \
    --requests-per-user=1 \
    --min-success-rate=90 \
    --max-p95-ms=10000 \
    --output="$CAPACITY_RUNTIME_ROOT/warmup/capacity-warmup-${scenario}.json" >/dev/null
done

CAPACITY_AUTH_TOKEN="$admin_token" node scripts/resource-sampler.mjs \
  --base-url="$APP_URL" \
  --token="$admin_token" \
  --stage-file="$CAPACITY_STAGE_FILE" \
  --output="$CAPACITY_EVIDENCE_DIR/application-resources.ndjson" &
app_sampler_pid=$!
sample_infrastructure &
infrastructure_sampler_pid=$!

for stage in $CAPACITY_READ_STAGES; do
  case "$stage" in
    100) minimum_success=99.9; maximum_p95=1500 ;;
    500) minimum_success=99.5; maximum_p95=2500 ;;
    1000) minimum_success=99.0; maximum_p95=4000 ;;
  esac
  for scenario in bootstrap tickets approvals accounting-books; do
    write_stage "$stage-$scenario"
    CAPACITY_AUTH_TOKEN="$admin_token" node scripts/capacity-runner.mjs \
      --base-url="$APP_URL" \
      --scenario="$scenario" \
      --concurrency="$stage" \
      --requests-per-user=1 \
      --min-success-rate="$minimum_success" \
      --max-p95-ms="$maximum_p95" \
      --output="$CAPACITY_EVIDENCE_DIR/${stage}-${scenario}.json"
  done
done

write_stage seed-identities
compose exec -T \
  -e CAPACITY_USER_COUNT="$CAPACITY_SEED_USER_COUNT" \
  -e CAPACITY_ORGANIZATION_ID=tenant_capacity \
  -e CAPACITY_ENTERPRISE_ID=enterprise_capacity \
  app node apps/backend/scripts/seed-capacity-identities.mjs \
  >"$CAPACITY_RUNTIME_ROOT/capacity-identities.json"

for stage in $CAPACITY_WRITE_STAGES; do
  case "$stage" in
    100) minimum_success=99.9; maximum_p95=1500 ;;
    500) minimum_success=99.5; maximum_p95=2500 ;;
    1000) minimum_success=99.0; maximum_p95=4000 ;;
    *) echo "Unsupported write capacity stage: $stage" >&2; exit 1 ;;
  esac
  run_id="write-$stage"
  for scenario in consultation upload; do
    write_stage "$stage-$scenario"
    CAPACITY_AUTH_TOKEN="$customer_token" node scripts/capacity-runner.mjs \
      --base-url="$APP_URL" \
      --scenario="$scenario" \
      --concurrency="$stage" \
      --requests-per-user=1 \
      --allow-write-scenario \
      --run-id="$run_id" \
      --session-prefix=capacity_session_ \
      --tokens-file="$CAPACITY_RUNTIME_ROOT/capacity-identities.json" \
      --min-success-rate="$minimum_success" \
      --max-p95-ms="$maximum_p95" \
      --output="$CAPACITY_EVIDENCE_DIR/${stage}-${scenario}.json"
    compose exec -T \
      -e CAPACITY_VERIFY_KIND="$scenario" \
      -e CAPACITY_EXPECTED_WRITES="$stage" \
      -e CAPACITY_RUN_ID="$run_id" \
      -e CAPACITY_ORGANIZATION_ID=tenant_capacity \
      -e CAPACITY_ENTERPRISE_ID=enterprise_capacity \
      app node apps/backend/scripts/verify-capacity-integrity.mjs \
      >"$CAPACITY_EVIDENCE_DIR/${stage}-${scenario}-integrity.json"
  done
done

write_stage approval-race
compose exec -T \
  -e CAPACITY_APPROVAL_ID="$CAPACITY_APPROVAL_ID" \
  -e CAPACITY_ORGANIZATION_ID=tenant_capacity \
  -e CAPACITY_ENTERPRISE_ID=enterprise_capacity \
  app node apps/backend/scripts/seed-capacity-approval.mjs \
  >"$CAPACITY_EVIDENCE_DIR/approval-race-seed.json"

CAPACITY_AUTH_TOKEN="$admin_token" node scripts/approval-race-runner.mjs \
  --base-url="$APP_URL" \
  --approval-id="$CAPACITY_APPROVAL_ID" \
  --version=1 \
  --concurrency="$CAPACITY_APPROVAL_CONCURRENCY" \
  --output="$CAPACITY_EVIDENCE_DIR/approval-race-http.json"

approval_successes="$(node -e "const f=require('fs');const r=JSON.parse(f.readFileSync(process.argv[1]));process.stdout.write(String(r.successes))" "$CAPACITY_EVIDENCE_DIR/approval-race-http.json")"
approval_conflicts="$(node -e "const f=require('fs');const r=JSON.parse(f.readFileSync(process.argv[1]));process.stdout.write(String(r.conflicts))" "$CAPACITY_EVIDENCE_DIR/approval-race-http.json")"
approval_unexpected="$(node -e "const f=require('fs');const r=JSON.parse(f.readFileSync(process.argv[1]));process.stdout.write(String(r.unexpected))" "$CAPACITY_EVIDENCE_DIR/approval-race-http.json")"
compose exec -T \
  -e CAPACITY_VERIFY_KIND=approval \
  -e CAPACITY_APPROVAL_ID="$CAPACITY_APPROVAL_ID" \
  -e CAPACITY_APPROVAL_CONCURRENCY="$CAPACITY_APPROVAL_CONCURRENCY" \
  -e CAPACITY_APPROVAL_SUCCESSES="$approval_successes" \
  -e CAPACITY_APPROVAL_CONFLICTS="$approval_conflicts" \
  -e CAPACITY_APPROVAL_UNEXPECTED="$approval_unexpected" \
  -e CAPACITY_ORGANIZATION_ID=tenant_capacity \
  app node apps/backend/scripts/verify-capacity-integrity.mjs \
  >"$CAPACITY_EVIDENCE_DIR/approval-race-integrity.json"

stop_sampling
if [ -n "$CAPACITY_SUMMARY_OUTPUT" ]; then
  node scripts/summarize-production-capacity-evidence.mjs \
    --evidence-dir="$CAPACITY_EVIDENCE_DIR" \
    --output="$CAPACITY_SUMMARY_OUTPUT" \
    --release-tag="${CAPACITY_RELEASE_TAG:-v0.0.0}" \
    --backend-digest="${CAPACITY_BACKEND_DIGEST:-sha256:0000000000000000000000000000000000000000000000000000000000000000}" \
    --production-host="${CAPACITY_PRODUCTION_HOST:-false}"
fi
echo "Capacity smoke passed for isolated PostgreSQL reads and writes at 100, 500 and 1000 concurrent users plus one-winner approval race."
