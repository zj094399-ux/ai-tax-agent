#!/bin/bash
set -Eeuo pipefail

PYTHON="${PYTHON:-python3}"
GETCONF="${GETCONF:-getconf}"
CPU_MAX_FILE="${CPU_MAX_FILE:-/sys/fs/cgroup/cpu.max}"
CPU_CFS_QUOTA_FILE="${CPU_CFS_QUOTA_FILE:-/sys/fs/cgroup/cpu/cpu.cfs_quota_us}"
CPU_CFS_PERIOD_FILE="${CPU_CFS_PERIOD_FILE:-/sys/fs/cgroup/cpu/cpu.cfs_period_us}"
MINIMUM_EFFECTIVE_CPU_CORES="${MINIMUM_EFFECTIVE_CPU_CORES:-4}"
OUTPUT="${CAPACITY_HOST_ADMISSION_OUTPUT:?CAPACITY_HOST_ADMISSION_OUTPUT is required}"

logical_cpu_count="$($GETCONF _NPROCESSORS_ONLN 2>/dev/null || true)"
quota_value=max
period_value=100000

if [ -r "$CPU_MAX_FILE" ]; then
  read -r quota_value period_value <"$CPU_MAX_FILE" || true
elif [ -r "$CPU_CFS_QUOTA_FILE" ] && [ -r "$CPU_CFS_PERIOD_FILE" ]; then
  quota_value="$(tr -d '[:space:]' <"$CPU_CFS_QUOTA_FILE")"
  period_value="$(tr -d '[:space:]' <"$CPU_CFS_PERIOD_FILE")"
  if [ "$quota_value" = -1 ]; then
    quota_value=max
  fi
fi

mkdir -p "$(dirname "$OUTPUT")"
pending="$OUTPUT.pending"
rm -f "$pending"
umask 077

set +e
"$PYTHON" - "$pending" "$logical_cpu_count" "$quota_value" "$period_value" \
  "$MINIMUM_EFFECTIVE_CPU_CORES" <<'PY'
import datetime
import json
import math
import sys

target, logical_raw, quota_raw, period_raw, minimum_raw = sys.argv[1:6]

try:
    logical = int(logical_raw)
    minimum = int(minimum_raw)
    period = int(period_raw)
    if logical < 1 or minimum < 1 or period < 1:
        raise ValueError
    if quota_raw == 'max':
        quota_cores = 0
        effective = logical
    else:
        quota = int(quota_raw)
        if quota < 1:
            raise ValueError
        quota_cores = quota / period
        effective = min(float(logical), quota_cores)
except (TypeError, ValueError):
    raise SystemExit(2)

def clean_number(value):
    if isinstance(value, float) and math.isclose(value, round(value), abs_tol=1e-9):
        return int(round(value))
    return round(value, 3)

value = {
    'schemaVersion': 1,
    'sanitized': True,
    'ok': effective >= minimum,
    'logicalCpuCount': logical,
    'cpuQuotaCores': clean_number(quota_cores),
    'effectiveCpuCores': clean_number(effective),
    'minimumEffectiveCpuCores': minimum,
    'checkedAt': datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z'),
}
with open(target, 'w', encoding='utf-8') as handle:
    json.dump(value, handle, ensure_ascii=False, separators=(',', ':'))
    handle.write('\n')
raise SystemExit(0 if value['ok'] else 3)
PY
status=$?
set -e

case "$status" in
  0)
    chmod 0600 "$pending"
    mv -f "$pending" "$OUTPUT"
    echo 'PRODUCTION_CAPACITY_HOST_ADMISSION_OK'
    ;;
  3)
    chmod 0600 "$pending"
    mv -f "$pending" "$OUTPUT"
    echo 'PRODUCTION_CAPACITY_HOST_ADMISSION_INSUFFICIENT' >&2
    exit 1
    ;;
  *)
    rm -f "$pending"
    echo 'PRODUCTION_CAPACITY_HOST_ADMISSION_PROBE_INVALID' >&2
    exit 1
    ;;
esac
