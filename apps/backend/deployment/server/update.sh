#!/bin/bash
set -Eeuo pipefail

APP_ROOT="${APP_ROOT:-/srv/tax-app}"
ROLLBACK_ROOT="${ROLLBACK_ROOT:-$APP_ROOT/rollback}"
RELEASES_ROOT="${RELEASES_ROOT:-$APP_ROOT/releases}"
CONTROL_PLANE_ROOT="${CONTROL_PLANE_ROOT:-$APP_ROOT/control-plane}"
CONTROL_PLANE_CURRENT="${CONTROL_PLANE_CURRENT:-$CONTROL_PLANE_ROOT/current}"
CANDIDATE_CONTROL_ROOT="${CANDIDATE_CONTROL_ROOT:-}"
CANDIDATE_SOURCE_ROOT="${CANDIDATE_SOURCE_ROOT:-${CANDIDATE_CONTROL_ROOT:+$CANDIDATE_CONTROL_ROOT/source}}"
RELEASE_MANIFEST="${RELEASE_MANIFEST:-$APP_ROOT/release-manifest.env}"
GATE_EVIDENCE="${GATE_EVIDENCE:-$APP_ROOT/evidence/gate-evidence.json}"
RELEASE_EVIDENCE="${RELEASE_EVIDENCE:-$APP_ROOT/evidence/release-evidence.json}"
RELEASE_RUNTIME_ENV="${RELEASE_RUNTIME_ENV:-$APP_ROOT/release-runtime.env}"
DEPLOYED_MANIFEST="$ROLLBACK_ROOT/deployed.env"
NGINX_SITE_NAME="${NGINX_SITE_NAME:-tax.example.conf}"
NGINX_UPSTREAM_FILE="${NGINX_UPSTREAM_FILE:-/etc/nginx/conf.d/zhangling-backend-upstream.conf}"
NGINX_SITES_AVAILABLE_DIR="${NGINX_SITES_AVAILABLE_DIR:-/etc/nginx/sites-available}"
NGINX_SITES_ENABLED_DIR="${NGINX_SITES_ENABLED_DIR:-/etc/nginx/sites-enabled}"
PUBLIC_HEALTH_URL="${PUBLIC_HEALTH_URL:-https://app.tax.example/health/ready}"
OPERATIONS_EVIDENCE_DIR="${OPERATIONS_EVIDENCE_DIR:-$APP_ROOT/operations}"
DOCKER="${DOCKER:-sudo docker}"
BLUE_PORT="${BLUE_PORT:-3101}"
GREEN_PORT="${GREEN_PORT:-3102}"
LEGACY_COMPOSE_PROJECT="${LEGACY_COMPOSE_PROJECT:-zhangling-production}"
LEGACY_FRONTEND_CONTAINER_NAME="${LEGACY_FRONTEND_CONTAINER_NAME:-zhangling-frontend-t37-canary}"
PUBLIC_APP_ORIGIN="${PUBLIC_APP_ORIGIN:-${PUBLIC_HEALTH_URL%/health/ready}}"
TARGET_HOST_ID_FILE="${TARGET_HOST_ID_FILE:-/etc/machine-id}"
SWITCH_STARTED=false
SWITCH_COMPLETED=false
CANDIDATE_CONTAINER=""
ROLLBACK_MANIFEST=""
CANDIDATE_DEPLOYED_MANIFEST=""
CANDIDATE_ROLLBACK_SCRIPT=""
PROBE_PID=""
PROBE_STOP_FILE=""
PROBE_FAILURE_FILE=""
AVAILABILITY_FAILURE_THRESHOLD="${AVAILABILITY_FAILURE_THRESHOLD:-20}"

[[ "$AVAILABILITY_FAILURE_THRESHOLD" =~ ^[1-9][0-9]?$ ]]
[ "$AVAILABILITY_FAILURE_THRESHOLD" -ge 3 ]
[ "$AVAILABILITY_FAILURE_THRESHOLD" -le 50 ]

atomic_link() {
  local target="$1"
  local link="$2"
  local next_link="${link}.next.$$"
  mkdir -p "$(dirname "$link")"
  rm -f "$next_link"
  ln -s "$target" "$next_link"
  python3 -c 'import os,sys; os.replace(sys.argv[1], sys.argv[2])' "$next_link" "$link"
}

