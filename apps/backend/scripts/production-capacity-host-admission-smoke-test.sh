#!/bin/bash
set -Eeuo pipefail

SCRIPT_ROOT="$(cd "$(dirname "$0")" && pwd)"
ADMISSION="$SCRIPT_ROOT/production-capacity-host-admission.sh"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/zhangling-capacity-host-admission-smoke.XXXXXX")"
trap 'rm -rf "$ROOT"' EXIT

fake_getconf="$ROOT/getconf"
cpu_max="$ROOT/cpu.max"
cpu_quota="$ROOT/cpu.cfs_quota_us"
cpu_period="$ROOT/cpu.cfs_period_us"

cat >"$fake_getconf" <<'SH'
#!/bin/bash
set -Eeuo pipefail
test "${1:-}" = _NPROCESSORS_ONLN
printf '%s\n' "${FAKE_LOGICAL_CPU_COUNT:?}"
SH
chmod +x "$fake_getconf"

run_admission() {
  local logical_count="$1" cpu_max_value="$2" output="$3"
  printf '%s\n' "$cpu_max_value" >"$cpu_max"
  FAKE_LOGICAL_CPU_COUNT="$logical_count" \
    GETCONF="$fake_getconf" \
    CPU_MAX_FILE="$cpu_max" \
    CPU_CFS_QUOTA_FILE="$cpu_quota" \
    CPU_CFS_PERIOD_FILE="$cpu_period" \
    CAPACITY_HOST_ADMISSION_OUTPUT="$output" \
    "$ADMISSION"
}

run_admission 8 'max 100000' "$ROOT/unlimited.json" \
  | grep -q 'PRODUCTION_CAPACITY_HOST_ADMISSION_OK'
python3 - "$ROOT/unlimited.json" <<'PY'
import json
import os
import stat
import sys

value = json.load(open(sys.argv[1], encoding='utf-8'))
assert value['ok'] is True
assert value['logicalCpuCount'] == 8
assert value['cpuQuotaCores'] == 0
assert value['effectiveCpuCores'] == 8
assert value['minimumEffectiveCpuCores'] == 4
assert value['sanitized'] is True
assert stat.S_IMODE(os.stat(sys.argv[1]).st_mode) == 0o600
PY

run_admission 4 'max 100000' "$ROOT/minimum.json" >/dev/null

if run_admission 8 '300000 100000' "$ROOT/quota-too-small.json" \
  >"$ROOT/quota-too-small.out" 2>"$ROOT/quota-too-small.err"; then
  echo 'quota below minimum unexpectedly passed' >&2
  exit 1
fi
grep -q 'PRODUCTION_CAPACITY_HOST_ADMISSION_INSUFFICIENT' "$ROOT/quota-too-small.err"
python3 - "$ROOT/quota-too-small.json" <<'PY'
import json
import sys

value = json.load(open(sys.argv[1], encoding='utf-8'))
assert value['ok'] is False
assert value['logicalCpuCount'] == 8
assert value['cpuQuotaCores'] == 3
assert value['effectiveCpuCores'] == 3
assert value['minimumEffectiveCpuCores'] == 4
PY

if run_admission 2 'max 100000' "$ROOT/logical-too-small.json" \
  >"$ROOT/logical-too-small.out" 2>"$ROOT/logical-too-small.err"; then
  echo 'logical CPU count below minimum unexpectedly passed' >&2
  exit 1
fi
grep -q 'PRODUCTION_CAPACITY_HOST_ADMISSION_INSUFFICIENT' "$ROOT/logical-too-small.err"

if run_admission invalid 'max 100000' "$ROOT/invalid.json" \
  >"$ROOT/invalid.out" 2>"$ROOT/invalid.err"; then
  echo 'invalid logical CPU count unexpectedly passed' >&2
  exit 1
fi
grep -q 'PRODUCTION_CAPACITY_HOST_ADMISSION_PROBE_INVALID' "$ROOT/invalid.err"
test ! -e "$ROOT/invalid.json"

echo 'PRODUCTION_CAPACITY_HOST_ADMISSION_SMOKE_OK'
