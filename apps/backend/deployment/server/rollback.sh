#!/bin/bash
set -Eeuo pipefail

APP_ROOT="${APP_ROOT:-/srv/tax-app}"
ROLLBACK_ROOT="${ROLLBACK_ROOT:-$APP_ROOT/rollback}"
CONTROL_PLANE_ROOT="${CONTROL_PLANE_ROOT:-$APP_ROOT/control-plane}"
CONTROL_PLANE_CURRENT="${CONTROL_PLANE_CURRENT:-$CONTROL_PLANE_ROOT/current}"
ROLLBACK_MANIFEST="${ROLLBACK_MANIFEST:-$ROLLBACK_ROOT/latest.env}"
DEPLOYED_MANIFEST="$ROLLBACK_ROOT/deployed.env"
PUBLIC_HEALTH_URL="${PUBLIC_HEALTH_URL:-https://app.tax.example/health/ready}"
PUBLIC_APP_ORIGIN="${PUBLIC_APP_ORIGIN:-${PUBLIC_HEALTH_URL%/health/ready}}"
NGINX_SITE_NAME="${NGINX_SITE_NAME:-tax.example.conf}"
NGINX_UPSTREAM_FILE="${NGINX_UPSTREAM_FILE:-/etc/nginx/conf.d/zhangling-backend-upstream.conf}"
NGINX_SITES_AVAILABLE_DIR="${NGINX_SITES_AVAILABLE_DIR:-/etc/nginx/sites-available}"
NGINX_SITES_ENABLED_DIR="${NGINX_SITES_ENABLED_DIR:-/etc/nginx/sites-enabled}"
DOCKER="${DOCKER:-sudo docker}"
CURRENT_ACTIVE_CONTAINER=""

if [ -f "$DEPLOYED_MANIFEST" ]; then
  CURRENT_ACTIVE_CONTAINER="$(sed -n 's/^ACTIVE_CONTAINER=//p' "$DEPLOYED_MANIFEST")"
fi

if [ ! -f "$ROLLBACK_MANIFEST" ]; then
  echo "rollback manifest is required: $ROLLBACK_MANIFEST" >&2
  exit 1
fi
# shellcheck disable=SC1090
. "$ROLLBACK_MANIFEST"

: "${ROLLBACK_ACTIVE_SLOT:?ROLLBACK_ACTIVE_SLOT is required}"
: "${ROLLBACK_ACTIVE_PORT:?ROLLBACK_ACTIVE_PORT is required}"
: "${ROLLBACK_FRONTEND_DIR:?ROLLBACK_FRONTEND_DIR is required}"
: "${ROLLBACK_CONTROL_ROOT:?ROLLBACK_CONTROL_ROOT is required}"
: "${ROLLBACK_SOURCE_ROOT:?ROLLBACK_SOURCE_ROOT is required}"
: "${ROLLBACK_RUNTIME_ENV:?ROLLBACK_RUNTIME_ENV is required}"
: "${ROLLBACK_BACKUP_WAS_RUNNING:?ROLLBACK_BACKUP_WAS_RUNNING is required}"

detect_rollback_compose_root() {
  if [ -f "$ROLLBACK_SOURCE_ROOT/AI财税员工/apps/backend/docker-compose.yml" ]; then
    ROLLBACK_COMPOSE_ROOT="$ROLLBACK_SOURCE_ROOT/AI财税员工/apps/backend"
  elif [ -f "$ROLLBACK_SOURCE_ROOT/apps/backend/docker-compose.yml" ]; then
    ROLLBACK_COMPOSE_ROOT="$ROLLBACK_SOURCE_ROOT/apps/backend"
  else
    echo "ROLLBACK_SOURCE_COMPOSE_MISSING" >&2
    return 1
  fi
  test -s "$ROLLBACK_COMPOSE_ROOT/.env" || {
    echo "ROLLBACK_BACKEND_ENV_MISSING" >&2
    return 1
  }
}

