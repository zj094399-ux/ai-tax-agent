#!/bin/sh
set -u

interval="${BACKUP_INTERVAL_SECONDS:-900}"

while true; do
  if node apps/backend/scripts/backup-database.mjs --reason=scheduled; then
    node apps/backend/scripts/backup-status.mjs || true
  else
    echo "POSTGRES_SCHEDULED_BACKUP_FAILED" >&2
  fi
  sleep "$interval"
done
