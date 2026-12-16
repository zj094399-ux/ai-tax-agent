#!/bin/bash
set -Eeuo pipefail

ROOT="$(mktemp -d "${TMPDIR:-/tmp}/zhangling-limited-capacity-smoke.XXXXXX")"
trap 'rm -rf "$ROOT"' EXIT
SCRIPT="$(cd "$(dirname "$0")" && pwd)/production-limited-capacity-validation.sh"

python3 - "$ROOT/valid.json" <<'PY'
import json,sys
value={
 'productionDatabaseConnected':False,'realDataUsed':False,'providersDisabled':True,
 'releaseTag':'v1.2.3','commitSha':'a'*40,'backendImageDigest':'sha256:'+'b'*64,
 'profile':{'totalActive':10,'standardActive':8,'queueMax':20,'queueTimeoutMs':3000,'retryAfterSeconds':5},
 'scenarios':[{'concurrency':5,'requestCount':100,'successRate':100,'p95Ms':900},{'concurrency':8,'requestCount':100,'successRate':100,'p95Ms':1400},{'concurrency':10,'requestCount':100,'successRate':100,'p95Ms':1900}],
 'integrity':{'duplicateWrites':0,'lostWrites':0,'scopeViolations':0},
 'healthP95Ms':400,'healthSuccessRate':100,'eventLoopP95Ms':90,
 'availableMemoryBytes':2147483648,'diskAvailableBytes':21474836480,
 'reservation':{'standardActive':8,'criticalActive':2},
 'overflow':{'active':10,'queued':20,'rejected':1,'retryAfterSeconds':5},
 'timeoutMs':3000,'timeoutObservedP50Ms':3005,'cancelledQueueDelayedWrites':0,
 'approvalWinners':1,'soakSeconds':1800,'soakSuccessRate':100}
json.dump(value,open(sys.argv[1],'w'))
PY
LIMITED_CAPACITY_RAW_INPUT="$ROOT/valid.json" LIMITED_CAPACITY_EVIDENCE_OUTPUT="$ROOT/evidence.json" "$SCRIPT" \
  | grep -q LIMITED_PRODUCTION_CAPACITY_VALIDATION_OK
python3 - "$ROOT/evidence.json" <<'PY'
import json,os,stat,sys
value=json.load(open(sys.argv[1])); assert value['ok'] is True; assert value['sanitized'] is True
assert stat.S_IMODE(os.stat(sys.argv[1]).st_mode)==0o600
PY
python3 - "$ROOT/valid.json" "$ROOT/invalid.json" <<'PY'
import json,sys
value=json.load(open(sys.argv[1])); value['realDataUsed']=True
json.dump(value,open(sys.argv[2],'w'))
PY
if LIMITED_CAPACITY_RAW_INPUT="$ROOT/invalid.json" LIMITED_CAPACITY_EVIDENCE_OUTPUT="$ROOT/invalid-evidence.json" "$SCRIPT" >/dev/null 2>&1; then
  echo invalid limited evidence unexpectedly passed >&2; exit 1
fi
echo LIMITED_PRODUCTION_CAPACITY_VALIDATION_SMOKE_OK