initialize_control_plane() {
  local bootstrap_root=""
  local name=""
  if [ -z "$CANDIDATE_CONTROL_ROOT" ] || [ -z "$CANDIDATE_SOURCE_ROOT" ]; then
    echo "CANDIDATE_CONTROL_ROOT_AND_SOURCE_REQUIRED" >&2
    return 1
  fi
  mkdir -p "$CONTROL_PLANE_ROOT/bootstrap" "$CONTROL_PLANE_ROOT/candidates"
  case "$(CDPATH= cd -- "$CANDIDATE_CONTROL_ROOT" && pwd -P)" in
    "$(CDPATH= cd -- "$CONTROL_PLANE_ROOT/candidates" && pwd -P)"/*) ;;
    *) echo "CANDIDATE_CONTROL_ROOT_OUTSIDE_STAGING" >&2; return 1 ;;
  esac
  for name in update.sh rollback.sh release-runtime.env release-manifest.env; do
    test -s "$CANDIDATE_CONTROL_ROOT/$name" || {
      echo "CANDIDATE_CONTROL_FILE_MISSING:$name" >&2
      return 1
    }
  done
  test -f "$CANDIDATE_SOURCE_ROOT/AI财税员工/apps/backend/docker-compose.yml" || {
    echo "CANDIDATE_SOURCE_MISSING" >&2
    return 1
  }
  CANDIDATE_ROLLBACK_SCRIPT="$CANDIDATE_CONTROL_ROOT/rollback.sh"
  CANDIDATE_DEPLOYED_MANIFEST="$CANDIDATE_CONTROL_ROOT/deployed.env"

  if [ ! -L "$CONTROL_PLANE_CURRENT" ]; then
    if [ -e "$CONTROL_PLANE_CURRENT" ]; then
      echo "CONTROL_PLANE_CURRENT_MUST_BE_SYMLINK" >&2
      return 1
    fi
    bootstrap_root="$CONTROL_PLANE_ROOT/bootstrap/initial"
    mkdir -p "$bootstrap_root"
    for name in update.sh rollback.sh release-runtime.env release-manifest.env; do
      test -s "$APP_ROOT/$name" || {
        echo "ACTIVE_CONTROL_FILE_MISSING:$name" >&2
        return 1
      }
      sudo cp -p "$APP_ROOT/$name" "$bootstrap_root/$name"
    done
    if [ -s "$DEPLOYED_MANIFEST" ]; then
      sudo cp -p "$DEPLOYED_MANIFEST" "$bootstrap_root/deployed.env"
    fi
    ln -s "$APP_ROOT" "$bootstrap_root/source"
    atomic_link "$bootstrap_root" "$CONTROL_PLANE_CURRENT"
  fi
  test -d "$CONTROL_PLANE_CURRENT" || {
    echo "ACTIVE_CONTROL_PLANE_INVALID" >&2
    return 1
  }

  # Compatibility paths resolve through one pointer, so the eventual switch is atomic.
  for name in update.sh rollback.sh release-runtime.env release-manifest.env; do
    atomic_link "$CONTROL_PLANE_CURRENT/$name" "$APP_ROOT/$name"
  done
  atomic_link "$CONTROL_PLANE_CURRENT/deployed.env" "$DEPLOYED_MANIFEST"
}

run_compose() {
  if [ ! -f "$RELEASE_RUNTIME_ENV" ]; then
    echo "release runtime environment is required: $RELEASE_RUNTIME_ENV" >&2
    return 1
  fi
  local compose_args=(-f "$COMPOSE_ROOT/docker-compose.yml")
  local central_logging_provider
  central_logging_provider="$(sudo sed -n 's/^CENTRAL_LOGGING_PROVIDER=//p' "$RELEASE_RUNTIME_ENV" | tail -n 1)"
  case "$central_logging_provider" in
    tencent_cls_loglistener)
      local cls_loglistener_compose="$COMPOSE_ROOT/docker-compose.cls-loglistener.yml"
      if [ ! -f "$cls_loglistener_compose" ]; then
        echo "CLS LogListener compose override is required" >&2
        return 1
      fi
      compose_args+=(-f "$cls_loglistener_compose")
      ;;
    ""|disabled)
      local local_operations_compose="$COMPOSE_ROOT/docker-compose.local-operations.yml"
      if [ ! -f "$local_operations_compose" ]; then
        echo "local operations compose override is required when central logging is disabled" >&2
        return 1
      fi
      compose_args+=(-f "$local_operations_compose")
      ;;
    *)
      echo "CENTRAL_LOGGING_PROVIDER_UNSUPPORTED" >&2
      return 1
      ;;
  esac
  local real_attachment_upload_enabled
  local attachment_security_scan_provider
  real_attachment_upload_enabled="$(
    sudo sed -n 's/^REAL_ATTACHMENT_UPLOAD_ENABLED=//p' "$RELEASE_RUNTIME_ENV" |
      tail -n 1
  )"
  attachment_security_scan_provider="$(
    sudo sed -n 's/^ATTACHMENT_SECURITY_SCAN_PROVIDER=//p' "$RELEASE_RUNTIME_ENV" |
      tail -n 1
  )"
  case "$real_attachment_upload_enabled" in
    true)
      case "$attachment_security_scan_provider" in
        clamav)
          local clamav_compose="$COMPOSE_ROOT/docker-compose.clamav.yml"
          if [ ! -f "$clamav_compose" ]; then
            echo "ClamAV compose override is required for ClamAV scanning" >&2
            return 1
          fi
          compose_args+=(-f "$clamav_compose")
          ;;
        restricted_file) ;;
        *) echo "ATTACHMENT_SECURITY_SCAN_PROVIDER_INVALID" >&2; return 1 ;;
      esac
      ;;
    false) ;;
    *)
      echo "REAL_ATTACHMENT_UPLOAD_ENABLED_INVALID" >&2
      return 1
      ;;
  esac
  $DOCKER compose \
    --env-file "$COMPOSE_ROOT/.env" \
    --env-file "$RELEASE_RUNTIME_ENV" \
    "${compose_args[@]}" \
    "$@"
}

detect_roots() {
  if [ -n "$CANDIDATE_SOURCE_ROOT" ] && \
      [ -f "$CANDIDATE_SOURCE_ROOT/AI财税员工/apps/backend/docker-compose.yml" ]; then
    COMPOSE_ROOT="$CANDIDATE_SOURCE_ROOT/AI财税员工/apps/backend"
    PROJECT_ROOT="$CANDIDATE_SOURCE_ROOT/AI财税员工"
  elif [ -n "$CANDIDATE_SOURCE_ROOT" ] && \
      [ -f "$CANDIDATE_SOURCE_ROOT/apps/backend/docker-compose.yml" ]; then
    COMPOSE_ROOT="$CANDIDATE_SOURCE_ROOT/apps/backend"
    PROJECT_ROOT="$CANDIDATE_SOURCE_ROOT"
  elif [ -f "$APP_ROOT/apps/backend/docker-compose.yml" ]; then
    COMPOSE_ROOT="$APP_ROOT/apps/backend"
    PROJECT_ROOT="$APP_ROOT"
  elif [ -f "$APP_ROOT/AI财税员工/apps/backend/docker-compose.yml" ]; then
    COMPOSE_ROOT="$APP_ROOT/AI财税员工/apps/backend"
    PROJECT_ROOT="$APP_ROOT/AI财税员工"
  else
    echo "apps/backend/docker-compose.yml not found under $APP_ROOT" >&2
    return 1
  fi
}

require_clean_source() {
  local source_root="$1"
  if [ ! -d "$source_root/.git" ]; then
    echo "approved Git checkout is required: $source_root" >&2
    return 1
  fi
  if [ -n "$(git -C "$source_root" status --porcelain --untracked-files=all)" ]; then
    echo "DIRTY_RELEASE_WORKTREE" >&2
    return 1
  fi
  if [ "$(git -C "$source_root" rev-parse HEAD)" != "$GIT_SHA" ]; then
    echo "RELEASE_GIT_SHA_MISMATCH" >&2
    return 1
  fi
}

validate_release_manifest() {
  if [ ! -f "$RELEASE_MANIFEST" ]; then
    echo "release-manifest.env is required" >&2
    return 1
  fi
  # shellcheck disable=SC1090
  . "$RELEASE_MANIFEST"
  : "${RELEASE_TAG:?RELEASE_TAG is required}"
  : "${GIT_SHA:?GIT_SHA is required}"
  : "${TREE_SHA:?TREE_SHA is required}"
  : "${PRODUCTION_BASE_SHA:?PRODUCTION_BASE_SHA is required}"
  : "${BACKEND_IMAGE:?BACKEND_IMAGE is required}"
  : "${FRONTEND_IMAGE:?FRONTEND_IMAGE is required}"
  : "${BACKEND_IMAGE_DIGEST:?BACKEND_IMAGE_DIGEST is required}"
  : "${FRONTEND_IMAGE_DIGEST:?FRONTEND_IMAGE_DIGEST is required}"
  : "${APPROVAL_RUN_ID:?APPROVAL_RUN_ID is required}"
  : "${APPROVAL_RECORD:?APPROVAL_RECORD is required}"
  : "${T77_RELEASE_NONCE:?T77_RELEASE_NONCE is required}"
  : "${T77_TARGET_HOST_SHA256:?T77_TARGET_HOST_SHA256 is required}"
  : "${T77_PREFLIGHT_EVIDENCE_SHA256:?T77_PREFLIGHT_EVIDENCE_SHA256 is required}"
  : "${WORKFLOW_RUN_ID:?WORKFLOW_RUN_ID is required}"
  : "${WORKFLOW_RUN_ATTEMPT:?WORKFLOW_RUN_ATTEMPT is required}"
  : "${RELEASE_ENVIRONMENT:?RELEASE_ENVIRONMENT is required}"
  : "${GATE_EVIDENCE_FILE:?GATE_EVIDENCE_FILE is required}"
  : "${RELEASE_EVIDENCE_FILE:?RELEASE_EVIDENCE_FILE is required}"
  : "${GATE_EVIDENCE_SHA256:?GATE_EVIDENCE_SHA256 is required}"
  : "${RELEASE_EVIDENCE_SHA256:?RELEASE_EVIDENCE_SHA256 is required}"
  if [ "$GATE_EVIDENCE" = "$APP_ROOT/evidence/gate-evidence.json" ]; then GATE_EVIDENCE="$APP_ROOT/evidence/$GATE_EVIDENCE_FILE"; fi
  if [ "$RELEASE_EVIDENCE" = "$APP_ROOT/evidence/release-evidence.json" ]; then RELEASE_EVIDENCE="$APP_ROOT/evidence/$RELEASE_EVIDENCE_FILE"; fi
  [[ "$GIT_SHA" =~ ^[0-9a-f]{40}$ ]]
  [[ "$TREE_SHA" =~ ^[0-9a-f]{40}$ ]]
  [[ "$PRODUCTION_BASE_SHA" =~ ^[0-9a-f]{40}$ ]]
  [[ "$GATE_EVIDENCE_SHA256" =~ ^[0-9a-f]{64}$ ]]
  [[ "$RELEASE_EVIDENCE_SHA256" =~ ^[0-9a-f]{64}$ ]]
  [[ "$T77_RELEASE_NONCE" =~ ^release-probe-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$ ]]
  [[ "$T77_TARGET_HOST_SHA256" =~ ^[0-9a-f]{64}$ ]]
  [[ "$T77_PREFLIGHT_EVIDENCE_SHA256" =~ ^[0-9a-f]{64}$ ]]
  [[ "$WORKFLOW_RUN_ID" =~ ^[1-9][0-9]{0,19}$ ]]
  [[ "$WORKFLOW_RUN_ATTEMPT" =~ ^[1-9][0-9]{0,2}$ ]]
  [ "$RELEASE_ENVIRONMENT" = production ]
  local current_host_sha256
  current_host_sha256="$(sudo sha256sum "$TARGET_HOST_ID_FILE" | awk '{print $1}')"
  [ "$current_host_sha256" = "$T77_TARGET_HOST_SHA256" ] || {
    echo "T77_TARGET_HOST_MISMATCH" >&2
    return 1
  }
  if [ "${MIGRATION_COMPATIBILITY:-}" != "backward-compatible" ]; then
    echo "RELEASE_DATABASE_MIGRATION_NOT_ROLLBACK_COMPATIBLE" >&2
    return 1
  fi
  case "$BACKEND_IMAGE" in *@"$BACKEND_IMAGE_DIGEST") ;; *) echo "BACKEND_IMAGE_DIGEST_MISMATCH" >&2; return 1;; esac
  case "$FRONTEND_IMAGE" in *@"$FRONTEND_IMAGE_DIGEST") ;; *) echo "FRONTEND_IMAGE_DIGEST_MISMATCH" >&2; return 1;; esac
  test -s "$GATE_EVIDENCE" || { echo "GATE_EVIDENCE_REQUIRED" >&2; return 1; }
  test -s "$RELEASE_EVIDENCE" || { echo "RELEASE_EVIDENCE_REQUIRED" >&2; return 1; }
  [ "$(basename "$GATE_EVIDENCE")" = "$GATE_EVIDENCE_FILE" ] || { echo "GATE_EVIDENCE_NAME_MISMATCH" >&2; return 1; }
  [ "$(basename "$RELEASE_EVIDENCE")" = "$RELEASE_EVIDENCE_FILE" ] || { echo "RELEASE_EVIDENCE_NAME_MISMATCH" >&2; return 1; }
  [ "$(sha256sum "$GATE_EVIDENCE" | awk '{print $1}')" = "$GATE_EVIDENCE_SHA256" ] || { echo "GATE_EVIDENCE_HASH_MISMATCH" >&2; return 1; }
  [ "$(sha256sum "$RELEASE_EVIDENCE" | awk '{print $1}')" = "$RELEASE_EVIDENCE_SHA256" ] || { echo "RELEASE_EVIDENCE_HASH_MISMATCH" >&2; return 1; }
  local evidence_verifier="${RELEASE_EVIDENCE_VERIFIER:-${GITHUB_WORKSPACE:-}/AI财税员工/scripts/release-evidence.mjs}"
  test -s "$evidence_verifier" || { echo "RELEASE_EVIDENCE_VERIFIER_REQUIRED" >&2; return 1; }
  node "$evidence_verifier" verify \
    --gate="$GATE_EVIDENCE" \
    --release="$RELEASE_EVIDENCE" \
    --release-sha256="$RELEASE_EVIDENCE_SHA256" \
    --release-tag="$RELEASE_TAG" \
    --commit-sha="$GIT_SHA" \
    --tree-sha="$TREE_SHA" \
    --production-base-sha="$PRODUCTION_BASE_SHA" \
    --backend-digest="$BACKEND_IMAGE_DIGEST" \
    --frontend-digest="$FRONTEND_IMAGE_DIGEST" \
    --approval-run-id="$APPROVAL_RUN_ID" >/dev/null
  if [ -n "${GITHUB_SHA:-}" ] && [ "$GITHUB_SHA" != "$(sed -n 's/^GIT_SHA=//p' "$RELEASE_MANIFEST")" ]; then
    echo "APPROVED_GIT_SHA_MISMATCH" >&2
    return 1
  fi
  if [ -n "${GITHUB_WORKSPACE:-}" ] && [ "$(git -C "$GITHUB_WORKSPACE" rev-parse HEAD^{tree})" != "$TREE_SHA" ]; then
    echo "APPROVED_TREE_SHA_MISMATCH" >&2
    return 1
  fi
}

validate_candidate_source() {
  local metadata="$CANDIDATE_CONTROL_ROOT/source.env"
  test -s "$metadata" || { echo "CANDIDATE_SOURCE_METADATA_REQUIRED" >&2; return 1; }
  [ "$(sed -n 's/^GIT_SHA=//p' "$metadata")" = "$GIT_SHA" ] || {
    echo "CANDIDATE_SOURCE_GIT_SHA_MISMATCH" >&2
    return 1
  }
  [ "$(sed -n 's/^TREE_SHA=//p' "$metadata")" = "$TREE_SHA" ] || {
    echo "CANDIDATE_SOURCE_TREE_SHA_MISMATCH" >&2
    return 1
  }
  if [ -n "${GITHUB_WORKSPACE:-}" ]; then
    require_clean_source "$GITHUB_WORKSPACE"
    [ "$(git -C "$GITHUB_WORKSPACE" rev-parse HEAD^{tree})" = "$TREE_SHA" ]
  fi
  detect_roots
  test -s "$COMPOSE_ROOT/.env" || {
    echo "CANDIDATE_BACKEND_ENV_REQUIRED" >&2
    return 1
  }
}

discover_legacy_active_container() {
  local containers=""
  local count="0"
  containers="$($DOCKER ps \
    --filter "label=com.docker.compose.project=$LEGACY_COMPOSE_PROJECT" \
    --filter "label=com.docker.compose.service=app" \
    --format '{{.ID}}')"
  count="$(printf '%s\n' "$containers" | awk 'NF { count += 1 } END { print count + 0 }')"
  if [ "$count" -ne 1 ]; then
    echo "expected one running legacy app container, found $count" >&2
    return 1
  fi
  printf '%s\n' "$containers"
}

read_deployed_value() {
  local key="$1"
  sed -n "s/^${key}=//p" "$DEPLOYED_MANIFEST" | tail -n 1
}

load_deployed_active_state() {
  local key=""
  local value=""
  for key in \
    ACTIVE_SLOT ACTIVE_PORT ACTIVE_CONTAINER ACTIVE_FRONTEND_DIR \
    ACTIVE_BACKEND_IMAGE ACTIVE_FRONTEND_IMAGE ACTIVE_GIT_SHA ACTIVE_SCHEMA_VERSION; do
    value="$(read_deployed_value "$key")"
    if [ -n "$value" ]; then
      printf -v "$key" '%s' "$value"
    fi
  done
}

load_active_state() {
  ACTIVE_SLOT=legacy
  ACTIVE_PORT=3001
  ACTIVE_CONTAINER=""
  ACTIVE_FRONTEND_CONTAINER=""
  ACTIVE_FRONTEND_DIR="$PROJECT_ROOT/apps/frontend/dist"
  ACTIVE_BACKEND_IMAGE=""
  ACTIVE_FRONTEND_IMAGE=""
  ACTIVE_GIT_SHA=unknown
  ACTIVE_SCHEMA_VERSION=unknown
  if [ -f "$DEPLOYED_MANIFEST" ]; then
    load_deployed_active_state
    if [ "$ACTIVE_GIT_SHA" != "$PRODUCTION_BASE_SHA" ]; then
      echo "PRODUCTION_BASE_SHA_CHANGED_AFTER_GATE" >&2
      return 1
    fi
  else
    ACTIVE_CONTAINER="$(discover_legacy_active_container || true)"
    if $DOCKER inspect "$LEGACY_FRONTEND_CONTAINER_NAME" >/dev/null 2>&1; then
      ACTIVE_FRONTEND_CONTAINER="$LEGACY_FRONTEND_CONTAINER_NAME"
    fi
  fi
  if [ "$ACTIVE_SLOT" = "blue" ]; then
    CANDIDATE_SLOT=green
    CANDIDATE_PORT="$GREEN_PORT"
  else
    CANDIDATE_SLOT=blue
    CANDIDATE_PORT="$BLUE_PORT"
  fi
  CANDIDATE_CONTAINER="zhangling-app-$CANDIDATE_SLOT"
  CANDIDATE_HEALTH_URL="http://127.0.0.1:$CANDIDATE_PORT/health/ready"
}

create_rollback_snapshot() {
  local snapshot_dir="$ROLLBACK_ROOT/$(date -u +%Y%m%dT%H%M%SZ)"
  local rollback_frontend_dir="$ACTIVE_FRONTEND_DIR"
  local rollback_nginx_site_file=""
  local rollback_nginx_upstream_file=""
  local rollback_control_root=""
  local rollback_source_root=""
  local rollback_runtime_env=""
  local rollback_backup_was_running=false
  rollback_control_root="$(realpath "$CONTROL_PLANE_CURRENT")"
  rollback_source_root="$rollback_control_root/source"
  rollback_runtime_env="$rollback_control_root/release-runtime.env"
  test -d "$rollback_source_root" || { echo "ROLLBACK_SOURCE_ROOT_MISSING" >&2; return 1; }
  test -s "$rollback_runtime_env" || { echo "ROLLBACK_RUNTIME_ENV_MISSING" >&2; return 1; }
  if $DOCKER ps \
      --filter "label=com.docker.compose.project=$LEGACY_COMPOSE_PROJECT" \
      --filter "label=com.docker.compose.service=backup" \
      --format '{{.ID}}' | grep -q .; then
    rollback_backup_was_running=true
  fi
  mkdir -p "$snapshot_dir"
  if [ -f "$ACTIVE_FRONTEND_DIR/index.html" ] && [ "$(basename "$ACTIVE_FRONTEND_DIR")" != "frontend" ]; then
    rollback_frontend_dir="$snapshot_dir/release/frontend"
    mkdir -p "$rollback_frontend_dir"
    cp -a "$ACTIVE_FRONTEND_DIR/." "$rollback_frontend_dir/"
  elif [ ! -f "$ACTIVE_FRONTEND_DIR/index.html" ] && [ -n "$ACTIVE_FRONTEND_CONTAINER" ]; then
    rollback_frontend_dir="$snapshot_dir/release/frontend"
    mkdir -p "$rollback_frontend_dir"
    $DOCKER cp "$ACTIVE_FRONTEND_CONTAINER:/usr/share/nginx/html/." "$rollback_frontend_dir/"
  fi
  if [ ! -f "$rollback_frontend_dir/index.html" ]; then
    echo "rollback frontend is unavailable" >&2
    return 1
  fi
  mkdir -p "$snapshot_dir/nginx"
  if sudo test -f "$NGINX_SITES_AVAILABLE_DIR/$NGINX_SITE_NAME"; then
    rollback_nginx_site_file="$snapshot_dir/nginx/site.conf"
    sudo cp "$NGINX_SITES_AVAILABLE_DIR/$NGINX_SITE_NAME" "$rollback_nginx_site_file"
    sudo chown "$(id -u):$(id -g)" "$rollback_nginx_site_file"
  fi
  if sudo test -f "$NGINX_UPSTREAM_FILE"; then
    rollback_nginx_upstream_file="$snapshot_dir/nginx/upstream.conf"
    sudo cp "$NGINX_UPSTREAM_FILE" "$rollback_nginx_upstream_file"
    sudo chown "$(id -u):$(id -g)" "$rollback_nginx_upstream_file"
  fi
  ROLLBACK_MANIFEST="$snapshot_dir/manifest.env"
  {
    printf 'ROLLBACK_ACTIVE_SLOT=%s\n' "$ACTIVE_SLOT"
    printf 'ROLLBACK_ACTIVE_PORT=%s\n' "$ACTIVE_PORT"
    printf 'ROLLBACK_ACTIVE_CONTAINER=%s\n' "$ACTIVE_CONTAINER"
    printf 'ROLLBACK_FRONTEND_DIR=%s\n' "$rollback_frontend_dir"
    printf 'ROLLBACK_BACKEND_IMAGE=%s\n' "$ACTIVE_BACKEND_IMAGE"
    printf 'ROLLBACK_FRONTEND_IMAGE=%s\n' "$ACTIVE_FRONTEND_IMAGE"
    printf 'ROLLBACK_GIT_SHA=%s\n' "$ACTIVE_GIT_SHA"
    printf 'ROLLBACK_SCHEMA_VERSION=%s\n' "$ACTIVE_SCHEMA_VERSION"
    printf 'APP_ROOT=%s\n' "$APP_ROOT"
    printf 'PUBLIC_HEALTH_URL=%s\n' "$PUBLIC_HEALTH_URL"
    printf 'NGINX_SITE_NAME=%s\n' "$NGINX_SITE_NAME"
    printf 'NGINX_UPSTREAM_FILE=%s\n' "$NGINX_UPSTREAM_FILE"
    printf 'ROLLBACK_NGINX_SITE_FILE=%s\n' "$rollback_nginx_site_file"
    printf 'ROLLBACK_NGINX_UPSTREAM_FILE=%s\n' "$rollback_nginx_upstream_file"
    printf 'ROLLBACK_CONTROL_ROOT=%s\n' "$rollback_control_root"
    printf 'ROLLBACK_SOURCE_ROOT=%s\n' "$rollback_source_root"
    printf 'ROLLBACK_RUNTIME_ENV=%s\n' "$rollback_runtime_env"
    printf 'ROLLBACK_BACKUP_WAS_RUNNING=%s\n' "$rollback_backup_was_running"
  } > "$ROLLBACK_MANIFEST"
  cp "$ROLLBACK_MANIFEST" "$ROLLBACK_ROOT/latest.env"
}

create_database_backup() {
  if [ -n "$ACTIVE_CONTAINER" ] && $DOCKER inspect "$ACTIVE_CONTAINER" >/dev/null 2>&1; then
    cd "$COMPOSE_ROOT"
    run_compose run --rm --no-deps storage-init >/dev/null
    if ! run_compose run --rm --no-deps app \
      node apps/backend/scripts/backup-database.mjs --reason=pre-deploy >/dev/null; then
      echo "PRODUCTION_ENCRYPTED_BACKUP_FAILED" >&2
      return 1
    fi
    echo "PRODUCTION_ENCRYPTED_BACKUP_OK"
    return 0
  fi
  if [ "${ALLOW_INITIAL_DEPLOY_WITHOUT_BACKUP:-false}" = "true" ]; then
    echo ">>> initial deployment explicitly allowed without a prior database"
    return 0
  fi
  echo "running active application is required for pre-deploy database backup" >&2
  return 1
}

pull_and_verify_images() {
  $DOCKER pull "$BACKEND_IMAGE"
  $DOCKER pull "$FRONTEND_IMAGE"
  [ "$($DOCKER image inspect "$BACKEND_IMAGE" --format '{{index .RepoDigests 0}}' | sed 's/.*@//')" = "$BACKEND_IMAGE_DIGEST" ]
  [ "$($DOCKER image inspect "$FRONTEND_IMAGE" --format '{{index .RepoDigests 0}}' | sed 's/.*@//')" = "$FRONTEND_IMAGE_DIGEST" ]
}

extract_frontend_release() {
  RELEASE_DIR="$RELEASES_ROOT/$GIT_SHA"
  FRONTEND_RELEASE_DIR="$RELEASE_DIR/frontend"
  rm -rf "$RELEASE_DIR"
  mkdir -p "$FRONTEND_RELEASE_DIR"
  local container_id
  container_id="$($DOCKER create "$FRONTEND_IMAGE")"
  $DOCKER cp "$container_id:/usr/share/nginx/html/." "$FRONTEND_RELEASE_DIR/"
  $DOCKER rm "$container_id" >/dev/null
}

start_candidate() {
  cd "$COMPOSE_ROOT"
  $DOCKER rm -f "$CANDIDATE_CONTAINER" >/dev/null 2>&1 || true
  export BACKEND_IMAGE FRONTEND_IMAGE
  run_compose run -d --no-deps \
    --name "$CANDIDATE_CONTAINER" \
    -p "127.0.0.1:$CANDIDATE_PORT:3001" app >/dev/null
  $DOCKER update --restart=unless-stopped "$CANDIDATE_CONTAINER" >/dev/null
  [ "$($DOCKER inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$CANDIDATE_CONTAINER")" = "unless-stopped" ]
}

health_check_url() {
  local url="$1"
  local label="$2"
  local response=""
  for attempt in $(seq 1 40); do
    if response="$(curl -sS --max-time 35 "$url")" && \
        printf '%s' "$response" | grep -q '"status":"ready"'; then
      return 0
    fi
    echo "$label health check waiting ($attempt/40)"
    sleep 1
  done
  echo "$label readiness failed: $url" >&2
  if [ -n "$response" ]; then
    echo "CANDIDATE_READINESS_RESPONSE_BEGIN" >&2
    printf '%s\n' "$response" | redact_candidate_diagnostics >&2
    echo "CANDIDATE_READINESS_RESPONSE_END" >&2
  fi
  return 1
}

redact_candidate_diagnostics() {
  sed -E \
    -e 's/([[:alnum:]_]*(KEY|SECRET|PASSWORD|TOKEN|AUTHORIZATION|CREDENTIAL)[[:alnum:]_]*)[=:][^[:space:],}\]]+/\1=REDACTED/Ig' \
    -e 's/(Bearer[[:space:]]+)[^[:space:]]+/\1REDACTED/Ig' \
    -e 's#(postgres(ql)?://)[^[:space:]]+#\1REDACTED#Ig'
}

emit_candidate_failure_diagnostics() {
  if [ -z "$CANDIDATE_CONTAINER" ] || ! $DOCKER inspect "$CANDIDATE_CONTAINER" >/dev/null 2>&1; then
    return 0
  fi
  echo "CANDIDATE_STARTUP_DIAGNOSTICS_BEGIN container=$CANDIDATE_CONTAINER" >&2
  $DOCKER inspect \
    --format 'candidate_state exit={{.State.ExitCode}} oom_killed={{.State.OOMKilled}} error={{.State.Error}} finished_at={{.State.FinishedAt}} restart_count={{.RestartCount}}' \
    "$CANDIDATE_CONTAINER" 2>&1 | redact_candidate_diagnostics >&2 || true
  $DOCKER logs --tail 200 "$CANDIDATE_CONTAINER" 2>&1 | redact_candidate_diagnostics >&2 || true
  echo "CANDIDATE_STARTUP_DIAGNOSTICS_END container=$CANDIDATE_CONTAINER" >&2
}

verify_public_frontend() {
  local path=""
  local response=""
  local asset_path=""
  local asset_url=""
  for path in /login /app/customer /app/internal /app/internal/org-admin /app/platform; do
    response="$(curl -fsSL "$PUBLIC_APP_ORIGIN$path")"
    if ! printf '%s' "$response" | grep -Eqi '<!doctype html|<html'; then
      echo "public frontend verification failed: $path" >&2
      return 1
    fi
    asset_path="$(printf '%s' "$response" | grep -Eo '<script[^>]+src="[^"]+\.js[^"]*"' | head -n 1 | sed -E 's/.*src="([^"]+)"/\1/')"
    if [ -z "$asset_path" ]; then
      echo "public frontend script src is missing: $path" >&2
      return 1
    fi
    case "$asset_path" in
      http://*|https://*) asset_url="$asset_path" ;;
      /*) asset_url="$PUBLIC_APP_ORIGIN$asset_path" ;;
      *) asset_url="$PUBLIC_APP_ORIGIN/$asset_path" ;;
    esac
    curl -fsS "$asset_url" >/dev/null
  done
}

start_availability_probe() {
  PROBE_STOP_FILE="$(mktemp)"
  PROBE_FAILURE_FILE="$(mktemp)"
  rm -f "$PROBE_STOP_FILE" "$PROBE_FAILURE_FILE"
  (
    consecutive_failures=0
    trap - ERR EXIT
    while [ ! -f "$PROBE_STOP_FILE" ]; do
      if curl -fsS "${PUBLIC_HEALTH_URL}?availability_probe=1" >/dev/null 2>&1; then
        consecutive_failures=0
      else
        consecutive_failures=$((consecutive_failures + 1))
        if [ "$consecutive_failures" -ge "$AVAILABILITY_FAILURE_THRESHOLD" ]; then
          printf 'failed\n' >> "$PROBE_FAILURE_FILE"
          break
        fi
      fi
      sleep 0.2
    done
  ) &
  PROBE_PID=$!
}

cleanup_availability_probe() {
  local probe_ppid=""
  local attempt=""
  if [ -n "$PROBE_STOP_FILE" ]; then
    touch "$PROBE_STOP_FILE" 2>/dev/null || true
  fi
  if [ -n "$PROBE_PID" ]; then
    for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      if ! kill -0 "$PROBE_PID" >/dev/null 2>&1; then
        break
      fi
      sleep 0.05
    done
    if kill -0 "$PROBE_PID" >/dev/null 2>&1; then
      probe_ppid="$(ps -o ppid= -p "$PROBE_PID" 2>/dev/null | tr -d '[:space:]')"
      if [ "$probe_ppid" = "$$" ]; then
        kill "$PROBE_PID" >/dev/null 2>&1 || true
      fi
    fi
    wait "$PROBE_PID" >/dev/null 2>&1 || true
  fi
  if [ -n "$PROBE_STOP_FILE" ]; then rm -f "$PROBE_STOP_FILE"; fi
  if [ -n "$PROBE_FAILURE_FILE" ]; then rm -f "$PROBE_FAILURE_FILE"; fi
  PROBE_PID=""
  PROBE_STOP_FILE=""
  PROBE_FAILURE_FILE=""
}

stop_availability_probe() {
  local interrupted=false
  if [ -n "$PROBE_FAILURE_FILE" ] && [ -s "$PROBE_FAILURE_FILE" ]; then
    interrupted=true
  fi
  cleanup_availability_probe
  if [ "$interrupted" = true ]; then
    echo "PUBLIC_HEALTH_INTERRUPTED_DURING_RELEASE" >&2
    return 1
  fi
}

render_nginx_site_with_active_tls() {
  local release_site="$1"
  local active_site="$2"
  local rendered_site="$3"
  python3 - "$release_site" "$active_site" "$rendered_site" <<'PY'
from pathlib import Path
import re
import sys

release_path = Path(sys.argv[1])
active_path = Path(sys.argv[2])
output_path = Path(sys.argv[3])


def server_blocks(text):
    lines = text.splitlines(keepends=True)
    blocks = []
    index = 0
    while index < len(lines):
        if not re.match(r'^\s*server\s*\{', lines[index]):
            index += 1
            continue
        start = index
        depth = 0
        while index < len(lines):
            code = lines[index].split('#', 1)[0]
            depth += code.count('{') - code.count('}')
            index += 1
            if depth == 0:
                break
        if depth != 0:
            raise SystemExit('NGINX_SERVER_BLOCK_UNBALANCED')
        blocks.append((start, index))
    return lines, blocks


def server_names(block_lines):
    names = set()
    for line in block_lines:
        match = re.match(r'^\s*server_name\s+([^;]+);', line)
        if match:
            names.update(value for value in match.group(1).split() if value and value != '_')
    return names


def directive(block_lines, name):
    pattern = re.compile(rf'^\s*{re.escape(name)}\s+[^;]+;\s*$')
    return next((line.strip() for line in block_lines if pattern.match(line)), '')


def tls_includes(block_lines):
    result = []
    for line in block_lines:
        stripped = line.strip()
        if re.match(r'^include\s+[^;]+;\s*$', stripped) and (
            'ssl' in stripped.lower() or 'letsencrypt' in stripped.lower()
        ):
            result.append(stripped)
    return result


release_text = release_path.read_text(encoding='utf-8')
active_text = active_path.read_text(encoding='utf-8')
release_lines, release_blocks = server_blocks(release_text)
active_lines, active_blocks = server_blocks(active_text)
tls_fallback_names = {'tax.example': {'www.tax.example'}}

active_tls = []
for start, end in active_blocks:
    block = active_lines[start:end]
    names = server_names(block)
    certificate = directive(block, 'ssl_certificate')
    key = directive(block, 'ssl_certificate_key')
    if names:
        active_tls.append({
            'names': names,
            'certificate': certificate,
            'key': key,
            'includes': tls_includes(block),
            'dhparam': directive(block, 'ssl_dhparam'),
        })

for start, end in reversed(release_blocks):
    block = release_lines[start:end]
    if not any(re.match(r'^\s*listen\s+[^;]*\bssl\b[^;]*;', line) for line in block):
        continue
    names = server_names(block)
    matches = [item for item in active_tls if names & item['names']]
    if not matches:
        fallback_names = set().union(*(tls_fallback_names.get(name, set()) for name in names))
        matches = [item for item in active_tls if fallback_names & item['names']]
        if matches:
            print(
                'ACTIVE_TLS_SERVER_BLOCK_FALLBACK names='
                + ','.join(sorted(names))
                + ' fallback_names='
                + ','.join(sorted(fallback_names))
            )
    if not matches:
        print('ACTIVE_TLS_SERVER_BLOCK_MISSING names=' + ','.join(sorted(names)), file=sys.stderr)
        raise SystemExit(1)
    selected = max(matches, key=lambda item: len(names & item['names']))
    if not selected['certificate'] or not selected['key']:
        print('ACTIVE_TLS_CERTIFICATE_DIRECTIVES_MISSING names=' + ','.join(sorted(names)), file=sys.stderr)
        raise SystemExit(1)

    rendered = []
    for line in block:
        indent = line[: len(line) - len(line.lstrip())]
        if re.match(r'^\s*ssl_certificate\s+', line):
            rendered.append(indent + selected['certificate'] + '\n')
        elif re.match(r'^\s*ssl_certificate_key\s+', line):
            rendered.append(indent + selected['key'] + '\n')
        elif re.match(r'^\s*include\s+[^;]*(?:ssl|letsencrypt)[^;]*;', line, re.IGNORECASE):
            rendered.extend(indent + value + '\n' for value in selected['includes'])
        elif re.match(r'^\s*ssl_dhparam\s+', line):
            if selected['dhparam']:
                rendered.append(indent + selected['dhparam'] + '\n')
        else:
            rendered.append(line)
    release_lines[start:end] = rendered

output_path.write_text(''.join(release_lines), encoding='utf-8')
print('NGINX_RELEASE_ROUTES_WITH_ACTIVE_TLS_RENDERED')
PY
}

install_nginx_switch() {
  local nginx_source="$COMPOSE_ROOT/deployment/nginx/$NGINX_SITE_NAME"
  local upstream_tmp
  local nginx_site_tmp
  local active_nginx_site
  sudo bash "$COMPOSE_ROOT/scripts/check-tls-certificates.sh"
  if [ ! -s "$nginx_source" ]; then
    echo "NGINX_RELEASE_SITE_CONFIG_MISSING: $nginx_source" >&2
    return 1
  fi
  upstream_tmp="$(mktemp)"
  nginx_site_tmp="$(mktemp)"
  {
    echo 'upstream zhangling_backend {'
    echo "    server 127.0.0.1:$CANDIDATE_PORT;"
    echo '    keepalive 32;'
    echo '}'
  } > "$upstream_tmp"
  active_nginx_site="$(sed -n 's/^ROLLBACK_NGINX_SITE_FILE=//p' "$ROLLBACK_MANIFEST" | tail -n 1)"
  if [ -n "$active_nginx_site" ] && [ -f "$active_nginx_site" ]; then
    render_nginx_site_with_active_tls "$nginx_source" "$active_nginx_site" "$nginx_site_tmp"
  elif sudo test -f "$NGINX_SITES_AVAILABLE_DIR/$NGINX_SITE_NAME"; then
    echo "NGINX_ACTIVE_SITE_SNAPSHOT_MISSING" >&2
    return 1
  else
    cp "$nginx_source" "$nginx_site_tmp"
  fi

  SWITCH_STARTED=true
  ln -sfn "$RELEASE_DIR" "$APP_ROOT/current"
  sudo mkdir -p "$NGINX_SITES_AVAILABLE_DIR" "$NGINX_SITES_ENABLED_DIR" "$(dirname "$NGINX_UPSTREAM_FILE")"
  sudo install -m 0644 "$upstream_tmp" "$NGINX_UPSTREAM_FILE"
  sudo install -m 0644 "$nginx_site_tmp" "$NGINX_SITES_AVAILABLE_DIR/$NGINX_SITE_NAME"
  sudo ln -sfn "$NGINX_SITES_AVAILABLE_DIR/$NGINX_SITE_NAME" "$NGINX_SITES_ENABLED_DIR/$NGINX_SITE_NAME"
  sudo nginx -t
  sudo nginx -s reload
  rm -f "$upstream_tmp" "$nginx_site_tmp"
  SWITCH_COMPLETED=true
}

write_deployed_manifest() {
  local schema_version
  local promoted_root="$CONTROL_PLANE_ROOT/releases/$GIT_SHA-$WORKFLOW_RUN_ID-$WORKFLOW_RUN_ATTEMPT"
  schema_version="$($DOCKER exec "$CANDIDATE_CONTAINER" node -e "import('./apps/backend/server/db/schema.js').then(m=>console.log(Math.max(...m.FOUNDATION_MIGRATIONS.map(x=>x.version))))")"
  {
    printf 'DEPLOYED_AT=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'RELEASE_TAG=%s\n' "$RELEASE_TAG"
    printf 'APPROVAL_RUN_ID=%s\n' "$APPROVAL_RUN_ID"
    printf 'ACTIVE_SLOT=%s\n' "$CANDIDATE_SLOT"
    printf 'ACTIVE_PORT=%s\n' "$CANDIDATE_PORT"
    printf 'ACTIVE_CONTAINER=%s\n' "$CANDIDATE_CONTAINER"
    printf 'ACTIVE_FRONTEND_DIR=%s\n' "$FRONTEND_RELEASE_DIR"
    printf 'ACTIVE_BACKEND_IMAGE=%s\n' "$BACKEND_IMAGE"
    printf 'ACTIVE_FRONTEND_IMAGE=%s\n' "$FRONTEND_IMAGE"
    printf 'ACTIVE_GIT_SHA=%s\n' "$GIT_SHA"
    printf 'ACTIVE_SCHEMA_VERSION=%s\n' "$schema_version"
    printf 'BACKEND_IMAGE_DIGEST=%s\n' "$BACKEND_IMAGE_DIGEST"
    printf 'FRONTEND_IMAGE_DIGEST=%s\n' "$FRONTEND_IMAGE_DIGEST"
    printf 'ACTIVE_CONTROL_ROOT=%s\n' "$promoted_root"
    printf 'ACTIVE_SOURCE_ROOT=%s\n' "$promoted_root/source"
    printf 'ACTIVE_RUNTIME_ENV=%s\n' "$promoted_root/release-runtime.env"
  } > "$CANDIDATE_DEPLOYED_MANIFEST"
}

promote_candidate_control_plane() {
  local releases_dir="$CONTROL_PLANE_ROOT/releases"
  local promoted_root="$releases_dir/$GIT_SHA-$WORKFLOW_RUN_ID-$WORKFLOW_RUN_ATTEMPT"
  local next_link="${CONTROL_PLANE_CURRENT}.next.$$"
  mkdir -p "$releases_dir"
  test ! -e "$promoted_root" || {
    echo "CONTROL_PLANE_RELEASE_ALREADY_EXISTS" >&2
    return 1
  }
  cd "$APP_ROOT"
  mv "$CANDIDATE_CONTROL_ROOT" "$promoted_root"
  CANDIDATE_CONTROL_ROOT="$promoted_root"
  CANDIDATE_SOURCE_ROOT="$promoted_root/source"
  CANDIDATE_DEPLOYED_MANIFEST="$promoted_root/deployed.env"
  CANDIDATE_ROLLBACK_SCRIPT="$promoted_root/rollback.sh"
  rm -f "$next_link"
  ln -s "$promoted_root" "$next_link"
  python3 -c 'import os,sys; os.replace(sys.argv[1], sys.argv[2])' \
    "$next_link" "$CONTROL_PLANE_CURRENT"
  sync
  [ "$(readlink "$CONTROL_PLANE_CURRENT")" = "$promoted_root" ] || {
    echo "CONTROL_PLANE_PROMOTION_FAILED" >&2
    return 1
  }
}

retire_previous_application() {
  if [ -n "$ACTIVE_CONTAINER" ] && [ "$ACTIVE_CONTAINER" != "$CANDIDATE_CONTAINER" ] && \
      $DOCKER inspect "$ACTIVE_CONTAINER" >/dev/null 2>&1; then
    $DOCKER stop "$ACTIVE_CONTAINER" >/dev/null
  fi
}

start_backup_sidecar() {
  local backup_container=""
  local backup_health_status=""
  run_compose up -d --no-deps backup
  backup_container="$(run_compose ps -q backup)"
  if [ -z "$backup_container" ]; then
    echo "PRODUCTION_BACKUP_SIDECAR_CONTAINER_MISSING" >&2
    return 1
  fi
  for attempt in $(seq 1 24); do
    if run_compose exec -T backup node apps/backend/scripts/backup-status.mjs >/dev/null; then
      backup_health_status="$($DOCKER inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$backup_container")"
      if [ "$backup_health_status" = "healthy" ]; then
        echo "PRODUCTION_BACKUP_SIDECAR_HEALTHY"
        return 0
      fi
    fi
    echo "backup sidecar status waiting ($attempt/24) health=${backup_health_status:-unknown}"
    sleep 5
  done
  echo "PRODUCTION_BACKUP_SIDECAR_NOT_READY" >&2
  return 1
}

check_production_operations() {
  DOCKER="$DOCKER" \
  PUBLIC_HEALTH_URL="$PUBLIC_HEALTH_URL" \
  EVIDENCE_DIR="$OPERATIONS_EVIDENCE_DIR" \
    bash "$COMPOSE_ROOT/scripts/check-production-operations.sh"
  test -s "$OPERATIONS_EVIDENCE_DIR/production-operations-latest.json"
}

read_runtime_value() {
  local key="$1"
  local value
  value="$(sudo sed -n "s/^${key}=//p" "$RELEASE_RUNTIME_ENV" | tail -n 1)"
  if [ -z "$value" ] || printf '%s' "$value" | grep -q '[[:cntrl:]]'; then
    echo "T77_RUNTIME_VALUE_INVALID:$key" >&2
    return 1
  fi
  printf '%s\n' "$value"
}

t77_enhanced_mode_enabled() {
  case "$(read_runtime_value T77_ENHANCED_MODE)" in
    true) return 0 ;;
    false) return 1 ;;
    *)
      echo "T77_ENHANCED_MODE_INVALID" >&2
      exit 1
      ;;
  esac
}

run_t77_live_validation() {
  local phase="$1"
  local probe_url="$2"
  local output_dir="$OPERATIONS_EVIDENCE_DIR/t77-live/$T77_RELEASE_NONCE/$phase"
  local script="$COMPOSE_ROOT/scripts/run-t77-live-validation.sh"
  local key
  local value
  local env_args=()
  test -x "$script" || {
    echo "T77_LIVE_VALIDATION_SCRIPT_MISSING" >&2
    return 1
  }
  for key in \
    T77_SECRET_HOST_PATH T77_COMMIT_SHA T77_WORKFLOW_RUN_ID \
    T77_WORKFLOW_RUN_ATTEMPT T77_RELEASE_ENVIRONMENT \
    T77_EXPECTED_TARGET_HOST_SHA256 T77_EXTERNAL_EVIDENCE_MAX_AGE_SECONDS \
    CLS_LOGLISTENER_EVIDENCE_MAX_AGE_SECONDS T77_APPROVED_PUBLIC_HEALTH_URL \
    OBJECT_STORAGE_ENDPOINT OBJECT_STORAGE_BUCKET OBJECT_STORAGE_REGION \
    ALERT_WEBHOOK_APPROVED_HOSTNAMES ALERT_RECEIPT_PUBLIC_KEY_PATH \
    CLS_LOGLISTENER_COLLECTION_CONFIG_PATH CLS_REGION CLS_LOGSET_ID \
    CLS_TOPIC_ID CLS_MACHINE_GROUP_ID CLS_COLLECTION_CONFIG_ID \
    LOG_RETENTION_DAYS; do
    value="$(read_runtime_value "$key")"
    env_args+=("$key=$value")
  done
  env_args+=("T77_RELEASE_NONCE=$T77_RELEASE_NONCE")
  [ "$(read_runtime_value T77_COMMIT_SHA)" = "$GIT_SHA" ]
  [ "$(read_runtime_value T77_WORKFLOW_RUN_ID)" = "$WORKFLOW_RUN_ID" ]
  [ "$(read_runtime_value T77_WORKFLOW_RUN_ATTEMPT)" = "$WORKFLOW_RUN_ATTEMPT" ]
  [ "$(read_runtime_value T77_RELEASE_ENVIRONMENT)" = "$RELEASE_ENVIRONMENT" ]
  [ "$(read_runtime_value T77_EXPECTED_TARGET_HOST_SHA256)" = "$T77_TARGET_HOST_SHA256" ]
  sudo -n env "${env_args[@]}" \
    bash "$script" \
      --phase "$phase" \
      --probe-url "$probe_url" \
      --output-dir "$output_dir"
  sudo test -s "$output_dir/t77-$phase-validation.json"
}

validate_predeploy_t77_evidence() {
  local preflight_summary="$OPERATIONS_EVIDENCE_DIR/t77-live/$T77_RELEASE_NONCE/preflight/t77-preflight-validation.json"
  local deploy_input_summary="$OPERATIONS_EVIDENCE_DIR/t77-live/$T77_RELEASE_NONCE/deploy-input/$WORKFLOW_RUN_ATTEMPT/t77-deploy-input-validation.json"
  local deploy_input_expected
  sudo test -s "$preflight_summary" || {
    echo "T77_PREFLIGHT_EVIDENCE_MISSING" >&2
    return 1
  }
  [ "$(sudo sha256sum "$preflight_summary" | awk '{print $1}')" = "$T77_PREFLIGHT_EVIDENCE_SHA256" ] || {
    echo "T77_PREFLIGHT_EVIDENCE_HASH_MISMATCH" >&2
    return 1
  }
  deploy_input_expected="$(read_runtime_value T77_DEPLOY_INPUT_EVIDENCE_SHA256)"
  [[ "$deploy_input_expected" =~ ^[0-9a-f]{64}$ ]]
  sudo test -s "$deploy_input_summary" || {
    echo "T77_DEPLOY_INPUT_EVIDENCE_MISSING" >&2
    return 1
  }
  [ "$(sudo sha256sum "$deploy_input_summary" | awk '{print $1}')" = "$deploy_input_expected" ] || {
    echo "T77_DEPLOY_INPUT_EVIDENCE_HASH_MISMATCH" >&2
    return 1
  }
}

finalize_t77_live_evidence() {
  local evidence_root="$OPERATIONS_EVIDENCE_DIR/t77-live/$T77_RELEASE_NONCE"
  local operations_file="$OPERATIONS_EVIDENCE_DIR/production-operations-latest.json"
  local preflight="$evidence_root/preflight/t77-preflight-validation.json"
  local deploy_input="$evidence_root/deploy-input/$WORKFLOW_RUN_ATTEMPT/t77-deploy-input-validation.json"
  local candidate="$evidence_root/candidate/t77-candidate-validation.json"
  local post_switch="$evidence_root/post-switch/t77-post-switch-validation.json"
  sudo node --input-type=module - \
    "$operations_file" "$preflight" "$deploy_input" "$candidate" "$post_switch" \
    "$T77_RELEASE_NONCE" "$GIT_SHA" "$WORKFLOW_RUN_ID" "$WORKFLOW_RUN_ATTEMPT" \
    "$RELEASE_ENVIRONMENT" "$T77_TARGET_HOST_SHA256" <<'NODE'
import crypto from 'node:crypto';
import fs from 'node:fs';

const [
  operationsPath, preflightPath, deployInputPath, candidatePath, postSwitchPath,
  releaseNonce, commitSha, workflowRunId, workflowRunAttempt, environment,
  targetHostSha256
] = process.argv.slice(2);
const paths = {
  preflight: preflightPath,
  deployInput: deployInputPath,
  candidate: candidatePath,
  postSwitch: postSwitchPath
};
const read = (path) => JSON.parse(fs.readFileSync(path, 'utf8'));
const hash = (path) => crypto.createHash('sha256').update(fs.readFileSync(path)).digest('hex');
const phases = Object.fromEntries(Object.entries(paths).map(([name, path]) => {
  const record = read(path);
  const expectedPhase = name === 'deployInput' ? 'deploy-input'
    : name === 'postSwitch' ? 'post-switch'
      : name;
  if (record.releaseNonce !== releaseNonce
    || record.commitSha !== commitSha
    || record.workflowRunId !== workflowRunId
    || record.workflowRunAttempt !== Number(workflowRunAttempt)
    || record.environment !== environment
    || record.targetHostSha256 !== targetHostSha256
    || record.phase !== expectedPhase) {
    throw new Error(`T77_FINAL_EVIDENCE_BINDING_MISMATCH:${name}`);
  }
  return [name, { sha256: hash(path), record }];
}));
const operations = read(operationsPath);
if (operations?.ok !== true || !operations.checks) {
  throw new Error('T77_OPERATIONS_EVIDENCE_INVALID');
}
operations.checks.t77LiveValidation = {
  ok: true,
  releaseNonce,
  commitSha,
  workflowRunId,
  workflowRunAttempt: Number(workflowRunAttempt),
  environment,
  targetHostSha256,
  phases
};
const temporary = `${operationsPath}.t77-${process.pid}.tmp`;
fs.writeFileSync(temporary, `${JSON.stringify(operations, null, 2)}\n`, {
  mode: 0o600,
  flag: 'wx'
});
fs.renameSync(temporary, operationsPath);
NODE
  sudo chmod 0600 "$operations_file"
  {
    printf 'T77_RELEASE_NONCE=%s\n' "$T77_RELEASE_NONCE"
    printf 'T77_TARGET_HOST_SHA256=%s\n' "$T77_TARGET_HOST_SHA256"
    printf 'T77_PREFLIGHT_EVIDENCE_SHA256=%s\n' "$(sudo sha256sum "$preflight" | awk '{print $1}')"
    printf 'T77_DEPLOY_INPUT_EVIDENCE_SHA256=%s\n' "$(sudo sha256sum "$deploy_input" | awk '{print $1}')"
    printf 'T77_CANDIDATE_EVIDENCE_SHA256=%s\n' "$(sudo sha256sum "$candidate" | awk '{print $1}')"
    printf 'T77_POST_SWITCH_EVIDENCE_SHA256=%s\n' "$(sudo sha256sum "$post_switch" | awk '{print $1}')"
  } >> "$CANDIDATE_DEPLOYED_MANIFEST"
}

retire_legacy_containers() {
  DOCKER="$DOCKER" \
  PUBLIC_HEALTH_URL="$PUBLIC_HEALTH_URL" \
  EVIDENCE_DIR="$OPERATIONS_EVIDENCE_DIR" \
    bash "$COMPOSE_ROOT/scripts/retire-legacy-containers.sh" --execute
  test -s "$OPERATIONS_EVIDENCE_DIR/legacy-container-cleanup-latest.json"
}

automatic_rollback() {
  local exit_code=$?
  trap - ERR
  cleanup_availability_probe
  echo ">>> deployment failed; starting automatic_rollback" >&2
  emit_candidate_failure_diagnostics
  if [ "$SWITCH_STARTED" = "true" ] && [ -n "$ROLLBACK_MANIFEST" ]; then
    if ROLLBACK_MANIFEST="$ROLLBACK_MANIFEST" \
        CONTROL_PLANE_ROOT="$CONTROL_PLANE_ROOT" \
        CONTROL_PLANE_CURRENT="$CONTROL_PLANE_CURRENT" \
        "$CANDIDATE_ROLLBACK_SCRIPT"; then
      if [ -n "$CANDIDATE_CONTAINER" ]; then
        $DOCKER rm -f "$CANDIDATE_CONTAINER" >/dev/null 2>&1 || true
      fi
    else
      echo "AUTOMATIC_ROLLBACK_FAILED_CANDIDATE_RETAINED" >&2
    fi
  elif [ -n "$CANDIDATE_CONTAINER" ]; then
    $DOCKER rm -f "$CANDIDATE_CONTAINER" >/dev/null 2>&1 || true
  fi
  exit "$exit_code"
}
trap 'automatic_rollback' ERR
trap 'cleanup_availability_probe' EXIT

validate_release_manifest
mkdir -p "$ROLLBACK_ROOT" "$RELEASES_ROOT"
initialize_control_plane
detect_roots
validate_predeploy_t77_evidence
load_active_state
create_rollback_snapshot
validate_candidate_source
pull_and_verify_images
create_database_backup
extract_frontend_release
start_candidate
health_check_url "$CANDIDATE_HEALTH_URL" candidate
if t77_enhanced_mode_enabled; then
  run_t77_live_validation candidate "$CANDIDATE_HEALTH_URL"
fi
start_availability_probe
install_nginx_switch
health_check_url "$PUBLIC_HEALTH_URL" public
if t77_enhanced_mode_enabled; then
  run_t77_live_validation post-switch "$PUBLIC_HEALTH_URL"
fi
verify_public_frontend
stop_availability_probe
write_deployed_manifest

export BACKEND_IMAGE FRONTEND_IMAGE
start_backup_sidecar
retire_previous_application
check_production_operations
retire_legacy_containers
check_production_operations
if t77_enhanced_mode_enabled; then
  finalize_t77_live_evidence
fi
promote_candidate_control_plane

trap - ERR
cleanup_availability_probe
trap - EXIT
echo ">>> blue-green deploy success: $RELEASE_TAG $GIT_SHA $CANDIDATE_SLOT $BACKEND_IMAGE_DIGEST $FRONTEND_IMAGE_DIGEST"
