#!/bin/bash
set -Eeuo pipefail

SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP_ROOT="$(mktemp -d)"
BIN_ROOT="$TMP_ROOT/bin"
EVIDENCE_ROOT="$TMP_ROOT/evidence"
CALLS_FILE="$TMP_ROOT/curl-calls"
mkdir -p "$BIN_ROOT" "$EVIDENCE_ROOT"
trap 'rm -rf "$TMP_ROOT"' EXIT

printf '{"ok":true,"kind":"operations"}\n' > "$EVIDENCE_ROOT/production-operations-latest.json"
printf '{"ok":true,"kind":"cleanup"}\n' > "$EVIDENCE_ROOT/legacy-container-cleanup-latest.json"
printf '{"ok":true,"kind":"restore"}\n' > "$EVIDENCE_ROOT/production-backup-restore-latest.json"
printf '{"ok":true,"kind":"deferred"}\n' > "$EVIDENCE_ROOT/production-deferred-capabilities-latest.json"
printf '{"ok":true,"kind":"capacity"}\n' > "$EVIDENCE_ROOT/production-capacity-latest.json"
printf '{"ok":true,"kind":"four-space"}\n' > "$EVIDENCE_ROOT/production-four-space-latest.json"
printf '{"ok":true,"kind":"capacity-diagnostics"}\n' > "$EVIDENCE_ROOT/production-capacity-diagnostics-latest.json"
printf '{"ok":true,"kind":"capacity-host-admission"}\n' > "$EVIDENCE_ROOT/production-capacity-host-admission-latest.json"
printf '{"ok":true,"kind":"limited-host-admission"}\n' > "$EVIDENCE_ROOT/production-limited-host-admission-latest.json"

cat > "$BIN_ROOT/curl" <<'SH'
#!/bin/bash
set -Eeuo pipefail
args="$*"
printf '%s\n' "$args" >> "${CALLS_FILE:?}"
case "$args" in
  *"/releases/tags/v1.0.8"*)
    printf '%s\n' '{"id":42,"assets":[{"id":71,"name":"production-operations-latest.json"}]}'
    ;;
  *"/releases/assets/71"*) ;;
  *"/releases/42/assets?name=production-operations-latest.json"*) ;;
  *"/releases/42/assets?name=legacy-container-cleanup-latest.json"*) ;;
  *"/releases/42/assets?name=production-backup-restore-latest.json"*) ;;
  *"/releases/42/assets?name=production-deferred-capabilities-latest.json"*) ;;
  *"/releases/42/assets?name=production-capacity-latest.json"*) ;;
  *"/releases/42/assets?name=production-four-space-latest.json"*) ;;
  *"/releases/42/assets?name=production-capacity-diagnostics-latest.json"*) ;;
  *"/releases/42/assets?name=production-capacity-host-admission-latest.json"*) ;;
  *"/releases/42/assets?name=production-limited-host-admission-latest.json"*) ;;
  *)
    echo "unexpected curl call: $args" >&2
    exit 1
    ;;
esac
SH
chmod +x "$BIN_ROOT/curl"

CURL="$BIN_ROOT/curl" \
CALLS_FILE="$CALLS_FILE" \
GH_TOKEN='smoke-token' \
GITHUB_REPOSITORY='example/zhangling' \
RELEASE_TAG='v1.0.8' \
OPERATIONS_ARTIFACT_DIR="$EVIDENCE_ROOT" \
RELEASE_API_BASE='https://api.example' \
UPLOADS_API_BASE='https://uploads.example' \
  bash "$SCRIPT_ROOT/upload-release-evidence.sh"

grep -Fq 'DELETE https://api.example/repos/example/zhangling/releases/assets/71' "$CALLS_FILE"
grep -Fq 'POST https://uploads.example/repos/example/zhangling/releases/42/assets?name=production-operations-latest.json' "$CALLS_FILE"
grep -Fq 'POST https://uploads.example/repos/example/zhangling/releases/42/assets?name=legacy-container-cleanup-latest.json' "$CALLS_FILE"

: > "$CALLS_FILE"
RELEASE_EVIDENCE_NAMES='production-limited-host-admission-latest.json production-operations-latest.json legacy-container-cleanup-latest.json' \
CURL="$BIN_ROOT/curl" \
CALLS_FILE="$CALLS_FILE" \
GH_TOKEN='smoke-token' \
GITHUB_REPOSITORY='example/zhangling' \
RELEASE_TAG='v1.0.8' \
OPERATIONS_ARTIFACT_DIR="$EVIDENCE_ROOT" \
RELEASE_API_BASE='https://api.example' \
UPLOADS_API_BASE='https://uploads.example' \
  bash "$SCRIPT_ROOT/upload-release-evidence.sh"
grep -Fq 'POST https://uploads.example/repos/example/zhangling/releases/42/assets?name=production-limited-host-admission-latest.json' "$CALLS_FILE"
grep -Fq 'POST https://uploads.example/repos/example/zhangling/releases/42/assets?name=production-operations-latest.json' "$CALLS_FILE"
grep -Fq 'POST https://uploads.example/repos/example/zhangling/releases/42/assets?name=legacy-container-cleanup-latest.json' "$CALLS_FILE"
test "$(grep -Fc 'POST https://uploads.example/repos/example/zhangling/releases/42/assets?name=' "$CALLS_FILE")" -eq 3

