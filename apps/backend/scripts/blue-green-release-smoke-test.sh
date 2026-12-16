#!/bin/bash
set -Eeuo pipefail

BACKEND_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
PROJECT_ROOT="$(CDPATH= cd -- "$BACKEND_ROOT/../.." && pwd)"
TMP_ROOT="$(mktemp -d)"
APP_ROOT="$TMP_ROOT/app"
SOURCE_ROOT="$TMP_ROOT/source"
CONTROL_PLANE_ROOT="$APP_ROOT/control-plane"
FAKE_BIN="$TMP_ROOT/bin"
CERT_ROOT="$TMP_ROOT/certificates"
UPSTREAM_FILE="$TMP_ROOT/zhangling-backend-upstream.conf"
DOCKER_LOG="$TMP_ROOT/docker.log"
DOCKER_STATE_DIR="$TMP_ROOT/docker-state"
TRACE_ID_FILE="$TMP_ROOT/trace-id"
BACKUP_HEALTH_PROBE_FILE="$TMP_ROOT/backup-health-probed"
TARGET_HOST_ID_FILE="$TMP_ROOT/machine-id"
PUBLIC_HEALTH_URL="https://release-drill.invalid/health/ready"
BACKUP_HOST_PATH="$TMP_ROOT/backups"
WAL_ARCHIVE_HOST_PATH="$TMP_ROOT/wal-archive"
BACKUP_ENCRYPTION_KEY="MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="

snapshot_tmp_release_pids() {
  local snapshot_file="$TMP_ROOT/process-snapshot"
  ps -axo pid=,command= > "$snapshot_file"
  awk -v root="$TMP_ROOT/" '
    index($0, root) &&
      ($0 ~ /\/update\.sh([[:space:]]|$)/ || $0 ~ /\/rollback\.sh([[:space:]]|$)/) {
      print $1
    }
  ' "$snapshot_file"
}

cleanup_tmp_release_processes() {
  local pid=""
  local remaining=""
  local attempt=""
  remaining="$(snapshot_tmp_release_pids)"
  for pid in $remaining; do
    kill "$pid" >/dev/null 2>&1 || true
  done
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    remaining="$(snapshot_tmp_release_pids)"
    if [ -z "$remaining" ]; then
      return 0
    fi
    sleep 0.05
  done
  for pid in $remaining; do
    kill -KILL "$pid" >/dev/null 2>&1 || true
  done
}

assert_no_tmp_release_processes() {
  local leaked=""
  leaked="$(snapshot_tmp_release_pids)"
  if [ -n "$leaked" ]; then
    echo "RELEASE_DRILL_PROCESS_LEAK:$leaked" >&2
    return 1
  fi
}

assert_control_current() {
  local expected="$1"
  test "$(realpath "$CONTROL_PLANE_ROOT/current")" = "$(realpath "$expected")"
}

