#!/bin/bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DRILL="$SCRIPT_DIR/production-backup-restore-drill.sh"
RUNTIME_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/zhangling-restore-smoke.XXXXXX")"
trap 'rm -rf "$RUNTIME_ROOT"' EXIT

backup_dir="$RUNTIME_ROOT/source/postgres"
evidence_dir="$RUNTIME_ROOT/evidence"
fake_docker="$RUNTIME_ROOT/docker"
docker_log="$RUNTIME_ROOT/docker.log"
mkdir -p "$backup_dir" "$evidence_dir"

cat > "$fake_docker" <<'SH'
#!/bin/bash
set -eu
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$*" in
  *"restore-postgres-backup.mjs"*)
    if [ "${FAKE_RESTORE_FAIL:-false}" = true ]; then
      exit 1
    fi
    printf '%s\n' '{"ok":true,"backupId":"zhangling-20260714T010000Z-abcdef12","verification":{"matches":true}}'
    ;;
  *"run-lifecycle-cleanup.mjs"*)
    if [ "${FAKE_LIFECYCLE_CLEANUP_FAIL:-false}" = true ]; then
      exit 1
    fi
    printf '%s\n' '{"ok":true,"processed":1,"completed":1,"failed":0,"backlog":{"accounts":0,"organizations":0,"exportArtifacts":0,"failedJobs":0,"total":0},"alertRequired":false,"evidenceDigests":["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]}'
    ;;
  "network create --internal "*) printf '%s\n' fake-network ;;
  "run -d "*) printf '%s\n' fake-database ;;
  *) ;;
esac
SH
chmod +x "$fake_docker"

manifest_name='zhangling-20260714T010000Z-abcdef12.manifest.json'
artifact_name='zhangling-20260714T010000Z-abcdef12.dump.enc'
printf 'encrypted-smoke-artifact' > "$backup_dir/$artifact_name"
cat > "$backup_dir/$manifest_name" <<JSON
{
  "version": 1,
  "backupId": "zhangling-20260714T010000Z-abcdef12",
  "status": "completed",
  "createdAt": "2026-07-14T01:00:00.000Z",
  "rpoMinutes": 15,
  "artifact": { "file": "$artifact_name" }
}
JSON

base_env=(
  "SUDO="
  "DOCKER=$fake_docker"
  "FAKE_DOCKER_LOG=$docker_log"
  "RELEASE_TAG=v1.0.18"
  "BACKEND_IMAGE=ghcr.io/example/backend@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  "BACKUP_HOST_PATH=$RUNTIME_ROOT/source"
  "BACKUP_ENCRYPTION_KEY=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  "EVIDENCE_DIR=$evidence_dir"
  "BACKUP_WAIT_SECONDS=0"
)

env "${base_env[@]}" DRILL_NOW_EPOCH=1783991250 "$DRILL" \
  | grep -q 'PRODUCTION_BACKUP_RESTORE_DRILL_OK'
python3 - "$evidence_dir/production-backup-restore-latest.json" <<'PY'
import json
import sys

value = json.load(open(sys.argv[1], encoding='utf-8'))
assert value['ok'] is True
assert value['backupAgeSeconds'] == 450
assert value['configuredRpoMinutes'] == 15
assert value['rtoSeconds'] < 7200
assert value['verificationMatches'] is True
assert value['lifecycleCleanupExecuted'] is True
assert value['lifecycleCleanupProcessed'] == 1
assert value['lifecycleCleanupFailed'] == 0
assert value['lifecycleCleanupBacklog'] == 0
assert value['productionDatabaseConnected'] is False
assert value['publishedDatabasePorts'] is False
assert value['temporaryResourcesCleaned'] is True
assert not any(key in value for key in ('tables', 'financialFacts', 'expected', 'actual'))
PY
grep -q 'network create --internal zhangling_restore_net_' "$docker_log"
grep -q 'rm -f zhangling_restore_db_' "$docker_log"
grep -q 'network rm zhangling_restore_net_' "$docker_log"
! grep -q -- '--publish' "$docker_log"

if env "${base_env[@]}" DRILL_NOW_EPOCH=1783991701 "$DRILL" \
  >"$RUNTIME_ROOT/stale.out" 2>"$RUNTIME_ROOT/stale.err"; then
  echo 'stale production backup unexpectedly passed' >&2
  exit 1
fi
grep -q 'PRODUCTION_BACKUP_RESTORE_RPO_EXCEEDED' "$RUNTIME_ROOT/stale.err"

if env "${base_env[@]}" DRILL_NOW_EPOCH=1783991250 FAKE_RESTORE_FAIL=true "$DRILL" \
  >"$RUNTIME_ROOT/failed.out" 2>"$RUNTIME_ROOT/failed.err"; then
  echo 'failed restore unexpectedly passed' >&2
  exit 1
fi
grep -q 'PRODUCTION_BACKUP_RESTORE_FAILED' "$RUNTIME_ROOT/failed.err"
grep -q 'rm -f zhangling_restore_db_' "$docker_log"
grep -q 'network rm zhangling_restore_net_' "$docker_log"

if env "${base_env[@]}" DRILL_NOW_EPOCH=1783991250 FAKE_LIFECYCLE_CLEANUP_FAIL=true "$DRILL" \
  >"$RUNTIME_ROOT/cleanup-failed.out" 2>"$RUNTIME_ROOT/cleanup-failed.err"; then
  echo 'failed lifecycle cleanup unexpectedly passed' >&2
  exit 1
fi
grep -q 'PRODUCTION_BACKUP_RESTORE_LIFECYCLE_CLEANUP_FAILED' "$RUNTIME_ROOT/cleanup-failed.err"

echo 'PRODUCTION_BACKUP_RESTORE_DRILL_SMOKE_OK'
