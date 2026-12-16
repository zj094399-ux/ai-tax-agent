import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SUMMARY_KEYS = new Set([
  'schemaVersion', 'sanitized', 'releaseTag', 'backendImageDigest', 'productionHost',
  'isolatedPostgres', 'productionDatabaseConnected', 'syntheticDataOnly',
  'validationPassed', 'failedStage', 'sampleCounts', 'peaks', 'stagePeaks',
  'temporaryResourcesCleaned', 'completedAt'
]);
const STAGE_PATTERN = /^(?:initialization|seed-identities|approval-race|(?:100|500|1000)-(?:bootstrap|tickets|approvals|accounting-books|consultation|upload))$/;

export function summarizeProductionCapacityDiagnostics(records = {}, metadata = {}) {
  const releaseTag = String(metadata.releaseTag || '');
  const backendImageDigest = String(metadata.backendImageDigest || '');
  if (!/^v\d+\.\d+\.\d+$/.test(releaseTag)) throw new Error('CAPACITY_DIAGNOSTICS_RELEASE_TAG_INVALID');
  if (!/^sha256:[a-f0-9]{64}$/.test(backendImageDigest)) throw new Error('CAPACITY_DIAGNOSTICS_BACKEND_DIGEST_INVALID');

  const application = safeArray(records.application).map(safeApplicationSample);
  const docker = safeArray(records.docker).map(safeDockerSample).filter(Boolean);
  const postgres = safeArray(records.postgres).map(safePostgresSample);
  const host = safeArray(records.host).map(safeHostSample);
  const failedStage = safeStage(metadata.failedStage, true);
  const stages = [...new Set([...application, ...docker, ...postgres, ...host].map((sample) => sample.stage))]
    .filter(Boolean)
    .sort(stageSort);

  return {
    schemaVersion: 1,
    sanitized: true,
    releaseTag,
    backendImageDigest,
    productionHost: metadata.productionHost === true,
    isolatedPostgres: true,
    productionDatabaseConnected: false,
    syntheticDataOnly: true,
    validationPassed: metadata.validationPassed === true,
    failedStage,
    sampleCounts: {
      application: application.length,
      docker: docker.length,
      postgres: postgres.length,
      host: host.length
    },
    peaks: buildPeaks({ application, docker, postgres, host }),
    stagePeaks: stages.map((stage) => ({
      stage,
      ...buildStagePeaks({ application, docker, postgres, host }, stage)
    })),
    temporaryResourcesCleaned: metadata.temporaryResourcesCleaned === true,
    completedAt: String(metadata.completedAt || new Date().toISOString())
  };
}