cleanup() {
  set +e
  cleanup_tmp_release_processes
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

mkdir -p \
  "$APP_ROOT/rollback" \
  "$APP_ROOT/evidence" \
  "$APP_ROOT/releases/old/frontend" \
  "$APP_ROOT/AI财税员工/apps/backend" \
  "$APP_ROOT/AI财税员工/apps/frontend/dist" \
  "$CONTROL_PLANE_ROOT/candidates" \
  "$SOURCE_ROOT/AI财税员工/apps/backend/deployment/nginx" \
  "$SOURCE_ROOT/AI财税员工/apps/backend/scripts" \
  "$SOURCE_ROOT/AI财税员工/scripts" \
  "$SOURCE_ROOT/AI财税员工/apps/frontend" \
  "$TMP_ROOT/nginx/sites-available" \
  "$TMP_ROOT/nginx/sites-enabled" \
  "$CERT_ROOT/tax.example" \
  "$CERT_ROOT/app.tax.example" \
  "$BACKUP_HOST_PATH" \
  "$WAL_ARCHIVE_HOST_PATH" \
  "$DOCKER_STATE_DIR" \
  "$FAKE_BIN"
touch "$DOCKER_STATE_DIR/legacy-app.running"
touch "$DOCKER_STATE_DIR/legacy-app.exists"
printf 'release-drill-host\n' > "$TARGET_HOST_ID_FILE"

cp "$BACKEND_ROOT/docker-compose.yml" "$SOURCE_ROOT/AI财税员工/apps/backend/docker-compose.yml"
cp "$BACKEND_ROOT/docker-compose.yml" "$APP_ROOT/AI财税员工/apps/backend/docker-compose.yml"
cp "$BACKEND_ROOT/docker-compose.local-operations.yml" \
  "$SOURCE_ROOT/AI财税员工/apps/backend/docker-compose.local-operations.yml"
cp "$BACKEND_ROOT/docker-compose.local-operations.yml" \
  "$APP_ROOT/AI财税员工/apps/backend/docker-compose.local-operations.yml"
cp "$BACKEND_ROOT/deployment/nginx/tax.example.conf" \
  "$SOURCE_ROOT/AI财税员工/apps/backend/deployment/nginx/tax.example.conf"
cat > "$TMP_ROOT/nginx/sites-available/tax.example.conf" <<'EOF'
server {
    listen 443 ssl;
    server_name www.tax.example;
    root /srv/tax-app/legacy-static-root;

    ssl_certificate /srv/production-certs/current/fullchain.pem;
    ssl_certificate_key /srv/production-certs/current/privkey.pem;
    include /srv/production-certs/options-ssl-nginx.conf;
    ssl_dhparam /srv/production-certs/dhparams.pem;

    location /api {
        proxy_pass http://127.0.0.1:3001;
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}

server {
    listen 443 ssl;
    server_name app.tax.example;
    root /srv/tax-app/legacy-static-root;

    ssl_certificate /srv/production-certs/current/fullchain.pem;
    ssl_certificate_key /srv/production-certs/current/privkey.pem;
    include /srv/production-certs/options-ssl-nginx.conf;
    ssl_dhparam /srv/production-certs/dhparams.pem;

    location / {
        proxy_pass http://127.0.0.1:3001;
    }
}

server {
    listen 443 ssl;
    server_name staging.tax.example;
    root /srv/tax-app/legacy-static-root;

    ssl_certificate /srv/production-certs/current/fullchain.pem;
    ssl_certificate_key /srv/production-certs/current/privkey.pem;
    include /srv/production-certs/options-ssl-nginx.conf;
    ssl_dhparam /srv/production-certs/dhparams.pem;

    location / {
        proxy_pass http://127.0.0.1:3001;
    }
}
EOF
cp "$BACKEND_ROOT/deployment/server/update.sh" "$APP_ROOT/update.sh"
cp "$BACKEND_ROOT/deployment/server/rollback.sh" "$APP_ROOT/rollback.sh"
cp "$PROJECT_ROOT/scripts/release-evidence.mjs" "$SOURCE_ROOT/AI财税员工/scripts/release-evidence.mjs"
cp "$BACKEND_ROOT/scripts/check-tls-certificates.sh" \
  "$SOURCE_ROOT/AI财税员工/apps/backend/scripts/check-tls-certificates.sh"
for script in \
  backup-status.mjs \
  check-production-operations.sh \
  query-structured-logs.mjs \
  retire-legacy-containers.sh; do
  cp "$BACKEND_ROOT/scripts/$script" "$SOURCE_ROOT/AI财税员工/apps/backend/scripts/$script"
done
cat > "$SOURCE_ROOT/AI财税员工/apps/backend/scripts/check-production-operations.sh" <<'EOF'
#!/bin/bash
set -euo pipefail
mkdir -p "$EVIDENCE_DIR"
cat > "$EVIDENCE_DIR/production-operations-latest.json" <<JSON
{"ok":true,"checks":{"releaseDrill":{"ok":true}}}
JSON
EOF
chmod +x "$SOURCE_ROOT/AI财税员工/apps/backend/scripts/check-production-operations.sh"
cat > "$SOURCE_ROOT/AI财税员工/apps/backend/scripts/run-t77-live-validation.sh" <<'EOF'
#!/bin/bash
set -euo pipefail
phase=""
output_dir=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --phase) phase="$2"; shift 2 ;;
    --probe-url) shift 2 ;;
    --output-dir) output_dir="$2"; shift 2 ;;
    *) exit 1 ;;
  esac
done
mkdir -p "$output_dir"
cat > "$output_dir/t77-$phase-validation.json" <<JSON
{
  "phase": "$phase",
  "releaseNonce": "$T77_RELEASE_NONCE",
  "commitSha": "$T77_COMMIT_SHA",
  "workflowRunId": "$T77_WORKFLOW_RUN_ID",
  "workflowRunAttempt": $T77_WORKFLOW_RUN_ATTEMPT,
  "environment": "$T77_RELEASE_ENVIRONMENT",
  "targetHostSha256": "$T77_EXPECTED_TARGET_HOST_SHA256"
}
JSON
EOF
chmod +x "$SOURCE_ROOT/AI财税员工/apps/backend/scripts/run-t77-live-validation.sh"
printf 'CENTRAL_LOGGING_PROVIDER=disabled\n' > "$APP_ROOT/AI财税员工/apps/backend/.env"
printf 'REAL_ATTACHMENT_UPLOAD_ENABLED=false\n' >> "$APP_ROOT/AI财税员工/apps/backend/.env"
cp "$APP_ROOT/AI财税员工/apps/backend/.env" \
  "$SOURCE_ROOT/AI财税员工/apps/backend/.env"
mkdir -p "$SOURCE_ROOT/AI财税员工/apps/backend/logs"
printf '{"name":"release-drill-frontend"}\n' > "$SOURCE_ROOT/AI财税员工/apps/frontend/package.json"
printf '<html>old</html>\n' > "$APP_ROOT/releases/old/frontend/index.html"
printf '<html>legacy</html>\n' > "$APP_ROOT/AI财税员工/apps/frontend/dist/index.html"
printf 'release-drill-certificate\n' > "$CERT_ROOT/tax.example/fullchain.pem"
printf 'release-drill-certificate\n' > "$CERT_ROOT/app.tax.example/fullchain.pem"

git -C "$SOURCE_ROOT" init -q
git -C "$SOURCE_ROOT" config user.name release-drill
git -C "$SOURCE_ROOT" config user.email release-drill@invalid.local
git -C "$SOURCE_ROOT" add .
git -C "$SOURCE_ROOT" commit -qm 'release drill source'
GIT_SHA="$(git -C "$SOURCE_ROOT" rev-parse HEAD)"
TREE_SHA="$(git -C "$SOURCE_ROOT" rev-parse HEAD^{tree})"
git -C "$SOURCE_ROOT" tag v9.9.9
BACKEND_DIGEST="sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
FRONTEND_DIGEST="sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
GATE_EVIDENCE_FILE="gate-evidence-$GIT_SHA.json"
RELEASE_EVIDENCE_FILE="release-evidence-$GIT_SHA.json"

