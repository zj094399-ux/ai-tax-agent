#!/bin/bash
set -Eeuo pipefail

DOCKER="${DOCKER:-docker}"
PYTHON="${PYTHON:-python3}"
SUDO="${SUDO-sudo}"
SLEEP="${SLEEP:-sleep}"
RELEASE_TAG="${RELEASE_TAG:?RELEASE_TAG is required}"
BACKEND_IMAGE="${BACKEND_IMAGE:?BACKEND_IMAGE is required}"
BACKUP_HOST_PATH="${BACKUP_HOST_PATH:?BACKUP_HOST_PATH is required}"
BACKUP_ENCRYPTION_KEY="${BACKUP_ENCRYPTION_KEY:?BACKUP_ENCRYPTION_KEY is required}"
EVIDENCE_DIR="${EVIDENCE_DIR:?EVIDENCE_DIR is required}"
BACKUP_RPO_LIMIT_MINUTES="${BACKUP_RPO_LIMIT_MINUTES:-15}"
BACKUP_WAIT_SECONDS="${BACKUP_WAIT_SECONDS:-1020}"
POSTGRES_RESTORE_IMAGE="${POSTGRES_RESTORE_IMAGE:-pgvector/pgvector:pg17}"
DRILL_NOW_EPOCH="${DRILL_NOW_EPOCH:-}"

