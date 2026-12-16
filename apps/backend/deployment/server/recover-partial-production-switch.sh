#!/bin/bash
set -Eeuo pipefail

APP_ROOT="${APP_ROOT:-/srv/tax-app}"
CONTROL_PLANE_ROOT="${CONTROL_PLANE_ROOT:-$APP_ROOT/control-plane}"
CONTROL_PLANE_CURRENT="${CONTROL_PLANE_CURRENT:-$CONTROL_PLANE_ROOT/current}"
DEPLOYED_MANIFEST="${DEPLOYED_MANIFEST:-$APP_ROOT/rollback/deployed.env}"
NGINX_UPSTREAM_FILE="${NGINX_UPSTREAM_FILE:-/etc/nginx/conf.d/zhangling-backend-upstream.conf}"
PUBLIC_HEALTH_URL="${PUBLIC_HEALTH_URL:-https://app.tax.example/health/ready}"
PUBLIC_APP_ORIGIN="${PUBLIC_APP_ORIGIN:-${PUBLIC_HEALTH_URL%/health/ready}}"
DOCKER="${DOCKER:-sudo docker}"

: "${RELEASE_TAG:?RELEASE_TAG is required}"
: "${COMMIT_SHA:?COMMIT_SHA is required}"
: "${RELEASE_RUN_ID:?RELEASE_RUN_ID is required}"
: "${RELEASE_RUN_ATTEMPT:?RELEASE_RUN_ATTEMPT is required}"
: "${EXPECTED_RELEASE_MANIFEST:?EXPECTED_RELEASE_MANIFEST is required}"

[[ "$RELEASE_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$COMMIT_SHA" =~ ^[0-9a-f]{40}$ ]]
[[ "$RELEASE_RUN_ID" =~ ^[1-9][0-9]{5,20}$ ]]
[[ "$RELEASE_RUN_ATTEMPT" =~ ^[1-9][0-9]{0,2}$ ]]
test "$(git rev-list -n 1 "refs/tags/$RELEASE_TAG")" = "$COMMIT_SHA"

candidate_root="$CONTROL_PLANE_ROOT/candidates/$COMMIT_SHA-$RELEASE_RUN_ID-$RELEASE_RUN_ATTEMPT"
promoted_root="$CONTROL_PLANE_ROOT/releases/$COMMIT_SHA-$RELEASE_RUN_ID-$RELEASE_RUN_ATTEMPT"
working_root=""
move_candidate=false

