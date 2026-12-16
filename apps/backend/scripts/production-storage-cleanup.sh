#!/bin/bash
set -Eeuo pipefail

DOCKER="${DOCKER:-sudo docker}"
DF="${DF:-df}"
DEPLOYED_MANIFEST="${DEPLOYED_MANIFEST:-/srv/tax-app/rollback/deployed.env}"
ROLLBACK_MANIFEST="${ROLLBACK_MANIFEST:-/srv/tax-app/rollback/latest.env}"
EXPECTED_RELEASE_TAG="${EXPECTED_RELEASE_TAG:?EXPECTED_RELEASE_TAG is required}"
OUTPUT="${OUTPUT:?OUTPUT is required}"
BACKEND_REPOSITORY="ghcr.io/example-org/zhangling-backend"
FRONTEND_REPOSITORY="ghcr.io/example-org/zhangling-frontend"
mode="preview"

case "${1:-}" in
  --preview) mode="preview" ;;
  --execute) mode="execute" ;;
  *) echo "PRODUCTION_STORAGE_CLEANUP_MODE_INVALID" >&2; exit 2 ;;
esac

if [ "$mode" = "execute" ]; then
  approval_record="${PRODUCTION_STORAGE_CLEANUP_APPROVAL_RECORD:-}"
  [[ "$approval_record" =~ ^[A-Za-z0-9._:/-]{6,160}$ ]] || {
    echo "PRODUCTION_STORAGE_CLEANUP_APPROVAL_REQUIRED" >&2
    exit 2
  }
fi

test -s "$DEPLOYED_MANIFEST"
test -s "$ROLLBACK_MANIFEST"
deployed_release_tag="$(sed -n 's/^RELEASE_TAG=//p' "$DEPLOYED_MANIFEST" | tail -n 1)"
test "$deployed_release_tag" = "$EXPECTED_RELEASE_TAG"

active_backend="$(sed -n 's/^ACTIVE_BACKEND_IMAGE=//p' "$DEPLOYED_MANIFEST" | tail -n 1)"
active_frontend="$(sed -n 's/^ACTIVE_FRONTEND_IMAGE=//p' "$DEPLOYED_MANIFEST" | tail -n 1)"
rollback_backend="$(sed -n 's/^ROLLBACK_BACKEND_IMAGE=//p' "$ROLLBACK_MANIFEST" | tail -n 1)"
rollback_frontend="$(sed -n 's/^ROLLBACK_FRONTEND_IMAGE=//p' "$ROLLBACK_MANIFEST" | tail -n 1)"
for image in "$active_backend" "$active_frontend" "$rollback_backend" "$rollback_frontend"; do
  case "$image" in
    "$BACKEND_REPOSITORY"@sha256:*|"$FRONTEND_REPOSITORY"@sha256:*) ;;
    *) echo "PRODUCTION_STORAGE_PROTECTED_IMAGE_INVALID" >&2; exit 2 ;;
  esac
done

run_docker() {
  # shellcheck disable=SC2086
  $DOCKER "$@"
}

available_bytes() {
  local available_kib
  available_kib="$($DF -Pk / | awk 'NR == 2 { print $4; exit }')"
  [[ "$available_kib" =~ ^[0-9]+$ ]]
  printf '%s\n' "$((available_kib * 1024))"
}

mkdir -p "$(dirname "$OUTPUT")"
temp_root="$(mktemp -d)"
trap 'rm -rf "$temp_root"' EXIT
protected_file="$temp_root/protected"
candidate_file="$temp_root/candidates"
removable_file="$temp_root/removable"
removed_file="$temp_root/removed"
touch "$protected_file" "$candidate_file" "$removable_file" "$removed_file"

for image in "$active_backend" "$active_frontend" "$rollback_backend" "$rollback_frontend"; do
  image_id="$(run_docker image inspect "$image" --format '{{.Id}}')"
  [[ "$image_id" =~ ^sha256:[0-9A-Za-z._-]+$ ]]
  printf '%s\n' "$image_id" >>"$protected_file"