cat > "$APP_ROOT/evidence/$GATE_EVIDENCE_FILE" <<EOF
{
  "schemaVersion": 1,
  "kind": "production_gate",
  "result": "passed",
  "mode": "release-drill",
  "commitSha": "$GIT_SHA",
  "treeSha": "$TREE_SHA",
  "productionBaseSha": "$GIT_SHA",
  "runner": "self-hosted:release-drill",
  "checks": [
    {"id":"quality_and_build","result":"passed","durationMs":1},
    {"id":"browser_e2e","result":"passed","durationMs":1},
    {"id":"postgres_recovery","result":"passed","durationMs":1},
    {"id":"dependency_audit","result":"passed","durationMs":1},
    {"id":"image_vulnerability_scan","result":"passed","durationMs":1},
    {"id":"migration_compatibility","result":"passed","durationMs":1},
    {"id":"blue_green_rollback","result":"passed","durationMs":1},
    {"id":"release_evidence_upload","result":"passed","durationMs":1}
  ],
  "startedAt": "2026-07-16T00:00:00.000Z",
  "completedAt": "2026-07-16T00:00:01.000Z"
}
EOF
node "$SOURCE_ROOT/AI财税员工/scripts/release-evidence.mjs" create \
  --gate="$APP_ROOT/evidence/$GATE_EVIDENCE_FILE" \
  --output-dir="$APP_ROOT/evidence" \
  --release-tag=v9.9.9 \
  --backend-image="example.invalid/backend@$BACKEND_DIGEST" \
  --frontend-image="example.invalid/frontend@$FRONTEND_DIGEST" \
  --backend-digest="$BACKEND_DIGEST" \
  --frontend-digest="$FRONTEND_DIGEST" \
  --approval-run-id=release-drill \
  --approval-actor=release-drill \
  --approval-record=release-drill-approval \
  --workflow-run-id=release-drill \
  --workflow-run-attempt=1 \
  --runner=self-hosted:release-drill >/dev/null
GATE_EVIDENCE_SHA256="$(sha256sum "$APP_ROOT/evidence/$GATE_EVIDENCE_FILE" | awk '{print $1}')"
RELEASE_EVIDENCE_SHA256="$(sha256sum "$APP_ROOT/evidence/$RELEASE_EVIDENCE_FILE" | awk '{print $1}')"

cat > "$APP_ROOT/release-runtime.env" <<EOF
BACKUP_ENCRYPTION_KEY=$BACKUP_ENCRYPTION_KEY
BACKUP_HOST_PATH=$BACKUP_HOST_PATH
WAL_ARCHIVE_HOST_PATH=$WAL_ARCHIVE_HOST_PATH
REAL_ATTACHMENT_UPLOAD_ENABLED=false
CENTRAL_LOGGING_PROVIDER=disabled
EOF
chmod 600 "$APP_ROOT/release-runtime.env"
printf 'RELEASE_TAG=bootstrap\n' > "$APP_ROOT/release-manifest.env"

cat > "$FAKE_BIN/docker" <<'EOF'
#!/bin/bash
set -eu
printf '%s\n' "$*" >> "$DOCKER_LOG"
state_file() {
  printf '%s/%s.running\n' "$DOCKER_STATE_DIR" "$1"
}
exists_file() {
  printf '%s/%s.exists\n' "$DOCKER_STATE_DIR" "$1"
}
case "$1 ${2:-}" in
  'ps '*)
    case "$*" in
      *com.docker.compose.service=backup*)
        [ ! -f "$(state_file backup)" ] || printf 'backup\n'
        ;;
      *com.docker.compose.service=app*)
        for state in \
          "$DOCKER_STATE_DIR/legacy-app.running" \
          "$DOCKER_STATE_DIR/zhangling-app-blue.running" \
          "$DOCKER_STATE_DIR/zhangling-app-green.running"; do
          [ -e "$state" ] || continue
          basename "$state" .running
        done
        ;;
    esac
    ;;
  'image inspect')
    printf '%s\n' "$3"
    ;;
  'create '*)
    printf '%s\n' frontend-extract
    ;;
  'cp '*)
    target="${@: -1}"
    mkdir -p "$target"
    printf '<html>new</html>\n' > "$target/index.html"
    ;;
  'inspect '*)
    if [ "${2:-}" = '-f' ]; then
      case "${3:-}" in
        *RestartPolicy*) printf 'unless-stopped\n' ;;
        *State.Running*)
          container="${@: -1}"
          if [ -f "$(state_file "$container")" ]; then printf 'true\n'; else printf 'false\n'; fi
          ;;
        *State.Health*)
          if [ "${@: -1}" = 'backup-id' ] && [ ! -f "$BACKUP_HEALTH_PROBE_FILE" ]; then
            touch "$BACKUP_HEALTH_PROBE_FILE"
            printf 'starting\n'
          else
            printf 'healthy\n'
          fi
          ;;
        *'.Id'*) printf '%s-id\n' "${@: -1}" ;;
        *'.Config.Image'*)
          case "${@: -1}" in
            zhangling-app-blue|zhangling-app-green)
              printf 'example.invalid/backend@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n'
              ;;
            *) printf 'example.invalid/legacy@sha256:legacy\n' ;;
          esac
          ;;
        *'.State.Status'*) printf 'running\n' ;;
        *) printf 'true\n' ;;
      esac
    else
      container="${2:-}"
      [ "$container" = 'zhangling-frontend-t37-canary' ] || [ -f "$(exists_file "$container")" ]
    fi
    ;;
  'exec '*)
    case "$*" in
      *backup-database.mjs*) ;;
      *backup-status.mjs*)
        printf '{"ok":true,"backupId":"release-drill","ageMinutes":0,"rpoMinutes":15,"availableBytes":10737418240,"minimumFreeBytes":1073741824}\n'
        ;;
      *) printf '42\n' ;;
    esac
    ;;
  'logs '*)
    trace_id="$(cat "$TRACE_ID_FILE")"
    printf '{"level":"info","traceId":"%s","event":"request_completed"}\n' "$trace_id"
    ;;
  'compose '*)
    previous=""
    container=""
    for argument in "$@"; do
      if [ "$previous" = '--name' ]; then container="$argument"; fi
      previous="$argument"
    done
    case " $* " in
      *' run -d '*) touch "$(exists_file "$container")" "$(state_file "$container")" ;;
      *' up -d --no-deps '*'backup'*) touch "$(exists_file backup)" "$(state_file backup)" ;;
      *' ps -q backup '*) printf 'backup-id\n' ;;
      *' exec -T backup '*backup-status.mjs*)
        printf '{"ok":true,"backupId":"release-drill","ageMinutes":0,"rpoMinutes":15,"availableBytes":10737418240,"minimumFreeBytes":1073741824}\n'
        ;;
    esac
    ;;
  'pull '*) ;;
  'rm '*) rm -f "$(state_file "${@: -1}")" "$(exists_file "${@: -1}")" ;;
  'start '*)
    [ -f "$(exists_file "${@: -1}")" ]
    touch "$(state_file "${@: -1}")"
    ;;
  'stop '*) rm -f "$(state_file "${@: -1}")" ;;
  'update '*) ;;
  *)
    printf 'unexpected docker invocation: %s\n' "$*" >&2
    exit 1
    ;;
