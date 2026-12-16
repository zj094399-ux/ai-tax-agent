#!/bin/sh
set -eu

require_command() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "missing required command: $1" >&2
    exit 2
  }
}

require_value() {
  eval "value=\${$1:-}"
  [ -n "$value" ] || {
    echo "missing required environment variable: $1" >&2
    exit 2
  }
}

require_command docker
require_command curl
require_value POSTGRES_DB
require_value POSTGRES_USER
require_value POSTGRES_PASSWORD
require_value ENCRYPTION_KEY
require_value TOKEN_SECRET
require_value CUSTOMER_INITIAL_PASSWORD
require_value SERVICE_INITIAL_PASSWORD
require_value ADMIN_INITIAL_PASSWORD
require_value DEEPSEEK_API_KEY
require_value WECOM_CALLBACK_TOKEN
require_value WECOM_CALLBACK_ENCODING_AES_KEY
require_value WECOM_CORP_TENANT_MAP
require_value WECOM_GROUP_COMPANY_MAP
require_value TRUSTED_WEB_ORIGINS
require_value ALERT_WEBHOOK_URL
require_value DOCKER_LOGGING_DRIVER
require_value AUDIT_RETENTION_DAYS
require_value LOG_RETENTION_DAYS
require_value SECRET_ROTATION_DAYS

compose() {
  case "${CENTRAL_LOGGING_PROVIDER:-disabled}" in
    disabled)
      docker compose -f docker-compose.yml -f docker-compose.local-operations.yml "$@"
      ;;
    tencent_cls_loglistener)
      docker compose -f docker-compose.yml -f docker-compose.cls-loglistener.yml "$@"
      ;;
    *)
      echo "CENTRAL_LOGGING_PROVIDER_UNSUPPORTED" >&2
      exit 2
      ;;
  esac
}

cleanup() {
  compose down
}
trap cleanup EXIT INT TERM

docker --version
docker compose version
docker info >/dev/null
mkdir -p logs
compose config >/dev/null
compose build --no-cache
compose up -d

container_id="$(compose ps -q app)"
[ -n "$container_id" ]
compose ps

runtime_uid="$(compose exec -T app id -u)"
[ "$runtime_uid" != "0" ] || {
  echo "container is running as root" >&2
  exit 1
}

curl --fail --silent http://127.0.0.1:3001/health | grep -q '"status":"ok"'
curl --fail --silent http://127.0.0.1:3001/health/live >/dev/null
curl --fail --silent http://127.0.0.1:3001/health/ready >/dev/null

compose restart app
curl --retry 20 --retry-delay 1 --retry-connrefused --retry-all-errors \
  --fail --silent http://127.0.0.1:3001/health | grep -q '"status":"ok"'

compose exec -T app node apps/backend/scripts/backup-database.mjs

if docker image save "$(docker inspect --format '{{.Image}}' "$container_id")" \
  | tar -tf - | grep -E '(^|/)(\.env|.*\.(sqlite|db|pem|key|p12|pfx))$'; then
  echo "sensitive runtime artifact found in image" >&2
  exit 1
fi

echo "Gate A Docker dynamic checks passed. Preserve command output as approval evidence."