if [ -d "$candidate_root" ]; then
  case "$(CDPATH= cd -- "$candidate_root" && pwd -P)" in
    "$(CDPATH= cd -- "$CONTROL_PLANE_ROOT/candidates" && pwd -P)"/*) ;;
    *) echo CANDIDATE_CONTROL_ROOT_OUTSIDE_STAGING >&2; exit 1 ;;
  esac
  working_root="$candidate_root"
  move_candidate=true
elif [ -d "$promoted_root" ]; then
  test "$(CDPATH= cd -- "$promoted_root" && pwd -P)" = "$promoted_root"
  working_root="$promoted_root"
else
  echo PARTIAL_SWITCH_CANDIDATE_MISSING >&2
  exit 1
fi

manifest="$working_root/release-manifest.env"
runtime_env="$working_root/release-runtime.env"
source_env="$working_root/source.env"
source_root="$working_root/source"
test -s "$manifest"
test -s "$EXPECTED_RELEASE_MANIFEST"
cmp -s "$EXPECTED_RELEASE_MANIFEST" "$manifest" || {
  echo PARTIAL_SWITCH_RELEASE_MANIFEST_MISMATCH >&2
  exit 1
}
test -s "$runtime_env"
test -s "$source_env"
test -d "$source_root"

manifest_value() {
  local key="$1"
  sed -n "s/^${key}=//p" "$manifest" | tail -n 1
}

source_value() {
  local key="$1"
  sed -n "s/^${key}=//p" "$source_env" | tail -n 1
}

test "$(manifest_value RELEASE_TAG)" = "$RELEASE_TAG"
test "$(manifest_value GIT_SHA)" = "$COMMIT_SHA"
test "$(manifest_value WORKFLOW_RUN_ID)" = "$RELEASE_RUN_ID"
test "$(manifest_value WORKFLOW_RUN_ATTEMPT)" = "$RELEASE_RUN_ATTEMPT"
test "$(manifest_value RELEASE_ENVIRONMENT)" = production
test "$(source_value GIT_SHA)" = "$COMMIT_SHA"

backend_image="$(manifest_value BACKEND_IMAGE)"
frontend_image="$(manifest_value FRONTEND_IMAGE)"
backend_digest="$(manifest_value BACKEND_IMAGE_DIGEST)"
frontend_digest="$(manifest_value FRONTEND_IMAGE_DIGEST)"
approval_run_id="$(manifest_value APPROVAL_RUN_ID)"
approval_record="$(manifest_value APPROVAL_RECORD)"
gate_file="$(manifest_value GATE_EVIDENCE_FILE)"
release_file="$(manifest_value RELEASE_EVIDENCE_FILE)"
gate_hash="$(manifest_value GATE_EVIDENCE_SHA256)"
release_hash="$(manifest_value RELEASE_EVIDENCE_SHA256)"
[[ "$backend_digest" =~ ^sha256:[0-9a-f]{64}$ ]]
[[ "$frontend_digest" =~ ^sha256:[0-9a-f]{64}$ ]]
[[ "$gate_hash" =~ ^[0-9a-f]{64}$ ]]
[[ "$release_hash" =~ ^[0-9a-f]{64}$ ]]
[[ "$approval_record" =~ ^[A-Za-z0-9._:/-]{6,120}$ ]]
test "$backend_image" = "${backend_image%@*}@$backend_digest"
test "$frontend_image" = "${frontend_image%@*}@$frontend_digest"
case "$gate_file" in gate-evidence-"$COMMIT_SHA".json) ;; *) exit 1 ;; esac
case "$release_file" in release-evidence-"$COMMIT_SHA".json) ;; *) exit 1 ;; esac
test "$(sha256sum "$working_root/evidence/$gate_file" | awk '{print $1}')" = "$gate_hash"
test "$(sha256sum "$working_root/evidence/$release_file" | awk '{print $1}')" = "$release_hash"

frontend_release_dir="$APP_ROOT/releases/$COMMIT_SHA/frontend"
test -s "$frontend_release_dir/index.html"
if [ "$(realpath "$APP_ROOT/current")" != "$(realpath "$(dirname "$frontend_release_dir")")" ]; then
  echo PARTIAL_SWITCH_FRONTEND_TARGET_MISMATCH >&2
  exit 1
fi

upstream_ports="$(
  sudo awk '/^[[:space:]]*server[[:space:]]+127\.0\.0\.1:(3101|3102);/ {
    value=$2; sub(/^127\.0\.0\.1:/, "", value); sub(/;$/, "", value); print value
  }' "$NGINX_UPSTREAM_FILE"
)"
if [ "$(printf '%s\n' "$upstream_ports" | awk 'NF { count += 1 } END { print count + 0 }')" -ne 1 ]; then
  echo PARTIAL_SWITCH_NGINX_UPSTREAM_MISMATCH >&2
  exit 1
fi
active_port="$(printf '%s\n' "$upstream_ports" | awk 'NF { print; exit }')"
case "$active_port" in
  3101) active_slot=blue ;;
  3102) active_slot=green ;;
  *) echo PARTIAL_SWITCH_NGINX_UPSTREAM_MISMATCH >&2; exit 1 ;;
esac
active_container="zhangling-app-$active_slot"
test "$($DOCKER inspect -f '{{.State.Running}}' "$active_container")" = true
if [ "$($DOCKER inspect -f '{{.Config.Image}}' "$active_container")" != "$backend_image" ]; then
  echo PARTIAL_SWITCH_BACKEND_IMAGE_MISMATCH >&2
  exit 1
fi

assert_stable_ready() {
  local url="$1"
  local code="$2"
  local response=""
  for _ in 1 2 3 4 5; do
    response="$(curl -fsS --max-time 10 "$url")" || {
      echo "$code" >&2
      return 1
    }
    printf '%s' "$response" | grep -q '"status":"ready"' || {
      echo "$code" >&2
      return 1
    }
    sleep 0.4
  done
}

assert_stable_ready "http://127.0.0.1:$active_port/health/ready" PARTIAL_SWITCH_CANDIDATE_HEALTH_UNSTABLE
assert_stable_ready "$PUBLIC_HEALTH_URL" PARTIAL_SWITCH_PUBLIC_HEALTH_UNSTABLE
sudo nginx -t

for path in /login /app/customer /app/internal /app/internal/org-admin /app/platform; do
  response="$(curl -fsSL --max-time 10 "$PUBLIC_APP_ORIGIN$path")"
  printf '%s' "$response" | grep -Eqi '<!doctype html|<html'
  asset_path="$(printf '%s' "$response" | grep -Eo '<script[^>]+src="[^"]+\.js[^"]*"' | head -n 1 | sed -E 's/.*src="([^"]+)"/\1/')"
  test -n "$asset_path"
  case "$asset_path" in
    /*) curl -fsS --max-time 10 "$PUBLIC_APP_ORIGIN$asset_path" >/dev/null ;;
    *) echo PARTIAL_SWITCH_PUBLIC_FRONTEND_ASSET_INVALID >&2; exit 1 ;;
  esac
done

schema_version="$($DOCKER exec "$active_container" node -e \
  "import('./apps/backend/server/db/schema.js').then(m=>console.log(Math.max(...m.FOUNDATION_MIGRATIONS.map(x=>x.version))))")"
[[ "$schema_version" =~ ^[1-9][0-9]*$ ]]

deployed_file="$working_root/deployed.env"
if [ ! -e "$deployed_file" ]; then
  DEPLOYED_OUTPUT="$deployed_file" \
  DEPLOYED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  RELEASE_TAG_VALUE="$RELEASE_TAG" \
  APPROVAL_RUN_ID_VALUE="$approval_run_id" \
  ACTIVE_SLOT_VALUE="$active_slot" \
  ACTIVE_PORT_VALUE="$active_port" \
  ACTIVE_CONTAINER_VALUE="$active_container" \
  ACTIVE_FRONTEND_DIR_VALUE="$frontend_release_dir" \
  ACTIVE_BACKEND_IMAGE_VALUE="$backend_image" \
  ACTIVE_FRONTEND_IMAGE_VALUE="$frontend_image" \
  ACTIVE_GIT_SHA_VALUE="$COMMIT_SHA" \
  ACTIVE_SCHEMA_VERSION_VALUE="$schema_version" \
  BACKEND_IMAGE_DIGEST_VALUE="$backend_digest" \
  FRONTEND_IMAGE_DIGEST_VALUE="$frontend_digest" \
  ACTIVE_CONTROL_ROOT_VALUE="$promoted_root" \
  ACTIVE_SOURCE_ROOT_VALUE="$promoted_root/source" \
  ACTIVE_RUNTIME_ENV_VALUE="$promoted_root/release-runtime.env" \
  node <<'NODE'
const fs = require('node:fs');
const values = [
  ['DEPLOYED_AT', process.env.DEPLOYED_AT],
  ['RELEASE_TAG', process.env.RELEASE_TAG_VALUE],
  ['APPROVAL_RUN_ID', process.env.APPROVAL_RUN_ID_VALUE],
  ['ACTIVE_SLOT', process.env.ACTIVE_SLOT_VALUE],
  ['ACTIVE_PORT', process.env.ACTIVE_PORT_VALUE],
  ['ACTIVE_CONTAINER', process.env.ACTIVE_CONTAINER_VALUE],
  ['ACTIVE_FRONTEND_DIR', process.env.ACTIVE_FRONTEND_DIR_VALUE],
  ['ACTIVE_BACKEND_IMAGE', process.env.ACTIVE_BACKEND_IMAGE_VALUE],
  ['ACTIVE_FRONTEND_IMAGE', process.env.ACTIVE_FRONTEND_IMAGE_VALUE],
  ['ACTIVE_GIT_SHA', process.env.ACTIVE_GIT_SHA_VALUE],
  ['ACTIVE_SCHEMA_VERSION', process.env.ACTIVE_SCHEMA_VERSION_VALUE],
  ['BACKEND_IMAGE_DIGEST', process.env.BACKEND_IMAGE_DIGEST_VALUE],
  ['FRONTEND_IMAGE_DIGEST', process.env.FRONTEND_IMAGE_DIGEST_VALUE],
  ['ACTIVE_CONTROL_ROOT', process.env.ACTIVE_CONTROL_ROOT_VALUE],
  ['ACTIVE_SOURCE_ROOT', process.env.ACTIVE_SOURCE_ROOT_VALUE],
  ['ACTIVE_RUNTIME_ENV', process.env.ACTIVE_RUNTIME_ENV_VALUE]
];
for (const [key, value] of values) {
  if (!value || /[\r\n]/.test(value)) throw new Error(`DEPLOYED_VALUE_INVALID:${key}`);
}
fs.writeFileSync(
  process.env.DEPLOYED_OUTPUT,
  `${values.map(([key, value]) => `${key}=${value}`).join('\n')}\n`,
  { mode: 0o600, flag: 'wx' }
);
NODE
else
  test "$(sed -n 's/^ACTIVE_GIT_SHA=//p' "$deployed_file")" = "$COMMIT_SHA"
  test "$(sed -n 's/^ACTIVE_CONTAINER=//p' "$deployed_file")" = "$active_container"
fi

if [ "$move_candidate" = true ]; then
  test ! -e "$promoted_root"
  mv "$candidate_root" "$promoted_root"
fi

next_link="${CONTROL_PLANE_CURRENT}.recovery-next.$$"
test ! -e "$next_link"
ln -s "$promoted_root" "$next_link"
python3 -c 'import os,sys; os.replace(sys.argv[1], sys.argv[2])' "$next_link" "$CONTROL_PLANE_CURRENT"
sync

test "$(readlink "$CONTROL_PLANE_CURRENT")" = "$promoted_root"
test -L "$DEPLOYED_MANIFEST"
test "$(sed -n 's/^ACTIVE_GIT_SHA=//p' "$DEPLOYED_MANIFEST")" = "$COMMIT_SHA"
test "$(sed -n 's/^RELEASE_TAG=//p' "$DEPLOYED_MANIFEST")" = "$RELEASE_TAG"
assert_stable_ready "$PUBLIC_HEALTH_URL" PARTIAL_SWITCH_PUBLIC_HEALTH_UNSTABLE
echo "PARTIAL_SWITCH_RECOVERY_OK $RELEASE_TAG $COMMIT_SHA $active_slot $active_port"