esac
EOF

cat > "$FAKE_BIN/curl" <<'EOF'
#!/bin/bash
set -eu
url="${@: -1}"
previous=""
for argument in "$@"; do
  if [ "$previous" = '-H' ]; then
    case "$argument" in
      x-trace-id:*) printf '%s\n' "${argument#x-trace-id: }" > "$TRACE_ID_FILE" ;;
    esac
  fi
  previous="$argument"
done
if [ "$url" = "${PUBLIC_HEALTH_URL}?availability_probe=1" ] && [ -s "$FAIL_PUBLIC_COUNT_FILE" ]; then
  remaining="$(cat "$FAIL_PUBLIC_COUNT_FILE")"
  if [ "$remaining" -gt 0 ]; then
    printf '%s\n' "$((remaining - 1))" > "$FAIL_PUBLIC_COUNT_FILE"
    exit 1
  fi
fi
case "$url" in
  */health/ready) printf '{"status":"ready"}\n' ;;
  *.js) printf 'console.log("release drill");\n' ;;
  *) printf '<!doctype html><html><body>release drill<script src="/_next/release.js"></script></body></html>\n' ;;
esac
EOF

cat > "$FAKE_BIN/nginx" <<'EOF'
#!/bin/sh
set -eu
case " $* " in
  *' -t '*)
    if [ -f "$DELAY_NGINX_TEST_FILE" ]; then
      rm -f "$DELAY_NGINX_TEST_FILE"
      sleep 1
    fi
    if [ -f "$FAIL_NGINX_TEST_FILE" ]; then
      rm -f "$FAIL_NGINX_TEST_FILE"
      exit 1
    fi
    test -s "$NGINX_UPSTREAM_FILE"
    ;;
  *' -s reload '*) printf 'reload\n' >> "$NGINX_RELOAD_LOG" ;;
  *) exit 1 ;;
esac
EOF

cat > "$FAKE_BIN/sudo" <<'EOF'
#!/bin/sh
if [ "${1:-}" = -n ]; then shift; fi
exec "$@"
EOF

cat > "$FAKE_BIN/openssl" <<'EOF'
#!/bin/sh
set -eu
test "${1:-}" = x509
cat >/dev/null
EOF

chmod +x "$FAKE_BIN/docker" "$FAKE_BIN/curl" "$FAKE_BIN/nginx" "$FAKE_BIN/sudo" "$FAKE_BIN/openssl"

export PATH="$FAKE_BIN:$PATH"
export NGINX_UPSTREAM_FILE="$UPSTREAM_FILE"
export NGINX_RELOAD_LOG="$TMP_ROOT/nginx-reloads.log"
export NGINX_SITES_AVAILABLE_DIR="$TMP_ROOT/nginx/sites-available"
export NGINX_SITES_ENABLED_DIR="$TMP_ROOT/nginx/sites-enabled"
export LETSENCRYPT_LIVE_DIR="$CERT_ROOT"
export FAIL_PUBLIC_COUNT_FILE="$TMP_ROOT/fail-public-health-count"
export FAIL_NGINX_TEST_FILE="$TMP_ROOT/fail-next-nginx-test"
export DELAY_NGINX_TEST_FILE="$TMP_ROOT/delay-next-nginx-test"
export DOCKER_LOG
export DOCKER_STATE_DIR
export TRACE_ID_FILE
export BACKUP_HEALTH_PROBE_FILE
export BACKUP_HOST_PATH
export WAL_ARCHIVE_HOST_PATH
export BACKUP_ENCRYPTION_KEY

