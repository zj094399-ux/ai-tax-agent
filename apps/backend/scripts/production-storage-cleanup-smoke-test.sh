#!/bin/bash
set -Eeuo pipefail

SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLEANUP="$SCRIPT_ROOT/production-storage-cleanup.sh"
TEMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEMP_ROOT"' EXIT

mkdir -p "$TEMP_ROOT/bin" "$TEMP_ROOT/rollback"
cat >"$TEMP_ROOT/deployed.env" <<'EOF'
RELEASE_TAG=v2.0.20
ACTIVE_BACKEND_IMAGE=ghcr.io/example-org/zhangling-backend@sha256:currentbackend
ACTIVE_FRONTEND_IMAGE=ghcr.io/example-org/zhangling-frontend@sha256:currentfrontend
EOF
cat >"$TEMP_ROOT/rollback/latest.env" <<'EOF'
ROLLBACK_BACKEND_IMAGE=ghcr.io/example-org/zhangling-backend@sha256:previousbackend
ROLLBACK_FRONTEND_IMAGE=ghcr.io/example-org/zhangling-frontend@sha256:previousfrontend
EOF

cat >"$TEMP_ROOT/bin/docker" <<'EOF'
#!/bin/bash
set -Eeuo pipefail
state="${FAKE_DOCKER_STATE:?}"
printf '%s\n' "$*" >>"$state/calls"
case "$1 $2" in
  "image inspect")
    case "$3" in
      *@sha256:currentbackend) printf 'sha256:current-backend\n' ;;
      *@sha256:currentfrontend) printf 'sha256:current-frontend\n' ;;
      *@sha256:previousbackend) printf 'sha256:previous-backend\n' ;;
      *@sha256:previousfrontend) printf 'sha256:previous-frontend\n' ;;
      *) exit 2 ;;
    esac
    ;;
  "image ls")
    cat <<'IMAGES'
ghcr.io/example-org/zhangling-backend	sha256:current-backend
ghcr.io/example-org/zhangling-backend	sha256:previous-backend
ghcr.io/example-org/zhangling-backend	sha256:obsolete-backend
ghcr.io/example-org/zhangling-frontend	sha256:current-frontend
ghcr.io/example-org/zhangling-frontend	sha256:previous-frontend
ghcr.io/example-org/zhangling-frontend	sha256:obsolete-frontend
example.invalid/unrelated	sha256:unrelated
IMAGES
    ;;
  "image rm")
    printf '%s\n' "$3" >>"$state/removed"
    ;;
  "ps -aq")
    printf 'current-container\nprevious-container\n'
    ;;
  "inspect --format")
    case "$4" in
      current-container) printf 'sha256:current-backend\n' ;;
      previous-container) printf 'sha256:previous-backend\n' ;;
      *) exit 2 ;;
    esac
    ;;
  *)
    echo "unexpected docker call: $*" >&2
    exit 2
    ;;
esac
EOF
chmod +x "$TEMP_ROOT/bin/docker"

cat >"$TEMP_ROOT/bin/df" <<'EOF'
#!/bin/bash
set -Eeuo pipefail
available=10485760
if [ -s "${FAKE_DOCKER_STATE:?}/removed" ]; then
  available=20971520
fi
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
printf '/dev/fake 40000000 1000 %s 1%% /\n' "$available"
EOF
chmod +x "$TEMP_ROOT/bin/df"

export FAKE_DOCKER_STATE="$TEMP_ROOT"
touch "$TEMP_ROOT/calls" "$TEMP_ROOT/removed"

DOCKER="$TEMP_ROOT/bin/docker" \
DF="$TEMP_ROOT/bin/df" \
DEPLOYED_MANIFEST="$TEMP_ROOT/deployed.env" \
ROLLBACK_MANIFEST="$TEMP_ROOT/rollback/latest.env" \
EXPECTED_RELEASE_TAG=v2.0.20 \
OUTPUT="$TEMP_ROOT/preview.json" \
  bash "$CLEANUP" --preview

node - "$TEMP_ROOT/preview.json" <<'NODE'
const report = require(process.argv[2]);
if (!report.ok || report.mode !== 'preview' || report.candidateImageCount !== 6
  || report.protectedImageCount !== 4 || report.removableImageCount !== 2
  || report.removedImageCount !== 0 || report.availableBytesBefore !== 10737418240
  || report.availableBytesAfter !== 10737418240) {
  process.exit(1);
}
NODE
test ! -s "$TEMP_ROOT/removed"

if DOCKER="$TEMP_ROOT/bin/docker" \
  DF="$TEMP_ROOT/bin/df" \
  DEPLOYED_MANIFEST="$TEMP_ROOT/deployed.env" \
  ROLLBACK_MANIFEST="$TEMP_ROOT/rollback/latest.env" \
  EXPECTED_RELEASE_TAG=v2.0.20 \
  OUTPUT="$TEMP_ROOT/rejected.json" \
    bash "$CLEANUP" --execute; then
  echo "execute unexpectedly succeeded without approval" >&2
  exit 1
fi

PRODUCTION_STORAGE_CLEANUP_APPROVAL_RECORD=user-approved-storage-cleanup-20260728 \
DOCKER="$TEMP_ROOT/bin/docker" \
DF="$TEMP_ROOT/bin/df" \
DEPLOYED_MANIFEST="$TEMP_ROOT/deployed.env" \
ROLLBACK_MANIFEST="$TEMP_ROOT/rollback/latest.env" \
EXPECTED_RELEASE_TAG=v2.0.20 \
OUTPUT="$TEMP_ROOT/execute.json" \
  bash "$CLEANUP" --execute

node - "$TEMP_ROOT/execute.json" <<'NODE'
const report = require(process.argv[2]);
if (!report.ok || report.mode !== 'execute' || report.removableImageCount !== 2
  || report.removedImageCount !== 2 || report.availableBytesBefore !== 10737418240
  || report.availableBytesAfter !== 21474836480
  || report.reclaimedBytes !== 10737418240) {
  process.exit(1);
}
NODE
sort "$TEMP_ROOT/removed" >"$TEMP_ROOT/removed.sorted"
printf 'sha256:obsolete-backend\nsha256:obsolete-frontend\n' >"$TEMP_ROOT/expected.sorted"
cmp "$TEMP_ROOT/expected.sorted" "$TEMP_ROOT/removed.sorted"
if grep -Eq 'system prune|image prune|container prune|volume prune' "$TEMP_ROOT/calls"; then
  echo "broad prune operation was used" >&2
  exit 1
fi

echo "PRODUCTION_STORAGE_CLEANUP_SMOKE_TEST_OK"