export async function markCapacityDiagnosticsCleaned(filePath) {
  const value = JSON.parse(await fs.readFile(filePath, 'utf8'));
  if (new Set(Object.keys(value)).size !== SUMMARY_KEYS.size
    || Object.keys(value).some((key) => !SUMMARY_KEYS.has(key))
    || value.schemaVersion !== 1 || value.sanitized !== true) {
    throw new Error('CAPACITY_DIAGNOSTICS_SCHEMA_INVALID');
  }
  value.temporaryResourcesCleaned = true;
  const temporary = `${filePath}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporary, filePath);
}

function buildPeaks(records) {
  const appContainers = records.docker.filter((sample) => sample.role === 'app');
  const postgresContainers = records.docker.filter((sample) => sample.role === 'postgres');
  return {
    application: {
      probeLatencyMs: maximum(records.application, (sample) => sample.probeLatencyMs),
      eventLoopP95Ms: maximum(records.application, (sample) => sample.eventLoopDelay.p95Ms),
      eventLoopMaxMs: maximum(records.application, (sample) => sample.eventLoopDelay.maxMs),
      databasePoolExhaustionTotal: maximum(records.application, (sample) => sample.databasePoolExhaustionTotal),
      databaseErrorTotal: maximum(records.application, (sample) => sample.databaseErrorTotal),
      apiTimeoutTotal: maximum(records.application, (sample) => sample.apiTimeoutTotal)
    },
    containers: {
      app: containerPeaks(appContainers),
      postgres: containerPeaks(postgresContainers)
    },
    postgres: {
      connections: maximum(records.postgres, (sample) => sample.connections),
      activeQueries: maximum(records.postgres, (sample) => sample.activeQueries),
      waitingQueries: maximum(records.postgres, (sample) => sample.waitingQueries),
      lockWaiters: maximum(records.postgres, (sample) => sample.lockWaiters),
      longestActiveQueryMs: maximum(records.postgres, (sample) => sample.longestActiveQueryMs),
      waitEventTypes: waitEventMaxima(records.postgres)
    },
    host: {
      load1: maximum(records.host, (sample) => sample.load1),
      load5: maximum(records.host, (sample) => sample.load5),
      load15: maximum(records.host, (sample) => sample.load15),
      cpuUtilizationPercent: maximum(records.host, (sample) => sample.cpuUtilizationPercent),
      cpuIowaitPercent: maximum(records.host, (sample) => sample.cpuIowaitPercent),
      cpuStealPercent: maximum(records.host, (sample) => sample.cpuStealPercent),
      logicalCpuCount: maximum(records.host, (sample) => sample.logicalCpuCount),
      cpuQuotaCores: maximum(records.host, (sample) => sample.cpuQuotaCores),
      minimumMemoryAvailablePercent: minimum(records.host, (sample) => sample.memoryAvailablePercent)
    }
  };
}

function buildStagePeaks(records, stage) {
  const scoped = {
    application: records.application.filter((sample) => sample.stage === stage),
    docker: records.docker.filter((sample) => sample.stage === stage),
    postgres: records.postgres.filter((sample) => sample.stage === stage),
    host: records.host.filter((sample) => sample.stage === stage)
  };
  const peaks = buildPeaks(scoped);
  return {
    samples: scoped.application.length + scoped.docker.length + scoped.postgres.length + scoped.host.length,
    applicationEventLoopP95Ms: peaks.application.eventLoopP95Ms,
    appCpuPercent: peaks.containers.app.cpuPercent,
    postgresCpuPercent: peaks.containers.postgres.cpuPercent,
    postgresConnections: peaks.postgres.connections,
    postgresWaitingQueries: peaks.postgres.waitingQueries,
    postgresLongestActiveQueryMs: peaks.postgres.longestActiveQueryMs,
    hostLoad1: peaks.host.load1,
    hostCpuUtilizationPercent: peaks.host.cpuUtilizationPercent,
    hostCpuIowaitPercent: peaks.host.cpuIowaitPercent,
    hostCpuStealPercent: peaks.host.cpuStealPercent,
    hostLogicalCpuCount: peaks.host.logicalCpuCount,
    hostCpuQuotaCores: peaks.host.cpuQuotaCores,
    hostMinimumMemoryAvailablePercent: peaks.host.minimumMemoryAvailablePercent
  };
}

function containerPeaks(samples) {
  return {
    cpuPercent: maximum(samples, (sample) => sample.cpuPercent),
    memoryPercent: maximum(samples, (sample) => sample.memoryPercent),
    pids: maximum(samples, (sample) => sample.pids)
  };
}

function safeApplicationSample(sample = {}) {
  return {
    stage: safeStage(sample.stage),
    probeLatencyMs: nonNegative(sample.probeLatencyMs),
    eventLoopDelay: {
      p95Ms: nonNegative(sample.eventLoopDelay?.p95Ms),
      maxMs: nonNegative(sample.eventLoopDelay?.maxMs)
    },
    databasePoolExhaustionTotal: nonNegative(sample.databasePoolExhaustionTotal),
    databaseErrorTotal: nonNegative(sample.databaseErrorTotal),
    apiTimeoutTotal: nonNegative(sample.apiTimeoutTotal)
  };
}

function safeDockerSample(sample = {}) {
  const name = String(sample.name || '');
  const role = /(?:^|-)postgres(?:-|$)/.test(name) ? 'postgres'
    : /(?:^|-)app(?:-|$)/.test(name) ? 'app' : '';
  if (!role) return null;
  return {
    stage: safeStage(sample.stage),
    role,
    cpuPercent: percent(sample.cpu),
    memoryPercent: percent(sample.memoryPercent),
    pids: nonNegative(sample.pids)
  };
}

function safePostgresSample(sample = {}) {
  const waitEventTypes = {};
  for (const [key, value] of Object.entries(sample.waitEventTypes || {})) {
    if (/^[A-Za-z][A-Za-z0-9_ -]{0,39}$/.test(key)) waitEventTypes[key] = nonNegative(value);
  }
  return {
    stage: safeStage(sample.stage),
    connections: nonNegative(sample.connections),
    activeQueries: nonNegative(sample.activeQueries),
    waitingQueries: nonNegative(sample.waitingQueries),
    lockWaiters: nonNegative(sample.lockWaiters),
    longestActiveQueryMs: nonNegative(sample.longestActiveQueryMs),
    waitEventTypes
  };
}

function safeHostSample(sample = {}) {
  return {
    stage: safeStage(sample.stage),
    load1: nonNegative(sample.load1),
    load5: nonNegative(sample.load5),
    load15: nonNegative(sample.load15),
    cpuUtilizationPercent: boundedPercent(sample.cpuUtilizationPercent),
    cpuIowaitPercent: boundedPercent(sample.cpuIowaitPercent),
    cpuStealPercent: boundedPercent(sample.cpuStealPercent),
    logicalCpuCount: nonNegative(sample.logicalCpuCount),
    cpuQuotaCores: nonNegative(sample.cpuQuotaCores),
    memoryAvailablePercent: boundedPercent(sample.memoryAvailablePercent)
  };
}

function safeStage(value, allowEmpty = false) {
  const stage = String(value || '');
  if (!stage && allowEmpty) return '';
  if (!STAGE_PATTERN.test(stage)) throw new Error('CAPACITY_DIAGNOSTICS_STAGE_INVALID');
  return stage;
}

function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

function nonNegative(value) {
  const number = Number(value ?? 0);
  if (!Number.isFinite(number) || number < 0) throw new Error('CAPACITY_DIAGNOSTICS_NUMBER_INVALID');
  return round(number);
}

function percent(value) {
  return boundedPercent(String(value ?? '0').replace(/%$/, ''));
}

function boundedPercent(value) {
  const number = Number(value ?? 0);
  if (!Number.isFinite(number) || number < 0 || number > 100_000) {
    throw new Error('CAPACITY_DIAGNOSTICS_PERCENT_INVALID');
  }
  return round(number);
}

function maximum(items, getter) {
  return items.length ? round(Math.max(...items.map(getter))) : 0;
}

function minimum(items, getter) {
  return items.length ? round(Math.min(...items.map(getter))) : 0;
}

function waitEventMaxima(samples) {
  const result = {};
  for (const sample of samples) {
    for (const [key, value] of Object.entries(sample.waitEventTypes)) {
      result[key] = Math.max(result[key] || 0, value);
    }
  }
  return Object.fromEntries(Object.entries(result).sort(([left], [right]) => left.localeCompare(right)));
}

function stageSort(left, right) {
  const order = ['initialization', 'seed-identities', 'approval-race'];
  const leftIndex = order.indexOf(left);
  const rightIndex = order.indexOf(right);
  if (leftIndex >= 0 || rightIndex >= 0) return (leftIndex < 0 ? 99 : leftIndex) - (rightIndex < 0 ? 99 : rightIndex);
  return left.localeCompare(right, 'en', { numeric: true });
}

function round(value) {
  return Math.round(Number(value) * 1000) / 1000;
}

function parseArguments(argv) {
  return Object.fromEntries(argv.map((argument) => {
    const [key, ...value] = argument.replace(/^--/, '').split('=');
    return [key, value.join('=') || 'true'];
  }));
}

async function readNdjson(filePath) {
  const content = await fs.readFile(filePath, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return content.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function main() {
  const args = parseArguments(process.argv.slice(2));
  if (args['mark-cleaned']) {
    await markCapacityDiagnosticsCleaned(args['mark-cleaned']);
    return;
  }
  const evidenceDir = args['evidence-dir'];
  const output = args.output;
  if (!evidenceDir || !output) throw new Error('CAPACITY_DIAGNOSTICS_PATH_REQUIRED');
  const summary = summarizeProductionCapacityDiagnostics({
    application: await readNdjson(path.join(evidenceDir, 'application-resources.ndjson')),
    docker: await readNdjson(path.join(evidenceDir, 'docker-resources.ndjson')),
    postgres: await readNdjson(path.join(evidenceDir, 'postgres-resources.ndjson')),
    host: await readNdjson(path.join(evidenceDir, 'host-resources.ndjson'))
  }, {
    releaseTag: args['release-tag'],
    backendImageDigest: args['backend-digest'],
    productionHost: args['production-host'] === 'true',
    validationPassed: args['validation-passed'] === 'true',
    failedStage: args['failed-stage'] === 'none' ? '' : args['failed-stage']
  });
  await fs.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
  await fs.writeFile(output, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.code || error.message || 'CAPACITY_DIAGNOSTICS_FAILED'}\n`);
    process.exitCode = 1;
  });
}