CANDIDATE_SEQUENCE=0
prepare_candidate() {
  CANDIDATE_SEQUENCE=$((CANDIDATE_SEQUENCE + 1))
  WORKFLOW_RUN_ATTEMPT="$CANDIDATE_SEQUENCE"
  WORKFLOW_RUN_ID=999999
  T77_RELEASE_NONCE="release-probe-550e8400-e29b-41d4-a716-44665544000$CANDIDATE_SEQUENCE"
  T77_TARGET_HOST_SHA256="$(sha256sum "$TARGET_HOST_ID_FILE" | awk '{print $1}')"
  CANDIDATE_CONTROL_ROOT="$CONTROL_PLANE_ROOT/candidates/$GIT_SHA-$WORKFLOW_RUN_ID-$WORKFLOW_RUN_ATTEMPT"
  CANDIDATE_SOURCE_ROOT="$CANDIDATE_CONTROL_ROOT/source"
  mkdir -p "$CANDIDATE_CONTROL_ROOT/evidence" "$CANDIDATE_SOURCE_ROOT"
  cp -a "$SOURCE_ROOT/." "$CANDIDATE_SOURCE_ROOT/"
  cp "$BACKEND_ROOT/deployment/server/update.sh" "$CANDIDATE_CONTROL_ROOT/update.sh"
  cp "$BACKEND_ROOT/deployment/server/rollback.sh" "$CANDIDATE_CONTROL_ROOT/rollback.sh"
  chmod +x "$CANDIDATE_CONTROL_ROOT/update.sh" "$CANDIDATE_CONTROL_ROOT/rollback.sh"
  {
    printf 'GIT_SHA=%s\n' "$GIT_SHA"
    printf 'TREE_SHA=%s\n' "$TREE_SHA"
  } > "$CANDIDATE_CONTROL_ROOT/source.env"
  evidence_root="$APP_ROOT/operations/t77-live/$T77_RELEASE_NONCE"
  deploy_input_dir="$evidence_root/deploy-input/$WORKFLOW_RUN_ATTEMPT"
  mkdir -p "$evidence_root/preflight" "$deploy_input_dir"
  for phase in preflight deploy-input; do
    phase_dir="$evidence_root/$phase"
    if [ "$phase" = deploy-input ]; then
      phase_dir="$deploy_input_dir"
    fi
    cat > "$phase_dir/t77-$phase-validation.json" <<EOF
{
  "phase": "$phase",
  "releaseNonce": "$T77_RELEASE_NONCE",
  "commitSha": "$GIT_SHA",
  "workflowRunId": "$WORKFLOW_RUN_ID",
  "workflowRunAttempt": $WORKFLOW_RUN_ATTEMPT,
  "environment": "production",
  "targetHostSha256": "$T77_TARGET_HOST_SHA256"
}
EOF
  done
  T77_PREFLIGHT_EVIDENCE_SHA256="$(
    sha256sum "$evidence_root/preflight/t77-preflight-validation.json" | awk '{print $1}'
  )"
  T77_DEPLOY_INPUT_EVIDENCE_SHA256="$(
    sha256sum "$evidence_root/deploy-input/$WORKFLOW_RUN_ATTEMPT/t77-deploy-input-validation.json" | awk '{print $1}'
  )"
  cat > "$CANDIDATE_CONTROL_ROOT/release-manifest.env" <<EOF
RELEASE_TAG=v9.9.9
GIT_SHA=$GIT_SHA
TREE_SHA=$TREE_SHA
PRODUCTION_BASE_SHA=$GIT_SHA
BACKEND_IMAGE=example.invalid/backend@$BACKEND_DIGEST
FRONTEND_IMAGE=example.invalid/frontend@$FRONTEND_DIGEST
BACKEND_IMAGE_DIGEST=$BACKEND_DIGEST
FRONTEND_IMAGE_DIGEST=$FRONTEND_DIGEST
GATE_EVIDENCE_FILE=$GATE_EVIDENCE_FILE
RELEASE_EVIDENCE_FILE=$RELEASE_EVIDENCE_FILE
GATE_EVIDENCE_SHA256=$GATE_EVIDENCE_SHA256
RELEASE_EVIDENCE_SHA256=$RELEASE_EVIDENCE_SHA256
MIGRATION_COMPATIBILITY=backward-compatible
APPROVAL_RUN_ID=release-drill
APPROVAL_RECORD=release-drill-approval
T77_RELEASE_NONCE=$T77_RELEASE_NONCE
T77_TARGET_HOST_SHA256=$T77_TARGET_HOST_SHA256
T77_PREFLIGHT_EVIDENCE_SHA256=$T77_PREFLIGHT_EVIDENCE_SHA256
WORKFLOW_RUN_ID=$WORKFLOW_RUN_ID
WORKFLOW_RUN_ATTEMPT=$WORKFLOW_RUN_ATTEMPT
RELEASE_ENVIRONMENT=production
EOF
  cp "$APP_ROOT/evidence/$GATE_EVIDENCE_FILE" "$CANDIDATE_CONTROL_ROOT/evidence/"
  cp "$APP_ROOT/evidence/$RELEASE_EVIDENCE_FILE" "$CANDIDATE_CONTROL_ROOT/evidence/"
  cat > "$CANDIDATE_CONTROL_ROOT/release-runtime.env" <<EOF
