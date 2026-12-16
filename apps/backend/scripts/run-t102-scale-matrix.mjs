import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { createInitialStore } from '../server/logic.js';
import { createStoreStorage } from '../server/storage.js';
import { buildT102ScaleMatrix, seedT102ScaleCase } from '../tests/helpers/t102-scale-matrix.js';

const scriptPath = fileURLToPath(import.meta.url);
const workspaceRoot = path.resolve(path.dirname(scriptPath), '../../..');
const defaultReportPath = path.join(workspaceRoot, 'docs/reports/t102-scale-matrix.json');

export async function runT102ScaleMatrix({
  reportPath = defaultReportPath,
  loadSampleCount = 5
} = {}) {
  if (!Number.isInteger(loadSampleCount) || loadSampleCount < 1 || loadSampleCount > 20) {
    throw new Error('T102_LOAD_SAMPLE_COUNT_INVALID');
  }
  const previousDriver = process.env.STORAGE_DRIVER;
  const previousPath = process.env.SQLITE_DATABASE_PATH;
  const results = [];
  try {
    for (const specification of buildT102ScaleMatrix()) {
      results.push(await runCase(specification, loadSampleCount));
    }
  } finally {
    restoreEnvironment('STORAGE_DRIVER', previousDriver);
    restoreEnvironment('SQLITE_DATABASE_PATH', previousPath);
  }
  const report = {
    generatedAt: new Date().toISOString(),
    baselineCommit: currentCommit(),
    environment: {
      runtime: process.version,
      platform: `${process.platform}-${process.arch}`,
      storageDriver: 'sqlite',
      isolatedDatabasePerCase: true,
      syntheticDataOnly: true,
      viewport: '1440x1000',
      loadMeasurement: 'StructuredStoreRepository.loadStore via storage.read',
      browserPerformanceClaimed: false,
      productionPerformanceClaimed: false
    },
    cases: results
  };
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return report;
}

async function runCase(specification, loadSampleCount) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), `t102-${specification.id}-`));
  const databasePath = path.join(directory, 'case.sqlite');
  let storage;
  try {
    process.env.STORAGE_DRIVER = 'sqlite';
    process.env.SQLITE_DATABASE_PATH = databasePath;
    storage = createStoreStorage({ dataDir: directory });
    await storage.write(createInitialStore());
    storage.close();
    storage = null;
    const manifest = await seedT102ScaleCase({
      databasePath,
      organizationId: 'tenant_demo',
      operatorId: 'user_service',
      staffCount: specification.staffCount,
      customerCount: specification.customerCount,
      queueState: specification.queueState
    });
    storage = createStoreStorage({ dataDir: directory });
    const samples = [];
    let persisted;
    for (let index = 0; index < loadSampleCount; index += 1) {
      const startedAt = performance.now();
      try {
        const store = await storage.read();
        samples.push({ durationMs: performance.now() - startedAt, ok: true });
        persisted = summarizePersisted(store, manifest);
      } catch (error) {
        samples.push({ durationMs: performance.now() - startedAt, ok: false });
        throw error;
      }
    }
    assertPersisted(specification, persisted);
    return {
      ...specification,
      persisted,
      load: summarizeSamples(samples)
    };
  } finally {
    storage?.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

function summarizePersisted(store, manifest) {
  const enterprises = store.enterprises.filter((item) => manifest.enterpriseIds.includes(item.id));
  const tickets = store.tickets.filter((item) => manifest.ticketIds.includes(item.id));
  const staff = store.users.filter((item) => manifest.staffIds.includes(item.id));
  const access = store.userEnterpriseAccess.filter((item) => (
    manifest.staffIds.includes(item.userId) && manifest.enterpriseIds.includes(item.enterpriseId)
  ));
  return {
    staffCount: staff.length,
    customerCount: enterprises.length,
    ticketCount: tickets.length,
    accessGrantCount: access.length,
    longCustomerNameCount: enterprises.filter((item) => item.name.length >= 80).length,
    openTicketCount: tickets.filter((item) => item.status === 'open').length,
    organizationCount: new Set([
      ...staff.map((item) => item.organizationId),
      ...enterprises.map((item) => item.organizationId),
      ...tickets.map((item) => item.organizationId),
      ...access.map((item) => item.organizationId)
    ]).size
  };
}

function assertPersisted(specification, persisted) {
  const expectedTickets = specification.queueState === 'full' ? specification.customerCount : 0;
  if (persisted.staffCount !== specification.staffCount) throw new Error('T102_MATRIX_STAFF_COUNT_MISMATCH');
  if (persisted.customerCount !== specification.customerCount) throw new Error('T102_MATRIX_CUSTOMER_COUNT_MISMATCH');
  if (persisted.ticketCount !== expectedTickets || persisted.openTicketCount !== expectedTickets) {
    throw new Error('T102_MATRIX_QUEUE_COUNT_MISMATCH');
  }
  if (persisted.accessGrantCount !== specification.staffCount * specification.customerCount) {
    throw new Error('T102_MATRIX_ACCESS_COUNT_MISMATCH');
  }
  if (persisted.longCustomerNameCount !== 1) throw new Error('T102_MATRIX_LONG_NAME_MISMATCH');
  if (persisted.organizationCount !== 1) throw new Error('T102_MATRIX_TENANT_SCOPE_MISMATCH');
}

function summarizeSamples(samples) {
  const durations = samples.map((item) => item.durationMs).sort((left, right) => left - right);
  const errorCount = samples.filter((item) => !item.ok).length;
  return {
    sampleSize: samples.length,
    medianMs: roundedPercentile(durations, 0.5),
    p95Ms: roundedPercentile(durations, 0.95),
    minMs: Number(durations[0].toFixed(2)),
    maxMs: Number(durations.at(-1).toFixed(2)),
    errorCount,
    errorRate: Number((errorCount / samples.length).toFixed(4))
  };
}

function roundedPercentile(sorted, ratio) {
  const index = Math.max(0, Math.ceil(sorted.length * ratio) - 1);
  return Number(sorted[index].toFixed(2));
}

function currentCommit() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspaceRoot, encoding: 'utf8' }).trim();
}

function restoreEnvironment(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const report = await runT102ScaleMatrix();
  process.stdout.write(`${JSON.stringify({ ok: true, reportPath: defaultReportPath, cases: report.cases.length })}\n`);
}
