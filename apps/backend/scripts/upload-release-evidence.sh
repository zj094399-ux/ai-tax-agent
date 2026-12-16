#!/bin/bash
set -Eeuo pipefail

CURL="${CURL:-curl}"
PYTHON="${PYTHON:-python3}"
GH_TOKEN="${GH_TOKEN:?GH_TOKEN is required}"
GITHUB_REPOSITORY="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
RELEASE_TAG="${RELEASE_TAG:?RELEASE_TAG is required}"
OPERATIONS_ARTIFACT_DIR="${OPERATIONS_ARTIFACT_DIR:?OPERATIONS_ARTIFACT_DIR is required}"
RELEASE_API_BASE="${RELEASE_API_BASE:-https://api.github.com}"
UPLOADS_API_BASE="${UPLOADS_API_BASE:-https://uploads.github.com}"
RELEASE_EVIDENCE_NAMES="${RELEASE_EVIDENCE_NAMES:-production-operations-latest.json legacy-container-cleanup-latest.json}"

if ! [[ "$GITHUB_REPOSITORY" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || \
  ! [[ "$RELEASE_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo 'RELEASE_EVIDENCE_UPLOAD_INPUT_INVALID' >&2
  exit 1
fi

for evidence_name in $RELEASE_EVIDENCE_NAMES; do
  case "$evidence_name" in
    production-operations-latest.json|legacy-container-cleanup-latest.json|production-backup-restore-latest.json|production-deferred-capabilities-latest.json|production-capacity-latest.json|production-four-space-latest.json|production-capacity-diagnostics-latest.json|production-capacity-host-admission-latest.json|production-limited-host-admission-latest.json|production-limited-capacity-latest.json|production-limited-four-space-latest.json|production-storage-cleanup-latest.json) ;;
    *)
      echo 'RELEASE_EVIDENCE_NAME_INVALID' >&2
      exit 1
      ;;
  esac
done

run_curl() {
  # CURL may intentionally contain a wrapper command in smoke tests.
  # shellcheck disable=SC2086
  $CURL "$@"
}

release_json="$(run_curl --fail --silent --show-error --request GET \
  "$RELEASE_API_BASE/repos/$GITHUB_REPOSITORY/releases/tags/$RELEASE_TAG" \
  --header "Authorization: Bearer $GH_TOKEN" \
  --header 'Accept: application/vnd.github+json' \
  --header 'X-GitHub-Api-Version: 2022-11-28')"

release_id="$(printf '%s' "$release_json" | "$PYTHON" -c '
import json
import sys

value = json.load(sys.stdin).get("id")
if not isinstance(value, int) or value <= 0:
    raise SystemExit(1)
print(value)
')" || {
  echo 'RELEASE_EVIDENCE_UPLOAD_RELEASE_INVALID' >&2
  exit 1
}

for evidence_name in $RELEASE_EVIDENCE_NAMES; do
  evidence_path="$OPERATIONS_ARTIFACT_DIR/$evidence_name"
  test -s "$evidence_path"
  existing_asset_id="$(printf '%s' "$release_json" | "$PYTHON" -c '
import json
import sys

target = sys.argv[1]
assets = json.load(sys.stdin).get("assets", [])
for asset in assets:
    if asset.get("name") == target and isinstance(asset.get("id"), int):
        print(asset["id"])
        break
' "$evidence_name")"
  if [ -n "$existing_asset_id" ]; then
    run_curl --fail --silent --show-error --request DELETE \
      "$RELEASE_API_BASE/repos/$GITHUB_REPOSITORY/releases/assets/$existing_asset_id" \
      --header "Authorization: Bearer $GH_TOKEN" \
      --header 'Accept: application/vnd.github+json' \
      --header 'X-GitHub-Api-Version: 2022-11-28' >/dev/null
  fi
  run_curl --fail --silent --show-error --request POST \
    "$UPLOADS_API_BASE/repos/$GITHUB_REPOSITORY/releases/$release_id/assets?name=$evidence_name" \
    --header "Authorization: Bearer $GH_TOKEN" \
    --header 'Accept: application/vnd.github+json' \
    --header 'Content-Type: application/json' \
    --header 'X-GitHub-Api-Version: 2022-11-28' \
    --data-binary "@$evidence_path" >/dev/null
done

echo "RELEASE_EVIDENCE_UPLOAD_OK $RELEASE_TAG"