BACKUP_ENCRYPTION_KEY=$BACKUP_ENCRYPTION_KEY
BACKUP_HOST_PATH=$BACKUP_HOST_PATH
WAL_ARCHIVE_HOST_PATH=$WAL_ARCHIVE_HOST_PATH
PRODUCTION_CAPACITY_PROFILE=limited_2vcpu
HTTP_ADMISSION_TOTAL_ACTIVE=10
HTTP_ADMISSION_STANDARD_ACTIVE=8
HTTP_ADMISSION_QUEUE_MAX=20
HTTP_ADMISSION_QUEUE_TIMEOUT_MS=3000
HTTP_ADMISSION_RETRY_AFTER_SECONDS=5
LAUNCH_MAX_ORGANIZATIONS=5
LAUNCH_MAX_CUSTOMER_ACCOUNTS_PER_ORG=100
LAUNCH_MAX_FINANCE_USERS_PER_ORG=5
REAL_ATTACHMENT_UPLOAD_ENABLED=false
CENTRAL_LOGGING_PROVIDER=disabled
T77_ENHANCED_MODE=false
T77_SECRET_HOST_PATH=$TMP_ROOT/secrets-$WORKFLOW_RUN_ATTEMPT
T77_COMMIT_SHA=$GIT_SHA
T77_WORKFLOW_RUN_ID=$WORKFLOW_RUN_ID
T77_WORKFLOW_RUN_ATTEMPT=$WORKFLOW_RUN_ATTEMPT
T77_RELEASE_ENVIRONMENT=production
T77_EXPECTED_TARGET_HOST_SHA256=$T77_TARGET_HOST_SHA256
T77_EXTERNAL_EVIDENCE_MAX_AGE_SECONDS=900
CLS_LOGLISTENER_EVIDENCE_MAX_AGE_SECONDS=900
T77_APPROVED_PUBLIC_HEALTH_URL=$PUBLIC_HEALTH_URL
T77_DEPLOY_INPUT_EVIDENCE_SHA256=$T77_DEPLOY_INPUT_EVIDENCE_SHA256
OBJECT_STORAGE_ENDPOINT=https://cos.invalid
OBJECT_STORAGE_BUCKET=release-drill
OBJECT_STORAGE_REGION=ap-test
ALERT_WEBHOOK_APPROVED_HOSTNAMES=alerts.invalid
ALERT_RECEIPT_PUBLIC_KEY_PATH=$TMP_ROOT/receipt.pem
CLS_LOGLISTENER_COLLECTION_CONFIG_PATH=$TMP_ROOT/cls.conf
CLS_REGION=ap-test
CLS_LOGSET_ID=logset-test
CLS_TOPIC_ID=topic-test
CLS_MACHINE_GROUP_ID=group-test
CLS_COLLECTION_CONFIG_ID=config-test
LOG_RETENTION_DAYS=90
BACKEND_IMAGE=example.invalid/backend@$BACKEND_DIGEST
FRONTEND_IMAGE=example.invalid/frontend@$FRONTEND_DIGEST
EOF
  chmod 600 "$CANDIDATE_CONTROL_ROOT/release-runtime.env"
}

run_candidate() {
  APP_ROOT="$APP_ROOT" \
  ROLLBACK_ROOT="$APP_ROOT/rollback" \
  RELEASES_ROOT="$APP_ROOT/releases" \
  CONTROL_PLANE_ROOT="$CONTROL_PLANE_ROOT" \
  CANDIDATE_CONTROL_ROOT="$CANDIDATE_CONTROL_ROOT" \
  CANDIDATE_SOURCE_ROOT="$CANDIDATE_SOURCE_ROOT" \
  RELEASE_MANIFEST="$CANDIDATE_CONTROL_ROOT/release-manifest.env" \
  RELEASE_RUNTIME_ENV="$CANDIDATE_CONTROL_ROOT/release-runtime.env" \
  GATE_EVIDENCE="$CANDIDATE_CONTROL_ROOT/evidence/$GATE_EVIDENCE_FILE" \
  RELEASE_EVIDENCE="$CANDIDATE_CONTROL_ROOT/evidence/$RELEASE_EVIDENCE_FILE" \
  GITHUB_WORKSPACE="$SOURCE_ROOT" \
  GITHUB_SHA="$GIT_SHA" \
  PUBLIC_HEALTH_URL="$PUBLIC_HEALTH_URL" \
  AVAILABILITY_FAILURE_THRESHOLD=3 \
  TARGET_HOST_ID_FILE="$TARGET_HOST_ID_FILE" \
  DOCKER="$FAKE_BIN/docker" \
  "$CANDIDATE_CONTROL_ROOT/update.sh"
}

prepare_candidate
run_candidate