RELEASE_EVIDENCE_NAMES='production-backup-restore-latest.json' \
CURL="$BIN_ROOT/curl" \
CALLS_FILE="$CALLS_FILE" \
GH_TOKEN='smoke-token' \
GITHUB_REPOSITORY='example/zhangling' \
RELEASE_TAG='v1.0.8' \
OPERATIONS_ARTIFACT_DIR="$EVIDENCE_ROOT" \
RELEASE_API_BASE='https://api.example' \
UPLOADS_API_BASE='https://uploads.example' \
  bash "$SCRIPT_ROOT/upload-release-evidence.sh"
grep -Fq 'POST https://uploads.example/repos/example/zhangling/releases/42/assets?name=production-backup-restore-latest.json' "$CALLS_FILE"

RELEASE_EVIDENCE_NAMES='production-deferred-capabilities-latest.json' \
CURL="$BIN_ROOT/curl" \
CALLS_FILE="$CALLS_FILE" \
GH_TOKEN='smoke-token' \
GITHUB_REPOSITORY='example/zhangling' \
RELEASE_TAG='v1.0.8' \
OPERATIONS_ARTIFACT_DIR="$EVIDENCE_ROOT" \
RELEASE_API_BASE='https://api.example' \
UPLOADS_API_BASE='https://uploads.example' \
  bash "$SCRIPT_ROOT/upload-release-evidence.sh"
grep -Fq 'POST https://uploads.example/repos/example/zhangling/releases/42/assets?name=production-deferred-capabilities-latest.json' "$CALLS_FILE"

RELEASE_EVIDENCE_NAMES='production-capacity-latest.json production-four-space-latest.json' \
CURL="$BIN_ROOT/curl" \
CALLS_FILE="$CALLS_FILE" \
GH_TOKEN='smoke-token' \
GITHUB_REPOSITORY='example/zhangling' \
RELEASE_TAG='v1.0.8' \
OPERATIONS_ARTIFACT_DIR="$EVIDENCE_ROOT" \
RELEASE_API_BASE='https://api.example' \
UPLOADS_API_BASE='https://uploads.example' \
  bash "$SCRIPT_ROOT/upload-release-evidence.sh"
grep -Fq 'POST https://uploads.example/repos/example/zhangling/releases/42/assets?name=production-capacity-latest.json' "$CALLS_FILE"
grep -Fq 'POST https://uploads.example/repos/example/zhangling/releases/42/assets?name=production-four-space-latest.json' "$CALLS_FILE"

RELEASE_EVIDENCE_NAMES='production-capacity-diagnostics-latest.json' \
CURL="$BIN_ROOT/curl" \
CALLS_FILE="$CALLS_FILE" \
GH_TOKEN='smoke-token' \
GITHUB_REPOSITORY='example/zhangling' \
RELEASE_TAG='v1.0.8' \
OPERATIONS_ARTIFACT_DIR="$EVIDENCE_ROOT" \
RELEASE_API_BASE='https://api.example' \
UPLOADS_API_BASE='https://uploads.example' \
  bash "$SCRIPT_ROOT/upload-release-evidence.sh"
grep -Fq 'POST https://uploads.example/repos/example/zhangling/releases/42/assets?name=production-capacity-diagnostics-latest.json' "$CALLS_FILE"

RELEASE_EVIDENCE_NAMES='production-capacity-host-admission-latest.json' \
CURL="$BIN_ROOT/curl" \
CALLS_FILE="$CALLS_FILE" \
GH_TOKEN='smoke-token' \
GITHUB_REPOSITORY='example/zhangling' \
RELEASE_TAG='v1.0.8' \
OPERATIONS_ARTIFACT_DIR="$EVIDENCE_ROOT" \
RELEASE_API_BASE='https://api.example' \
UPLOADS_API_BASE='https://uploads.example' \
  bash "$SCRIPT_ROOT/upload-release-evidence.sh"
grep -Fq 'POST https://uploads.example/repos/example/zhangling/releases/42/assets?name=production-capacity-host-admission-latest.json' "$CALLS_FILE"

if RELEASE_EVIDENCE_NAMES='../secret.json' \
  CURL="$BIN_ROOT/curl" \
  CALLS_FILE="$CALLS_FILE" \
  GH_TOKEN='smoke-token' \
  GITHUB_REPOSITORY='example/zhangling' \
  RELEASE_TAG='v1.0.8' \
  OPERATIONS_ARTIFACT_DIR="$EVIDENCE_ROOT" \
  RELEASE_API_BASE='https://api.example' \
  UPLOADS_API_BASE='https://uploads.example' \
    bash "$SCRIPT_ROOT/upload-release-evidence.sh" >"$TMP_ROOT/invalid.out" 2>"$TMP_ROOT/invalid.err"; then
  echo 'invalid release evidence name unexpectedly passed' >&2
  exit 1
fi
grep -Fq 'RELEASE_EVIDENCE_NAME_INVALID' "$TMP_ROOT/invalid.err"
echo 'RELEASE_EVIDENCE_UPLOAD_SMOKE_OK'
