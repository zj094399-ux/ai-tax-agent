#!/bin/bash
set -Eeuo pipefail

PYTHON="${PYTHON:-python3}"
GETCONF="${GETCONF:-getconf}"
DF="${DF:-df}"
CPU_MAX_FILE="${CPU_MAX_FILE:-/sys/fs/cgroup/cpu.max}"
CPU_CFS_QUOTA_FILE="${CPU_CFS_QUOTA_FILE:-/sys/fs/cgroup/cpu/cpu.cfs_quota_us}"
CPU_CFS_PERIOD_FILE="${CPU_CFS_PERIOD_FILE:-/sys/fs/cgroup/cpu/cpu.cfs_period_us}"
MEMINFO_FILE="${MEMINFO_FILE:-/proc/meminfo}"
DISK_PATH="${DISK_PATH:-/}"
OUTPUT="${LIMITED_HOST_ADMISSION_OUTPUT:?LIMITED_HOST_ADMISSION_OUTPUT is required}"

logical_cpu_count="$($GETCONF _NPROCESSORS_ONLN 2>/dev/null || true)"
quota_value=max
period_value=100000
if [ -r "$CPU_MAX_FILE" ]; then
  read -r quota_value period_value <"$CPU_MAX_FILE" || true
elif [ -r "$CPU_CFS_QUOTA_FILE" ] && [ -r "$CPU_CFS_PERIOD_FILE" ]; then
  quota_value="$(tr -d '[:space:]' <"$CPU_CFS_QUOTA_FILE")"
  period_value="$(tr -d '[:space:]' <"$CPU_CFS_PERIOD_FILE")"
  [ "$quota_value" = -1 ] && quota_value=max
fi
memory_kib="$(awk '$1 == "MemTotal:" { print $2; exit }' "$MEMINFO_FILE" 2>/dev/null || true)"
disk_available_kib="$($DF -Pk "$DISK_PATH" 2>/dev/null | awk 'NR == 2 { print $4; exit }' || true)"

mkdir -p "$(dirname "$OUTPUT")"
pending="$OUTPUT.pending"
rm -f "$pending"
umask 077

set +e
"$PYTHON" - "$pending" "$logical_cpu_count" "$quota_value" "$period_value" "$memory_kib" "$disk_available_kib" <<'PY'
import datetime, json, math, sys
target, logical_raw, quota_raw, period_raw, memory_raw, disk_kib_raw = sys.argv[1:7]
try:
    logical=int(logical_raw); period=int(period_raw); memory_kib=int(memory_raw); disk_kib=int(disk_kib_raw)
    if min(logical,period,memory_kib,disk_kib) < 1: raise ValueError
    if quota_raw == 'max': quota_cores=0; effective=float(logical)
    else:
        quota=int(quota_raw)
        if quota < 1: raise ValueError
        quota_cores=quota/period; effective=min(float(logical),quota_cores)
except (TypeError,ValueError):
    raise SystemExit(2)
minimum_cpu=2; minimum_memory_kib=3670016; minimum_disk_bytes=16106127360
disk_bytes=disk_kib*1024
clean=lambda value: int(round(value)) if isinstance(value,float) and math.isclose(value,round(value),abs_tol=1e-9) else round(value,3)
value={
  'schemaVersion':1,'sanitized':True,
  'ok':effective>=minimum_cpu and memory_kib>=minimum_memory_kib and disk_bytes>=minimum_disk_bytes,
  'logicalCpuCount':logical,'cpuQuotaCores':clean(quota_cores),'effectiveCpuCores':clean(effective),
  'minimumEffectiveCpuCores':minimum_cpu,'memoryKiB':memory_kib,'minimumMemoryKiB':minimum_memory_kib,
  'diskAvailableBytes':disk_bytes,'minimumDiskAvailableBytes':minimum_disk_bytes,
  'checkedAt':datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00','Z')
}
with open(target,'w',encoding='utf-8') as handle:
    json.dump(value,handle,ensure_ascii=False,separators=(',',':')); handle.write('\n')
raise SystemExit(0 if value['ok'] else 3)
PY
status=$?
set -e

case "$status" in
  0) chmod 0600 "$pending"; mv -f "$pending" "$OUTPUT"; echo LIMITED_PRODUCTION_HOST_ADMISSION_OK ;;
  3) chmod 0600 "$pending"; mv -f "$pending" "$OUTPUT"; echo LIMITED_PRODUCTION_HOST_ADMISSION_INSUFFICIENT >&2; exit 1 ;;
  *) rm -f "$pending"; echo LIMITED_PRODUCTION_HOST_ADMISSION_PROBE_INVALID >&2; exit 1 ;;
esac