. "$APP_ROOT/rollback/deployed.env"
test "$ACTIVE_SLOT" = blue
test "$ACTIVE_PORT" = 3101
test "$ACTIVE_GIT_SHA" = "$GIT_SHA"
test "$(readlink "$APP_ROOT/current")" = "$APP_ROOT/releases/$GIT_SHA"
FIRST_CONTROL_ROOT="$(readlink "$CONTROL_PLANE_ROOT/current")"
test "$FIRST_CONTROL_ROOT" = "$CONTROL_PLANE_ROOT/releases/$GIT_SHA-999999-1"
grep -q "^T77_SECRET_HOST_PATH=$TMP_ROOT/secrets-1$" "$APP_ROOT/release-runtime.env"
grep -q "^ACTIVE_SOURCE_ROOT=$FIRST_CONTROL_ROOT/source$" "$APP_ROOT/rollback/deployed.env"
test -f "$DOCKER_STATE_DIR/backup.running"
grep -q 'server 127.0.0.1:3101;' "$UPSTREAM_FILE"
SITE_FILE="$TMP_ROOT/nginx/sites-available/tax.example.conf"
grep -q 'root /srv/tax-app/current/frontend;' "$SITE_FILE"
grep -q 'server_name www.tax.example;' "$SITE_FILE"
grep -q 'server_name app.tax.example;' "$SITE_FILE"
grep -q 'proxy_pass http://zhangling_backend' "$SITE_FILE"
grep -q 'limit_req zone=zhangling_health_rate burst=4 nodelay;' "$SITE_FILE"
grep -q 'limit_conn zhangling_health_conn 2;' "$SITE_FILE"
grep -q 'limit_except GET { deny all; }' "$SITE_FILE"
grep -q 'location = /health/live' "$SITE_FILE"
grep -q 'ssl_certificate /srv/production-certs/current/fullchain.pem;' "$SITE_FILE"
grep -q 'ssl_certificate_key /srv/production-certs/current/privkey.pem;' "$SITE_FILE"
grep -q 'include /srv/production-certs/options-ssl-nginx.conf;' "$SITE_FILE"
grep -q 'ssl_dhparam /srv/production-certs/dhparams.pem;' "$SITE_FILE"
! grep -q '/etc/letsencrypt/live/' "$SITE_FILE"
! grep -q 'legacy-static-root' "$SITE_FILE"
! grep -q 'proxy_pass http://127.0.0.1:' "$SITE_FILE"
grep -q '^PRODUCTION_CAPACITY_PROFILE=limited_2vcpu$' "$APP_ROOT/release-runtime.env"
grep -q '^HTTP_ADMISSION_TOTAL_ACTIVE=10$' "$APP_ROOT/release-runtime.env"
grep -q '^HTTP_ADMISSION_STANDARD_ACTIVE=8$' "$APP_ROOT/release-runtime.env"
grep -q '^HTTP_ADMISSION_QUEUE_MAX=20$' "$APP_ROOT/release-runtime.env"
grep -q '^HTTP_ADMISSION_QUEUE_TIMEOUT_MS=3000$' "$APP_ROOT/release-runtime.env"
grep -q '^REAL_ATTACHMENT_UPLOAD_ENABLED=false$' "$APP_ROOT/release-runtime.env"
FIRST_RELEASE_SITE_SHA="$(shasum -a 256 "$SITE_FILE" | awk '{print $1}')"
grep -q 'legacy' "$APP_ROOT/AI财税员工/apps/frontend/dist/index.html"

prepare_candidate
run_candidate

. "$APP_ROOT/rollback/deployed.env"
test "$ACTIVE_SLOT" = green
test "$ACTIVE_PORT" = 3102
SECOND_CONTROL_ROOT="$(readlink "$CONTROL_PLANE_ROOT/current")"
test "$SECOND_CONTROL_ROOT" = "$CONTROL_PLANE_ROOT/releases/$GIT_SHA-999999-2"
test "$SECOND_CONTROL_ROOT" != "$FIRST_CONTROL_ROOT"
grep -q "^T77_SECRET_HOST_PATH=$TMP_ROOT/secrets-2$" "$APP_ROOT/release-runtime.env"
grep -q 'server 127.0.0.1:3102;' "$UPSTREAM_FILE"
test "$(shasum -a 256 "$SITE_FILE" | awk '{print $1}')" = "$FIRST_RELEASE_SITE_SHA"

APP_ROOT="$APP_ROOT" \
ROLLBACK_ROOT="$APP_ROOT/rollback" \
ROLLBACK_MANIFEST="$APP_ROOT/rollback/latest.env" \
PUBLIC_HEALTH_URL="$PUBLIC_HEALTH_URL" \
DOCKER="$FAKE_BIN/docker" \
"$APP_ROOT/rollback.sh"

. "$APP_ROOT/rollback/deployed.env"
test "$ACTIVE_SLOT" = blue
test "$ACTIVE_PORT" = 3101
test "$ACTIVE_GIT_SHA" = "$GIT_SHA"
assert_control_current "$FIRST_CONTROL_ROOT"
grep -q "^T77_SECRET_HOST_PATH=$TMP_ROOT/secrets-1$" "$APP_ROOT/release-runtime.env"
test -f "$DOCKER_STATE_DIR/backup.running"
test "$(readlink "$APP_ROOT/current")" = "$APP_ROOT/releases/$GIT_SHA"
grep -q 'server 127.0.0.1:3101;' "$UPSTREAM_FILE"
test "$(shasum -a 256 "$SITE_FILE" | awk '{print $1}')" = "$FIRST_RELEASE_SITE_SHA"
test "$(wc -l < "$NGINX_RELOAD_LOG" | tr -d ' ')" = 3

printf '1\n' > "$FAIL_PUBLIC_COUNT_FILE"
touch "$DELAY_NGINX_TEST_FILE"
prepare_candidate
run_candidate

. "$APP_ROOT/rollback/deployed.env"
test "$ACTIVE_SLOT" = green
test "$ACTIVE_PORT" = 3102
TRANSIENT_CONTROL_ROOT="$(readlink "$CONTROL_PLANE_ROOT/current")"
test "$TRANSIENT_CONTROL_ROOT" = "$CONTROL_PLANE_ROOT/releases/$GIT_SHA-999999-3"
test "$(wc -l < "$NGINX_RELOAD_LOG" | tr -d ' ')" = 4

