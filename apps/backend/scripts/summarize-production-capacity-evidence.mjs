import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ALLOWED_SCENARIOS = new Set([
  'bootstrap', 'tickets', 'approvals', 'accounting-books', 'consultation', 'upload', 'login'
]);
const ALLOWED_STAGES = new Set([100, 500, 1000]);

export function summarizeProductionCapacityEvidence(records, metadata) {
  const releaseTag = String(metadata?.releaseTag || '');
  const backendImageDigest = String(metadata?.backendImageDigest || '');
  if (!/^v\d+\.\d+\.\d+$/.test(releaseTag)) throw new Error('CAPACITY_RELEASE_TAG_INVALID');
  if (!/^sha256:[a-f0-9]{64}$/.test(backendImageDigest)) throw new Error('CAPACITY_BACKEND_DIGEST_INVALID');
  const capacity = Array.isArray(records?.capacity) ? records.capacity : [];
  if (!capacity.length) throw new Error('CAPACITY_RESULTS_REQUIRED');
  const results = capacity.map(safeCapacityResult);
  const integrityRecords = Array.isArray(records?.integrity) ? records.integrity : [];
  const writes = integrityRecords.filter((item) => ['consultation', 'upload'].includes(item?.kind));
  const approval = integrityRecords.find((item) => item?.kind === 'approval');
  const integrity = {
    writesPassed: writes.length > 0 && writes.every((item) => item.evaluation?.passed === true),
    approvalRacePassed: approval?.evaluation?.passed === true,
    scopeViolations: sum(writes, 'scopeViolations'),
    duplicates: sum(writes, 'duplicates')
  };
  const ok = results.every((item) => item.passed)
    && integrity.writesPassed && integrity.approvalRacePassed
    && integrity.scopeViolations === 0 && integrity.duplicates === 0;
  return {
    ok,
    releaseTag,
    backendImageDigest,
    productionHost: metadata?.productionHost === true,
    isolatedPostgres: true,
    productionDatabaseConnected: false,
    syntheticDataOnly: true,
    externalProvidersEnabled: false,
    attachmentStorage: 'ephemeral_validation_volume',
    results,
    integrity,
    temporaryResourcesCleaned: metadata?.temporaryResourcesCleaned === true,
    completedAt: String(metadata?.completedAt || new Date().toISOString())
  };
}

export async function markCapacitySummaryCleaned(filePath) {
  const value = JSON.parse(await fs.readFile(filePath, 'utf8'));
  const expected = new Set([
    'ok', 'releaseTag', 'backendImageDigest', 'productionHost', 'isolatedPostgres',
    'productionDatabaseConnected', 'syntheticDataOnly', 'externalProvidersEnabled',
    'attachmentStorage', 'results', 'integrity', 'temporaryResourcesCleaned', 'completedAt'
  ]);
  if (Object.keys(value).some((key) => !expected.has(key)) || value.ok !== true) {
    throw new Error('CAPACITY_SUMMARY_SCHEMA_INVALID');
  }
  value.temporaryResourcesCleaned = true;
  const temporary = `${filePath}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporary, filePath);
}

function safeCapacityResult(record) {
  const concurrency = Number(record?.concurrency);
  const scenario = String(record?.scenario || '');
  if (!ALLOWED_STAGES.has(concurrency) || !ALLOWED_SCENARIOS.has(scenario)) {
    throw new Error('CAPACITY_RESULT_SCOPE_INVALID');
  }
  return {
    concurrency,
    scenario,
    requests: nonNegative(record.requests),
    successes: nonNegative(record.successes),
    failures: nonNegative(record.failures),
    successRate: finite(record.successRate),
    p95Ms: finite(record.p95Ms),
    thresholdSuccessRate: finite(record.thresholds?.minSuccessRate),
    thresholdP95Ms: finite(record.thresholds?.maxP95Ms),
    passed: record.evaluation?.passed === true
  };
}

function sum(items, field) {
  return items.reduce((total, item) => total + nonNegative(item?.[field]), 0);
}

function nonNegative(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error('CAPACITY_RESULT_NUMBER_INVALID');
  return number;
}

function finite(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error('CAPACITY_RESULT_NUMBER_INVALID');
  return number;
}

function parseArguments(argv) {
  return Object.fromEntries(argv.map((argument) => {
    const [key, ...value] = argument.replace(/^--/, '').split('=');
    return [key, value.join('=') || 'true'];
  }));
}

async function readEvidence(directory) {
  const capacity = [];
  const integrity = [];
  for (const name of await fs.readdir(directory)) {
    if (!name.endsWith('.json')) continue;
    const value = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
    if (name.endsWith('-integrity.json')) integrity.push(value);
    else if (/^(100|500|1000)-(bootstrap|tickets|approvals|accounting-books|consultation|upload|login)\.json$/.test(name)) capacity.push(value);
  }
  return { capacity, integrity };
}

async function main() {
  const args = parseArguments(process.argv.slice(2));
  if (args['mark-cleaned']) {
    await markCapacitySummaryCleaned(args['mark-cleaned']);
    return;
  }
  const evidenceDir = args['evidence-dir'];
  const output = args.output;
  if (!evidenceDir || !output) throw new Error('CAPACITY_SUMMARY_PATH_REQUIRED');
  const summary = summarizeProductionCapacityEvidence(await readEvidence(evidenceDir), {
    releaseTag: args['release-tag'],
    backendImageDigest: args['backend-digest'],
    productionHost: args['production-host'] === 'true'
  });
  await fs.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
  await fs.writeFile(output, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.code || error.message || 'CAPACITY_SUMMARY_FAILED'}\n`);
    process.exitCode = 1;
  });
}
