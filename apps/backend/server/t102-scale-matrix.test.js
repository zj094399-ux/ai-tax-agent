import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  buildT102ScaleMatrix,
  buildT102ScaleCase,
  cleanupT102ScaleCase,
  seedT102ScaleCase
} from '../tests/helpers/t102-scale-matrix.js';
import { createStoreStorage } from './storage.js';
import { createInitialStore, normalizeStore, publicStoreForUser } from './logic.js';

test('T102 scale matrix fixes single and five-person teams across 1/50/200 customers and empty/full queues', () => {
  const matrix = buildT102ScaleMatrix();

  assert.equal(matrix.length, 12);
  assert.deepEqual([...new Set(matrix.map((item) => item.staffCount))], [1, 5]);
  assert.deepEqual([...new Set(matrix.map((item) => item.customerCount))], [1, 50, 200]);
  assert.deepEqual([...new Set(matrix.map((item) => item.queueState))], ['empty', 'full']);
  assert.equal(new Set(matrix.map((item) => item.id)).size, 12);
  assert.equal(matrix.every((item) => item.syntheticDataOnly && item.viewport === '1440x1000'), true);
  assert.equal(matrix.every((item) => item.longCustomerName.length >= 80), true);
  assert.equal(matrix.every((item) => item.longCustomerName.length <= 120), true);
});

test('T102 scale cases record a comparable operation denominator instead of hiding empty or single-item work', () => {
  const empty = buildT102ScaleCase({ staffCount: 1, customerCount: 50, queueState: 'empty' });
  assert.deepEqual(empty.operation, {
    denominator: 0,
    baselineClicks: 0,
    baselineManualInputs: 0,
    efficientClicks: 0,
    efficientManualInputs: 0,
    operationStages: 0,
    expectedClickReductionRate: 0
  });

  const single = buildT102ScaleCase({ staffCount: 5, customerCount: 1, queueState: 'full' });
  assert.equal(single.operation.denominator, 1);
  assert.equal(single.operation.baselineClicks, 2);
  assert.equal(single.operation.efficientClicks, 2);
  assert.equal(single.operation.expectedClickReductionRate, 0);

  const batch = buildT102ScaleCase({ staffCount: 5, customerCount: 200, queueState: 'full' });
  assert.equal(batch.operation.denominator, 200);
  assert.equal(batch.operation.baselineClicks, 400);
  assert.equal(batch.operation.efficientClicks, 3);
  assert.equal(batch.operation.operationStages, 3);
  assert.equal(batch.operation.expectedClickReductionRate, 0.9925);
});

test('T102 scale case rejects values outside the fixed acceptance matrix', () => {
  assert.throws(() => buildT102ScaleCase({ staffCount: 2, customerCount: 50, queueState: 'full' }), /T102_STAFF_COUNT_INVALID/);
  assert.throws(() => buildT102ScaleCase({ staffCount: 5, customerCount: 20, queueState: 'full' }), /T102_CUSTOMER_COUNT_INVALID/);
  assert.throws(() => buildT102ScaleCase({ staffCount: 5, customerCount: 50, queueState: 'partial' }), /T102_QUEUE_STATE_INVALID/);
});

test('T102 scale fixture persists a five-person, 50-customer full queue with scoped access and one long name', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 't102-scale-matrix-'));
  const databasePath = path.join(directory, 'matrix.sqlite');
  const previousDriver = process.env.STORAGE_DRIVER;
  const previousPath = process.env.SQLITE_DATABASE_PATH;
  process.env.STORAGE_DRIVER = 'sqlite';
  process.env.SQLITE_DATABASE_PATH = databasePath;
  let storage = createStoreStorage({ dataDir: directory });
  try {
    await storage.write(createInitialStore());
    storage.close();
    const manifest = await seedT102ScaleCase({
      databasePath,
      organizationId: 'tenant_demo',
      operatorId: 'user_service',
      staffCount: 5,
      customerCount: 50,
      queueState: 'full'
    });
    storage = createStoreStorage({ dataDir: directory });
    const store = normalizeStore(await storage.read());
    const customers = store.enterprises.filter((item) => manifest.enterpriseIds.includes(item.id));
    const tickets = store.tickets.filter((item) => manifest.ticketIds.includes(item.id));
    const scopedAccess = store.userEnterpriseAccess.filter((item) => (
      manifest.staffIds.includes(item.userId) && manifest.enterpriseIds.includes(item.enterpriseId)
    ));

    assert.equal(manifest.staffIds.length, 5);
    assert.equal(customers.length, 50);
    assert.equal(tickets.length, 50);
    assert.equal(tickets.every((item) => item.status === 'open' && item.organizationId === 'tenant_demo'), true);
    assert.equal(scopedAccess.length, 250);
    assert.equal(customers.filter((item) => item.name.length >= 80).length, 1);
    assert.equal(customers.every((item) => item.organizationId === 'tenant_demo'), true);
    assert.equal(publicStoreForUser(store, 'user_service').enterprises.filter((item) => manifest.enterpriseIds.includes(item.id)).length, 50);
    storage.close();
    await cleanupT102ScaleCase({ databasePath, manifest });
    storage = createStoreStorage({ dataDir: directory });
    const cleaned = await storage.read();
    assert.equal(cleaned.enterprises.some((item) => manifest.enterpriseIds.includes(item.id)), false);
    assert.equal(cleaned.users.some((item) => manifest.staffIds.slice(1).includes(item.id)), false);
  } finally {
    storage.close();
    if (previousDriver === undefined) delete process.env.STORAGE_DRIVER;
    else process.env.STORAGE_DRIVER = previousDriver;
    if (previousPath === undefined) delete process.env.SQLITE_DATABASE_PATH;
    else process.env.SQLITE_DATABASE_PATH = previousPath;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