APP_ROOT="$APP_ROOT" \
ROLLBACK_ROOT="$APP_ROOT/rollback" \
ROLLBACK_MANIFEST="$APP_ROOT/rollback/latest.env" \
PUBLIC_HEALTH_URL="$PUBLIC_HEALTH_URL" \
DOCKER="$FAKE_BIN/docker" \
"$APP_ROOT/rollback.sh"

printf '100\n' > "$FAIL_PUBLIC_COUNT_FILE"
touch "$DELAY_NGINX_TEST_FILE"
prepare_candidate
if run_candidate; then
  printf '%s\n' 'release drill expected the sustained availability failure' >&2
  exit 1
fi

. "$APP_ROOT/rollback/deployed.env"
test "$ACTIVE_SLOT" = blue
test "$ACTIVE_PORT" = 3101
test "$ACTIVE_GIT_SHA" = "$GIT_SHA"
assert_control_current "$FIRST_CONTROL_ROOT"
grep -q "^T77_SECRET_HOST_PATH=$TMP_ROOT/secrets-1$" "$APP_ROOT/release-runtime.env"
test -f "$DOCKER_STATE_DIR/backup.running"
test "$(readlink "$APP_ROOT/current")" = "$APP_ROOT/releases/$GIT_SHA"
grep -q 'server 127.0.0.1:3101;' "$UPSTREAM_FILE"
test "$(wc -l < "$NGINX_RELOAD_LOG" | tr -d ' ')" = 7

touch "$FAIL_NGINX_TEST_FILE"
prepare_candidate
if run_candidate; then
  printf '%s\n' 'release drill expected the injected nginx failure' >&2
  exit 1
fi

. "$APP_ROOT/rollback/deployed.env"
test "$ACTIVE_SLOT" = blue
test "$ACTIVE_PORT" = 3101
assert_control_current "$FIRST_CONTROL_ROOT"
grep -q "^T77_SECRET_HOST_PATH=$TMP_ROOT/secrets-1$" "$APP_ROOT/release-runtime.env"
test -f "$DOCKER_STATE_DIR/backup.running"
test "$(wc -l < "$NGINX_RELOAD_LOG" | tr -d ' ')" = 8
grep -q '^update --restart=unless-stopped zhangling-app-blue$' "$DOCKER_LOG"
grep -q '^update --restart=unless-stopped zhangling-app-green$' "$DOCKER_LOG"
grep -q '^stop legacy-app$' "$DOCKER_LOG"
grep -q '^start zhangling-app-blue$' "$DOCKER_LOG"
grep -q '^rm -f zhangling-app-green$' "$DOCKER_LOG"
if grep -q "$BACKUP_ENCRYPTION_KEY" "$DOCKER_LOG"; then
  printf '%s\n' 'release drill leaked the backup key into docker arguments' >&2
  exit 1
fi

printf '100\n' > "$FAIL_PUBLIC_COUNT_FILE"
touch "$DELAY_NGINX_TEST_FILE"
prepare_candidate
cat > "$CANDIDATE_CONTROL_ROOT/rollback.sh" <<'EOF'
#!/bin/sh
exit 1
EOF
chmod +x "$CANDIDATE_CONTROL_ROOT/rollback.sh"
if run_candidate; then
  printf '%s\n' 'release drill expected the injected rollback failure' >&2
  exit 1
fi
test -f "$DOCKER_STATE_DIR/zhangling-app-green.running"
cp "$CANDIDATE_CONTROL_ROOT/release-manifest.env" "$TMP_ROOT/expected-release-manifest.env"

(
  cd "$SOURCE_ROOT"
  APP_ROOT="$APP_ROOT" \
  CONTROL_PLANE_ROOT="$CONTROL_PLANE_ROOT" \
  DEPLOYED_MANIFEST="$APP_ROOT/rollback/deployed.env" \
  NGINX_UPSTREAM_FILE="$UPSTREAM_FILE" \
  PUBLIC_HEALTH_URL="$PUBLIC_HEALTH_URL" \
  DOCKER="$FAKE_BIN/docker" \
  RELEASE_TAG=v9.9.9 \
  COMMIT_SHA="$GIT_SHA" \
  RELEASE_RUN_ID="$WORKFLOW_RUN_ID" \
  RELEASE_RUN_ATTEMPT="$WORKFLOW_RUN_ATTEMPT" \
  EXPECTED_RELEASE_MANIFEST="$TMP_ROOT/expected-release-manifest.env" \
  bash "$BACKEND_ROOT/deployment/server/recover-partial-production-switch.sh"
)

. "$APP_ROOT/rollback/deployed.env"
test "$ACTIVE_SLOT" = green
test "$ACTIVE_PORT" = 3102
test "$ACTIVE_GIT_SHA" = "$GIT_SHA"
RECOVERED_CONTROL_ROOT="$(readlink "$CONTROL_PLANE_ROOT/current")"
test "$RECOVERED_CONTROL_ROOT" = \
  "$CONTROL_PLANE_ROOT/releases/$GIT_SHA-$WORKFLOW_RUN_ID-$WORKFLOW_RUN_ATTEMPT"
test ! -d "$CANDIDATE_CONTROL_ROOT"
test -d "$RECOVERED_CONTROL_ROOT"

assert_no_tmp_release_processes
printf '%s\n' 'BLUE_GREEN_RELEASE_DRILL_OK'