rollback_compose() {
  local compose_args=(-f "$ROLLBACK_COMPOSE_ROOT/docker-compose.yml")
  local central_logging_provider
  local real_attachment_upload_enabled
  local attachment_security_scan_provider
  central_logging_provider="$(
    sudo sed -n 's/^CENTRAL_LOGGING_PROVIDER=//p' "$ROLLBACK_RUNTIME_ENV" | tail -n 1
  )"
  case "$central_logging_provider" in
    tencent_cls_loglistener)
      compose_args+=(-f "$ROLLBACK_COMPOSE_ROOT/docker-compose.cls-loglistener.yml")
      ;;
    ""|disabled)
      compose_args+=(-f "$ROLLBACK_COMPOSE_ROOT/docker-compose.local-operations.yml")
      ;;
    *) echo "ROLLBACK_CENTRAL_LOGGING_PROVIDER_UNSUPPORTED" >&2; return 1 ;;
  esac
  real_attachment_upload_enabled="$(
    sudo sed -n 's/^REAL_ATTACHMENT_UPLOAD_ENABLED=//p' "$ROLLBACK_RUNTIME_ENV" | tail -n 1
  )"
  attachment_security_scan_provider="$(
    sudo sed -n 's/^ATTACHMENT_SECURITY_SCAN_PROVIDER=//p' "$ROLLBACK_RUNTIME_ENV" | tail -n 1
  )"
  case "$real_attachment_upload_enabled" in
    true)
      case "$attachment_security_scan_provider" in
        clamav) compose_args+=(-f "$ROLLBACK_COMPOSE_ROOT/docker-compose.clamav.yml") ;;
        restricted_file) ;;
        *) echo "ROLLBACK_ATTACHMENT_SCAN_PROVIDER_INVALID" >&2; return 1 ;;
      esac
      ;;
    false) ;;
    *) echo "ROLLBACK_ATTACHMENT_UPLOAD_STATE_INVALID" >&2; return 1 ;;
  esac
  $DOCKER compose \
    --env-file "$ROLLBACK_COMPOSE_ROOT/.env" \
    --env-file "$ROLLBACK_RUNTIME_ENV" \
    "${compose_args[@]}" \
    "$@"
}

restore_backup_sidecar() {
  detect_rollback_compose_root
  case "$ROLLBACK_BACKUP_WAS_RUNNING" in
    true)
      rollback_compose up -d --no-deps --force-recreate backup
      rollback_compose exec -T backup node apps/backend/scripts/backup-status.mjs >/dev/null
      ;;
    false)
      rollback_compose stop backup >/dev/null 2>&1 || true
      rollback_compose rm -f backup >/dev/null 2>&1 || true
      ;;
    *) echo "ROLLBACK_BACKUP_STATE_INVALID" >&2; return 1 ;;
  esac
}

