#!/bin/bash
set -Eeuo pipefail

SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOCKER="${DOCKER:-sudo docker}"
DATE="${DATE:-date}"
EVIDENCE_DIR="${EVIDENCE_DIR:-/srv/tax-app/operations}"
OPERATIONS_CHECK_SCRIPT="${OPERATIONS_CHECK_SCRIPT:-$SCRIPT_ROOT/check-production-operations.sh}"
mode="dry-run"

case "${1:-}" in
  ""|--dry-run) mode="dry-run" ;;
  --execute) mode="execute" ;;
  *) echo "LEGACY_CLEANUP_MODE_INVALID" >&2; exit 1 ;;
esac

run_docker() {
  # shellcheck disable=SC2086
  $DOCKER "$@"
}

bash "$OPERATIONS_CHECK_SCRIPT"
mkdir -p "$EVIDENCE_DIR"
records_file="$(mktemp)"
trap 'rm -f "$records_file"' EXIT

for container in t37-staging zhangling-frontend-t37-canary; do
  if ! run_docker inspect -f '{{.Id}}' "$container" >/dev/null 2>&1; then
    printf '%s\t%s\t%s\t%s\t%s\n' "$container" absent '' '' skipped >> "$records_file"
    continue
  fi
  image="$(run_docker inspect -f '{{.Config.Image}}' "$container")"
  state="$(run_docker inspect -f '{{.State.Status}}' "$container")"
  restart_policy="$(run_docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$container")"
  result="would_remove"
  if [ "$mode" = "execute" ]; then
    run_docker rm -f "$container" >/dev/null
    result="removed"
  fi
  printf '%s\t%s\t%s\t%s\t%s\n' \
    "$container" "$state" "$image" "$restart_policy" "$result" >> "$records_file"
done

bash "$OPERATIONS_CHECK_SCRIPT"
observed_at="$($DATE -u +%Y-%m-%dT%H:%M:%SZ)"
evidence_file="$EVIDENCE_DIR/legacy-container-cleanup-$($DATE -u +%Y%m%dT%H%M%SZ).json"
node - "$records_file" "$evidence_file" "$observed_at" "$mode" <<'NODE'
import fs from 'node:fs';

const [recordsFile, evidenceFile, observedAt, mode] = process.argv.slice(2);
const records = fs.readFileSync(recordsFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => {
  const [name, state, image, restartPolicy, result] = line.split('\t');
  return { name, state, image, restartPolicy, result };
});
fs.writeFileSync(evidenceFile, `${JSON.stringify({
  ok: true,
  observedAt,
  mode,
  allowList: ['t37-staging', 'zhangling-frontend-t37-canary'],
  productionHealthVerifiedBeforeAndAfter: true,
  imageReferencesRetainedForForensics: true,
  records
}, null, 2)}\n`, { mode: 0o600 });
NODE
cp "$evidence_file" "$EVIDENCE_DIR/legacy-container-cleanup-latest.json"
chmod 0600 "$EVIDENCE_DIR/legacy-container-cleanup-latest.json"
echo "LEGACY_CONTAINER_CLEANUP_OK $mode $evidence_file"
