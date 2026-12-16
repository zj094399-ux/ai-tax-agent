#!/bin/bash
set -Eeuo pipefail

SCRIPT_ROOT="$(cd "$(dirname "$0")" && pwd)"
ADMISSION="$SCRIPT_ROOT/production-limited-host-admission.sh"
ROOT="$(mktemp -d "${TMPDIR:-/tmp}/zhangling-limited-host-smoke.XXXXXX")"
trap 'rm -rf "$ROOT"' EXIT

cat >"$ROOT/getconf" <<'SH'
#!/bin/bash
test "${1:-}" = _NPROCESSORS_ONLN
printf '%s\n' "${FAKE_CPU:?}"
SH
cat >"$ROOT/df" <<'SH'
#!/bin/bash
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
printf 'fake 999999999 1 %s 1%% /private\n' "${FAKE_DISK_KIB:?}"
SH
chmod +x "$ROOT/getconf" "$ROOT/df"

run_probe() {
  local cpu="$1" memory_kib="$2" disk_bytes="$3" output="$4"
  printf 'max 100000\n' >"$ROOT/cpu.max"
  printf 'MemTotal: %s kB\n' "$memory_kib" >"$ROOT/meminfo"
  FAKE_CPU="$cpu" FAKE_DISK_KIB="$((disk_bytes / 1024))" \
    GETCONF="$ROOT/getconf" DF="$ROOT/df" CPU_MAX_FILE="$ROOT/cpu.max" \
    MEMINFO_FILE="$ROOT/meminfo" LIMITED_HOST_ADMISSION_OUTPUT="$output" \
    "$ADMISSION"
}

run_probe 2 3670016 16106127360 "$ROOT/pass.json" | grep -q LIMITED_PRODUCTION_HOST_ADMISSION_OK
python3 - "$ROOT/pass.json" <<'PY'
import json, os, stat, sys
value=json.load(open(sys.argv[1],encoding='utf-8'))
assert value['ok'] is True
assert value['minimumEffectiveCpuCores'] == 2
assert value['minimumMemoryKiB'] == 3670016
assert value['minimumDiskAvailableBytes'] == 16106127360
assert value['sanitized'] is True
assert stat.S_IMODE(os.stat(sys.argv[1]).st_mode) == 0o600
text=open(sys.argv[1],encoding='utf-8').read().lower()
for forbidden in ['hostname','ip','mount','environment','container','/private']:
    assert forbidden not in text
PY

for scenario in '1 4194304 17179869184 cpu' '2 3145728 17179869184 memory' '2 4194304 15032385536 disk'; do
  read -r cpu memory disk label <<<"$scenario"
  if run_probe "$cpu" "$memory" "$disk" "$ROOT/$label.json" >"$ROOT/$label.out" 2>"$ROOT/$label.err"; then
    echo "$label below minimum unexpectedly passed" >&2
    exit 1
  fi
  grep -q LIMITED_PRODUCTION_HOST_ADMISSION_INSUFFICIENT "$ROOT/$label.err"
done

echo LIMITED_PRODUCTION_HOST_ADMISSION_SMOKE_OK