done

while IFS= read -r container_id; do
  [ -n "$container_id" ] || continue
  image_id="$(run_docker inspect --format '{{.Image}}' "$container_id")"
  [[ "$image_id" =~ ^sha256:[0-9A-Za-z._-]+$ ]]
  printf '%s\n' "$image_id" >>"$protected_file"
done < <(run_docker ps -aq)
sort -u "$protected_file" -o "$protected_file"

while IFS=$'\t' read -r repository image_id; do
  case "$repository" in
    "$BACKEND_REPOSITORY"|"$FRONTEND_REPOSITORY") ;;
    *) continue ;;
  esac
  [[ "$image_id" =~ ^sha256:[0-9A-Za-z._-]+$ ]]
  printf '%s\n' "$image_id" >>"$candidate_file"
done < <(run_docker image ls --no-trunc --format $'{{.Repository}}\t{{.ID}}')
sort -u "$candidate_file" -o "$candidate_file"

while IFS= read -r image_id; do
  [ -n "$image_id" ] || continue
  if ! grep -Fxq "$image_id" "$protected_file"; then
    printf '%s\n' "$image_id" >>"$removable_file"
  fi
done <"$candidate_file"

available_before="$(available_bytes)"
if [ "$mode" = "execute" ]; then
  while IFS= read -r image_id; do
    [ -n "$image_id" ] || continue
    run_docker image rm "$image_id" >/dev/null
    if run_docker image inspect "$image_id" --format '{{.Id}}' >/dev/null 2>&1; then
      echo "PRODUCTION_STORAGE_IMAGE_STILL_PRESENT" >&2
      exit 1
    fi
    printf '%s\n' "$image_id" >>"$removed_file"
  done <"$removable_file"
fi
available_after="$(available_bytes)"

count_lines() {
  awk 'NF { count += 1 } END { print count + 0 }' "$1"
}
candidate_count="$(count_lines "$candidate_file")"
protected_count="$(count_lines "$protected_file")"
removable_count="$(count_lines "$removable_file")"
removed_count="$(count_lines "$removed_file")"
reclaimed_bytes=$((available_after - available_before))
if [ "$reclaimed_bytes" -lt 0 ]; then
  reclaimed_bytes=0
fi

pending="$OUTPUT.pending"
node - "$pending" "$mode" "$EXPECTED_RELEASE_TAG" \
  "$candidate_count" "$protected_count" "$removable_count" "$removed_count" \
  "$available_before" "$available_after" "$reclaimed_bytes" <<'NODE'
import fs from 'node:fs';

const [
  output, mode, releaseTag, candidateImageCount, protectedImageCount,
  removableImageCount, removedImageCount, availableBytesBefore,
  availableBytesAfter, reclaimedBytes
] = process.argv.slice(2);
const report = {
  schemaVersion: 1,
  sanitized: true,
  ok: true,
  mode,
  releaseTag,
  scope: 'unreferenced_zhangling_application_images_only',
  candidateImageCount: Number(candidateImageCount),
  protectedImageCount: Number(protectedImageCount),
  removableImageCount: Number(removableImageCount),
  removedImageCount: Number(removedImageCount),
  availableBytesBefore: Number(availableBytesBefore),
  availableBytesAfter: Number(availableBytesAfter),
  reclaimedBytes: Number(reclaimedBytes),
  preserved: {
    activeReleaseImages: true,
    immediateRollbackImages: true,
    allContainerReferencedImages: true,
    containers: true,
    volumes: true,
    backups: true,
    releaseEvidence: true
  },
  checkedAt: new Date().toISOString()
};
fs.writeFileSync(output, `${JSON.stringify(report)}\n`, { mode: 0o600 });
NODE
chmod 0600 "$pending"
mv -f "$pending" "$OUTPUT"
cat "$OUTPUT"
echo "PRODUCTION_STORAGE_CLEANUP_OK $mode"