if ! [[ "$RELEASE_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || \
  ! [[ "$BACKEND_IMAGE" =~ ^[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$ ]] || \
  ! [[ "$BACKUP_RPO_LIMIT_MINUTES" =~ ^[0-9]+$ ]] || \
  ! [[ "$BACKUP_WAIT_SECONDS" =~ ^[0-9]+$ ]]; then
  echo 'PRODUCTION_BACKUP_RESTORE_INPUT_INVALID' >&2
  exit 1
fi
if [[ "$BACKUP_ENCRYPTION_KEY" == *$'\n'* ]] || [[ "$BACKUP_ENCRYPTION_KEY" == *$'\r'* ]]; then
  echo 'PRODUCTION_BACKUP_RESTORE_KEY_INVALID' >&2
  exit 1
fi

run_sudo() {
  if [ -n "$SUDO" ]; then
    # SUDO and DOCKER may intentionally be wrapper commands in smoke tests.
    # shellcheck disable=SC2086
    $SUDO "$@"
  else
    "$@"
  fi
}

run_docker() {
  if [ -n "$SUDO" ]; then
    # shellcheck disable=SC2086
    $SUDO $DOCKER "$@"
  else
    # shellcheck disable=SC2086
    $DOCKER "$@"
  fi
}

runtime_dir="$(mktemp -d "${TMPDIR:-/tmp}/zhangling-production-restore.XXXXXX")"
chmod 0700 "$runtime_dir"
backup_copy_dir="$runtime_dir/backup"
mkdir -p "$backup_copy_dir" "$EVIDENCE_DIR"
chmod 0700 "$backup_copy_dir" "$EVIDENCE_DIR"
token="$($PYTHON -c 'import secrets; print(secrets.token_hex(6))')"
database_container="zhangling_restore_db_$token"
network_name="zhangling_restore_net_$token"
target_database="zhangling_restore_$token"
database_started=false
network_created=false

cleanup() {
  local status=0
  if [ "$database_started" = true ]; then
    run_docker rm -f "$database_container" >/dev/null 2>&1 || status=1
    database_started=false
  fi
  if [ "$network_created" = true ]; then
    run_docker network rm "$network_name" >/dev/null 2>&1 || status=1
    network_created=false
  fi
  rm -rf "$runtime_dir" || status=1
  return "$status"
}
trap 'cleanup >/dev/null 2>&1 || true' EXIT

backup_dir="${BACKUP_HOST_PATH%/}/postgres"
wait_started="$($PYTHON -c 'import time; print(int(time.time()))')"
selection=''
while true; do
  now_epoch="${DRILL_NOW_EPOCH:-$($PYTHON -c 'import time; print(int(time.time()))')}"
  set +e
  selection="$(run_sudo "$PYTHON" - "$backup_dir" "$BACKUP_RPO_LIMIT_MINUTES" "$now_epoch" <<'PY'
import datetime
import json
import pathlib
import re
import sys

directory = pathlib.Path(sys.argv[1])
limit_minutes = int(sys.argv[2])
now = int(sys.argv[3])
candidates = []
for path in directory.glob('zhangling-*.manifest.json'):
    if not re.fullmatch(r'zhangling-[A-Za-z0-9T-]+-[a-f0-9]{8}\.manifest\.json', path.name):
        continue
    try:
        value = json.loads(path.read_text())
        created = datetime.datetime.fromisoformat(value['createdAt'].replace('Z', '+00:00'))
    except Exception:
        continue
    if value.get('status') != 'completed' or value.get('version') != 1:
        continue
    artifact_name = value.get('artifact', {}).get('file', '')
    if not re.fullmatch(r'zhangling-[A-Za-z0-9T-]+-[a-f0-9]{8}\.dump\.enc', artifact_name):
        continue
    artifact = directory / artifact_name
    if not artifact.is_file():
        continue
    candidates.append((created.timestamp(), path, artifact, int(value.get('rpoMinutes', 0))))
if not candidates:
    raise SystemExit(3)
created_at, manifest, artifact, configured_rpo = max(candidates, key=lambda item: item[0])
age_seconds = max(0, now - int(created_at))
if configured_rpo <= 0 or configured_rpo > limit_minutes or age_seconds > limit_minutes * 60:
    raise SystemExit(2)
print(manifest)
print(artifact)
print(age_seconds)
print(configured_rpo)
PY
)"
  selection_status=$?
  set -e
  if [ "$selection_status" -eq 0 ]; then
    break
  fi
  if [ "$selection_status" -ne 2 ]; then
    echo 'PRODUCTION_BACKUP_RESTORE_SOURCE_INVALID' >&2
    exit 1
  fi
  current_epoch="$($PYTHON -c 'import time; print(int(time.time()))')"
  if [ "$DRILL_NOW_EPOCH" != '' ] || [ $((current_epoch - wait_started)) -ge "$BACKUP_WAIT_SECONDS" ]; then
    echo 'PRODUCTION_BACKUP_RESTORE_RPO_EXCEEDED' >&2
    exit 1
  fi
  "$SLEEP" 30
done

manifest_path="$(printf '%s\n' "$selection" | sed -n '1p')"
artifact_path="$(printf '%s\n' "$selection" | sed -n '2p')"
backup_age_seconds="$(printf '%s\n' "$selection" | sed -n '3p')"
configured_rpo_minutes="$(printf '%s\n' "$selection" | sed -n '4p')"
manifest_name="$(basename "$manifest_path")"
artifact_name="$(basename "$artifact_path")"
run_sudo install -m 0600 -o "$(id -u)" -g "$(id -g)" "$manifest_path" "$backup_copy_dir/$manifest_name"
run_sudo install -m 0600 -o "$(id -u)" -g "$(id -g)" "$artifact_path" "$backup_copy_dir/$artifact_name"

restore_password="$($PYTHON -c 'import secrets; print(secrets.token_hex(24))')"
restore_env="$runtime_dir/restore.env"
umask 077
{
  printf 'POSTGRES_DB=%s\n' "$target_database"
  printf 'POSTGRES_USER=restore_operator\n'
  printf 'POSTGRES_PASSWORD=%s\n' "$restore_password"
  printf 'POSTGRES_HOST=%s\n' "$database_container"
  printf 'POSTGRES_PORT=5432\n'
  printf 'STORAGE_DRIVER=postgres\n'
  printf 'BACKUP_DIR=/restore-backup\n'
  printf 'BACKUP_ENCRYPTION_KEY=%s\n' "$BACKUP_ENCRYPTION_KEY"
  printf 'BACKUP_RETENTION_DAYS=1\n'
  printf 'BACKUP_RPO_MINUTES=%s\n' "$configured_rpo_minutes"
} > "$restore_env"

recovery_started="$($PYTHON -c 'import time; print(int(time.time()))')"
run_docker network create --internal "$network_name" >/dev/null
network_created=true
run_docker run -d \
  --name "$database_container" \
  --network "$network_name" \
  --env-file "$restore_env" \
  --tmpfs /var/lib/postgresql/data:rw,nosuid,nodev,size=2g \
  "$POSTGRES_RESTORE_IMAGE" >/dev/null
database_started=true

database_ready=false
for _attempt in $(seq 1 60); do
  if run_docker exec "$database_container" pg_isready \
    -U restore_operator -d "$target_database" >/dev/null 2>&1; then
    database_ready=true
    break
  fi
  "$SLEEP" 2
done
if [ "$database_ready" != true ]; then
  echo 'PRODUCTION_BACKUP_RESTORE_DATABASE_NOT_READY' >&2
  exit 1
fi

restore_detail="$runtime_dir/restore-detail.json"
if ! run_docker run --rm \
  --user "$(id -u):$(id -g)" \
  --network "$network_name" \
  --env-file "$restore_env" \
  --volume "$backup_copy_dir:/restore-backup" \
  "$BACKEND_IMAGE" \
  node apps/backend/scripts/restore-postgres-backup.mjs \
  --manifest="/restore-backup/$manifest_name" >"$restore_detail" 2>/dev/null; then
  echo 'PRODUCTION_BACKUP_RESTORE_FAILED' >&2
  exit 1
fi

lifecycle_cleanup_detail="$runtime_dir/lifecycle-cleanup-detail.json"
if ! run_docker run --rm \
  --user "$(id -u):$(id -g)" \
  --network "$network_name" \
  --env-file "$restore_env" \
  "$BACKEND_IMAGE" \
  node apps/backend/scripts/run-lifecycle-cleanup.mjs \
  >"$lifecycle_cleanup_detail" 2>/dev/null; then
  echo 'PRODUCTION_BACKUP_RESTORE_LIFECYCLE_CLEANUP_FAILED' >&2
  exit 1
fi
recovery_finished="$($PYTHON -c 'import time; print(int(time.time()))')"
rto_seconds=$((recovery_finished - recovery_started))
if [ "$rto_seconds" -ge 7200 ]; then
  echo 'PRODUCTION_BACKUP_RESTORE_RTO_EXCEEDED' >&2
  exit 1
fi

evidence_path="$EVIDENCE_DIR/production-backup-restore-latest.json"
evidence_pending="$EVIDENCE_DIR/.production-backup-restore-latest.pending.json"
"$PYTHON" - "$restore_detail" "$lifecycle_cleanup_detail" \
  "$backup_copy_dir/$manifest_name" "$evidence_pending" \
  "$RELEASE_TAG" "${BACKEND_IMAGE##*@}" "$backup_age_seconds" \
  "$configured_rpo_minutes" "$rto_seconds" <<'PY'
import datetime
import json
import os
import sys

detail_path, cleanup_path, manifest_path, output_path = sys.argv[1:5]
release_tag, digest = sys.argv[5:7]
age_seconds, rpo_minutes, rto_seconds = map(int, sys.argv[7:10])
lines = [line for line in open(detail_path, encoding='utf-8') if line.strip()]
if not lines:
    raise SystemExit('PRODUCTION_BACKUP_RESTORE_RESULT_INVALID')
detail = json.loads(lines[-1])
cleanup_lines = [line for line in open(cleanup_path, encoding='utf-8') if line.strip()]
if not cleanup_lines:
    raise SystemExit('PRODUCTION_BACKUP_RESTORE_LIFECYCLE_CLEANUP_INVALID')
cleanup = json.loads(cleanup_lines[-1])
manifest = json.load(open(manifest_path, encoding='utf-8'))
if detail.get('ok') is not True or detail.get('verification', {}).get('matches') is not True:
    raise SystemExit('PRODUCTION_BACKUP_RESTORE_VERIFICATION_FAILED')
if detail.get('backupId') != manifest.get('backupId'):
    raise SystemExit('PRODUCTION_BACKUP_RESTORE_ID_MISMATCH')
if cleanup.get('ok') is not True or cleanup.get('alertRequired') is not False:
    raise SystemExit('PRODUCTION_BACKUP_RESTORE_LIFECYCLE_CLEANUP_INCOMPLETE')
backlog = cleanup.get('backlog', {})
if int(backlog.get('total', -1)) != 0:
    raise SystemExit('PRODUCTION_BACKUP_RESTORE_LIFECYCLE_BACKLOG_REMAINS')
evidence = {
    'ok': True,
    'releaseTag': release_tag,
    'backendImageDigest': digest,
    'backupId': manifest['backupId'],
    'backupAgeSeconds': age_seconds,
    'configuredRpoMinutes': rpo_minutes,
    'rtoSeconds': rto_seconds,
    'verificationMatches': True,
    'lifecycleCleanupExecuted': True,
    'lifecycleCleanupProcessed': int(cleanup.get('processed', 0)),
    'lifecycleCleanupFailed': int(cleanup.get('failed', 0)),
    'lifecycleCleanupBacklog': int(backlog.get('total', 0)),
    'isolatedNetwork': True,
    'productionDatabaseConnected': False,
    'publishedDatabasePorts': False,
    'sourceBackupCopiedReadOnly': True,
    'temporaryResourcesCleaned': False,
    'completedAt': datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z')
}
with open(output_path, 'w', encoding='utf-8') as handle:
    json.dump(evidence, handle, ensure_ascii=False, indent=2)
    handle.write('\n')
os.chmod(output_path, 0o600)
PY

if ! cleanup; then
  rm -f "$evidence_pending"
  echo 'PRODUCTION_BACKUP_RESTORE_CLEANUP_FAILED' >&2
  exit 1
fi
trap - EXIT
"$PYTHON" - "$evidence_pending" "$evidence_path" <<'PY'
import json
import os
import sys

source, target = sys.argv[1:3]
value = json.load(open(source, encoding='utf-8'))
value['temporaryResourcesCleaned'] = True
temporary = target + '.tmp'
with open(temporary, 'w', encoding='utf-8') as handle:
    json.dump(value, handle, ensure_ascii=False, indent=2)
    handle.write('\n')
os.chmod(temporary, 0o600)
os.replace(temporary, target)
os.remove(source)
PY

echo "PRODUCTION_BACKUP_RESTORE_DRILL_OK $RELEASE_TAG"