promote_control_plane() {
  local target="$1"
  local next_link="${CONTROL_PLANE_CURRENT}.next.$$"
  case "$(CDPATH= cd -- "$target" && pwd -P)" in
    "$(CDPATH= cd -- "$CONTROL_PLANE_ROOT" && pwd -P)"/*) ;;
    *) echo "ROLLBACK_CONTROL_ROOT_OUTSIDE_CONTROL_PLANE" >&2; return 1 ;;
  esac
  test -d "$target" || { echo "ROLLBACK_CONTROL_ROOT_MISSING" >&2; return 1; }
  rm -f "$next_link"
  ln -s "$target" "$next_link"
  python3 -c 'import os,sys; os.replace(sys.argv[1], sys.argv[2])' \
    "$next_link" "$CONTROL_PLANE_CURRENT"
  sync
  [ "$(readlink "$CONTROL_PLANE_CURRENT")" = "$target" ]
}

health_check() {
  local url="$1"
  local response=""
  for attempt in $(seq 1 40); do
    if response="$(curl -fsS "$url")" && printf '%s' "$response" | grep -q '"status":"ready"'; then
      return 0
    fi
    echo "rollback health check waiting ($attempt/40)"
    sleep 1
  done
  echo "rollback readiness failed: $url" >&2
  return 1
}

verify_public_frontend() {
  local path=""
  local response=""
  local asset_path=""
  local asset_url=""
  for path in /login /app/customer /app/internal /app/internal/org-admin /app/platform; do
    response="$(curl -fsSL "$PUBLIC_APP_ORIGIN$path")"
    if ! printf '%s' "$response" | grep -Eqi '<!doctype html|<html'; then
      echo "rollback frontend verification failed: $path" >&2
      return 1
    fi
    asset_path="$(printf '%s' "$response" | grep -Eo '<script[^>]+src="[^"]+\.js[^"]*"' | head -n 1 | sed -E 's/.*src="([^"]+)"/\1/')"
    if [ -z "$asset_path" ]; then
      echo "rollback frontend script src is missing: $path" >&2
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

if [ -n "${ROLLBACK_ACTIVE_CONTAINER:-}" ]; then
  $DOCKER inspect "$ROLLBACK_ACTIVE_CONTAINER" >/dev/null
  if [ "$($DOCKER inspect -f '{{.State.Running}}' "$ROLLBACK_ACTIVE_CONTAINER")" != "true" ]; then
    $DOCKER start "$ROLLBACK_ACTIVE_CONTAINER" >/dev/null
  fi
  [ "$($DOCKER inspect -f '{{.State.Running}}' "$ROLLBACK_ACTIVE_CONTAINER")" = "true" ]
fi
health_check "http://127.0.0.1:$ROLLBACK_ACTIVE_PORT/health/ready"

if [ ! -d "$ROLLBACK_FRONTEND_DIR" ]; then
  echo "rollback frontend release is missing: $ROLLBACK_FRONTEND_DIR" >&2
  exit 1
fi

release_dir="$(dirname "$ROLLBACK_FRONTEND_DIR")"
upstream_tmp="$(mktemp)"
{
  echo 'upstream zhangling_backend {'
  echo "    server 127.0.0.1:$ROLLBACK_ACTIVE_PORT;"
  echo '    keepalive 32;'
  echo '}'
} > "$upstream_tmp"

ln -sfn "$release_dir" "$APP_ROOT/current"
if [ -n "${ROLLBACK_NGINX_UPSTREAM_FILE:-}" ] && [ -f "$ROLLBACK_NGINX_UPSTREAM_FILE" ]; then
  sudo install -m 0644 "$ROLLBACK_NGINX_UPSTREAM_FILE" "$NGINX_UPSTREAM_FILE"
else
  sudo install -m 0644 "$upstream_tmp" "$NGINX_UPSTREAM_FILE"
fi
if [ -n "${ROLLBACK_NGINX_SITE_FILE:-}" ] && [ -f "$ROLLBACK_NGINX_SITE_FILE" ]; then
  sudo install -m 0644 "$ROLLBACK_NGINX_SITE_FILE" "$NGINX_SITES_AVAILABLE_DIR/$NGINX_SITE_NAME"
  sudo ln -sfn "$NGINX_SITES_AVAILABLE_DIR/$NGINX_SITE_NAME" "$NGINX_SITES_ENABLED_DIR/$NGINX_SITE_NAME"
fi
sudo nginx -t
sudo nginx -s reload
rm -f "$upstream_tmp"

health_check "$PUBLIC_HEALTH_URL"
verify_public_frontend
restore_backup_sidecar

if [ -n "$CURRENT_ACTIVE_CONTAINER" ] && \
    [ "$CURRENT_ACTIVE_CONTAINER" != "${ROLLBACK_ACTIVE_CONTAINER:-}" ] && \
    $DOCKER inspect "$CURRENT_ACTIVE_CONTAINER" >/dev/null 2>&1; then
  $DOCKER stop "$CURRENT_ACTIVE_CONTAINER" >/dev/null
fi

promote_control_plane "$ROLLBACK_CONTROL_ROOT"

echo ">>> blue-green rollback success: $ROLLBACK_ACTIVE_SLOT $ROLLBACK_ACTIVE_PORT"
