#!/bin/bash
set -Eeuo pipefail

BACKEND_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_ROOT="$(mktemp -d)"
BIN_ROOT="$TMP_ROOT/bin"
STATE_ROOT="$TMP_ROOT/state"
EVIDENCE_ROOT="$TMP_ROOT/evidence"
mkdir -p "$BIN_ROOT" "$STATE_ROOT" "$EVIDENCE_ROOT"
trap 'rm -rf "$TMP_ROOT"' EXIT

cat > "$BIN_ROOT/docker" <<'SH'
#!/bin/bash
set -euo pipefail
state="${SMOKE_STATE_DIR:?}"
command="$1"
shift
case "$command" in
  ps)
    args="$*"
    if [[ "$args" == *'com.docker.compose.service=app'* ]]; then echo app-1;
    elif [[ "$args" == *'com.docker.compose.service=backup'* ]]; then echo backup-1;
    fi
    ;;
  inspect)
    [ "$1" = "-f" ]
    template="$2"
    target="$3"
    case "$template" in
      *'.Id'*) echo "id-$target" ;;
      *'.State.Running'*) echo true ;;
      *'.State.Health'*)
        if [ "$target" = "backup-1" ]; then echo "${BACKUP_HEALTH:-healthy}"; else echo healthy; fi
        ;;
      *'.Config.Image'*) echo "fixture/$target:retained" ;;
      *'.State.Status'*) echo running ;;
      *'.HostConfig.RestartPolicy.Name'*) echo unless-stopped ;;
      *) exit 1 ;;
    esac
    ;;
  exec)
    echo '{"ok":true,"backupId":"backup-fixture","ageMinutes":1,"rpoMinutes":15,"availableBytes":4294967296,"minimumFreeBytes":1024}'
    ;;
  logs)
    trace_id="$(cat "$state/trace-id")"
    printf '{"level":"info","traceId":"%s","event":"request_completed"}\n' "$trace_id"
    ;;
  rm)
    [ "$1" = "-f" ]
    echo "$2" >> "$state/removed"
    ;;
  *) exit 1 ;;
esac
SH

cat > "$BIN_ROOT/curl" <<'SH'
#!/bin/bash
set -euo pipefail
state="${SMOKE_STATE_DIR:?}"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-H" ]; then
    shift
    case "$1" in x-trace-id:*) printf '%s' "${1#x-trace-id: }" > "$state/trace-id" ;; esac
  fi
  shift
done
printf '{"status":"ready"}\n'
SH

cat > "$BIN_ROOT/df" <<'SH'
#!/bin/sh
echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'
echo '/dev/fixture 8388608 1 8388607 1% /fixture'
SH

cat > "$BIN_ROOT/date" <<'SH'
#!/bin/sh
case "$*" in
  *%Y-%m-%dT%H:%M:%SZ*) echo '2026-07-14T01:02:03Z' ;;
  *) echo '20260714T010203Z' ;;
esac
SH

cat > "$BIN_ROOT/tls-check" <<'SH'
#!/bin/sh
exit 0
SH
chmod +x "$BIN_ROOT"/*

common_env=(
  "SMOKE_STATE_DIR=$STATE_ROOT"
  "DOCKER=$BIN_ROOT/docker"
  "CURL=$BIN_ROOT/curl"
  "DF=$BIN_ROOT/df"
  "DATE=$BIN_ROOT/date"
  "TLS_CHECK_SCRIPT=$BIN_ROOT/tls-check"
  "QUERY_SCRIPT=$BACKEND_ROOT/scripts/query-structured-logs.mjs"
  "EVIDENCE_DIR=$EVIDENCE_ROOT"
  "BACKUP_MIN_FREE_BYTES=1024"
  "OPERATIONS_CHECK_SCRIPT=$BACKEND_ROOT/scripts/check-production-operations.sh"
)

env "${common_env[@]}" bash "$BACKEND_ROOT/scripts/check-production-operations.sh" >/dev/null
env "${common_env[@]}" bash "$BACKEND_ROOT/scripts/retire-legacy-containers.sh" >/dev/null
[ ! -s "$STATE_ROOT/removed" ]

env "${common_env[@]}" bash "$BACKEND_ROOT/scripts/retire-legacy-containers.sh" --execute >/dev/null
test "$(sort "$STATE_ROOT/removed")" = $'t37-staging\nzhangling-frontend-t37-canary'

: > "$STATE_ROOT/removed"
if env "${common_env[@]}" BACKUP_HEALTH=unhealthy \
  bash "$BACKEND_ROOT/scripts/retire-legacy-containers.sh" --execute >/dev/null 2>&1; then
  echo "unhealthy backup unexpectedly permitted cleanup" >&2
  exit 1
fi
[ ! -s "$STATE_ROOT/removed" ]

echo "P0_10_OPERATIONS_SMOKE_OK"
