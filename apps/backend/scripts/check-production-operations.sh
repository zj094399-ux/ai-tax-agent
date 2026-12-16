#!/bin/bash
set -Eeuo pipefail

SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOCKER="${DOCKER:-sudo docker}"
CURL="${CURL:-curl}"
DF="${DF:-df}"
DATE="${DATE:-date}"
PUBLIC_HEALTH_URL="${PUBLIC_HEALTH_URL:-https://app.tax.example/health/ready}"
EVIDENCE_DIR="${EVIDENCE_DIR:-/srv/tax-app/operations}"
BACKUP_MIN_FREE_BYTES="${BACKUP_MIN_FREE_BYTES:-1073741824}"
TLS_CHECK_SCRIPT="${TLS_CHECK_SCRIPT:-$SCRIPT_ROOT/check-tls-certificates.sh}"
QUERY_SCRIPT="${QUERY_SCRIPT:-$SCRIPT_ROOT/query-structured-logs.mjs}"
COMPOSE_PROJECT="${COMPOSE_PROJECT_NAME:-zhangling-production}"

run_docker() {
  # DOCKER may intentionally contain a privilege prefix such as "sudo docker".
  # shellcheck disable=SC2086
  $DOCKER "$@"
}

run_curl() {
  # shellcheck disable=SC2086
  $CURL "$@"
}

single_service_container() {
  local service="$1"
  local containers=""
  local count="0"
  containers="$(run_docker ps \
    --filter "label=com.docker.compose.project=$COMPOSE_PROJECT" \
    --filter "label=com.docker.compose.service=$service" \
    --format '{{.ID}}')"
  count="$(printf '%s\n' "$containers" | awk 'NF { count += 1 } END { print count + 0 }')"
  if [ "$count" -ne 1 ]; then
    echo "PRODUCTION_${service^^}_CONTAINER_COUNT_INVALID" >&2
    return 1
  fi
  printf '%s\n' "$containers"
}

require_healthy_container() {
  local container="$1"
  local label="$2"
  [ "$(run_docker inspect -f '{{.State.Running}}' "$container")" = "true" ] || {
    echo "${label}_CONTAINER_NOT_RUNNING" >&2
    return 1
  }
  [ "$(run_docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$container")" = "healthy" ] || {
    echo "${label}_CONTAINER_NOT_HEALTHY" >&2
    return 1
  }
}

mkdir -p "$EVIDENCE_DIR"
app_container="$(single_service_container app)"
backup_container="$(single_service_container backup)"
require_healthy_container "$app_container" PRODUCTION_APP
require_healthy_container "$backup_container" PRODUCTION_BACKUP

backup_status="$(run_docker exec "$backup_container" node apps/backend/scripts/backup-status.mjs)"
node -e 'JSON.parse(process.argv[1])' "$backup_status"

available_kb="$($DF -Pk "$EVIDENCE_DIR" | awk 'NR == 2 { print $4 }')"
if ! [[ "$available_kb" =~ ^[0-9]+$ ]] || ! [[ "$BACKUP_MIN_FREE_BYTES" =~ ^[0-9]+$ ]]; then
  echo "PRODUCTION_DISK_CAPACITY_INVALID" >&2
  exit 1
fi
available_bytes=$((available_kb * 1024))
if [ "$available_bytes" -lt "$BACKUP_MIN_FREE_BYTES" ]; then
  echo "PRODUCTION_DISK_CAPACITY_LOW" >&2
  exit 1
fi

trace_id="ops-$($DATE -u +%Y%m%dT%H%M%SZ)"
run_curl --fail --silent --show-error --max-time 15 \
  -H "x-operations-trace-probe: 1" \
  -H "x-trace-id: $trace_id" "$PUBLIC_HEALTH_URL" >/dev/null
trace_evidence="$EVIDENCE_DIR/trace-$trace_id.jsonl"
run_docker logs --since 10m "$app_container" 2>&1 \
  | node "$QUERY_SCRIPT" "--trace-id=$trace_id" > "$trace_evidence"

bash "$TLS_CHECK_SCRIPT"

observed_at="$($DATE -u +%Y-%m-%dT%H:%M:%SZ)"
evidence_file="$EVIDENCE_DIR/production-operations-$($DATE -u +%Y%m%dT%H%M%SZ).json"
node - "$evidence_file" "$observed_at" "$app_container" "$backup_container" \
  "$trace_id" "$available_bytes" "$BACKUP_MIN_FREE_BYTES" "$backup_status" <<'NODE'
import fs from 'node:fs';

const [file, observedAt, appContainer, backupContainer, traceId,
  availableBytes, minimumFreeBytes, backupStatus] = process.argv.slice(2);
const evidence = {
  ok: true,
  observedAt,
  checks: {
    productionApp: { ok: true, containerId: appContainer },
    backupSidecar: { ok: true, containerId: backupContainer },
    encryptedBackup: JSON.parse(backupStatus),
    traceLookup: { ok: true, traceId },
    diskCapacity: {
      ok: true,
      availableBytes: Number(availableBytes),
      minimumFreeBytes: Number(minimumFreeBytes)
    },
    tlsCertificate: { ok: true }
  }
};
fs.writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
NODE
cp "$evidence_file" "$EVIDENCE_DIR/production-operations-latest.json"
chmod 0600 "$EVIDENCE_DIR/production-operations-latest.json" "$trace_evidence"
echo "PRODUCTION_OPERATIONS_OK $evidence_file"
