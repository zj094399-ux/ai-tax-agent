import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { runT102ScaleMatrix } from '../scripts/run-t102-scale-matrix.mjs';

test('T102 scale runner materializes all 12 isolated datasets and records repeatable load samples', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 't102-scale-runner-'));
  const reportPath = path.join(directory, 'report.json');
  try {
    const report = await runT102ScaleMatrix({ reportPath, loadSampleCount: 3 });

    assert.equal(report.cases.length, 12);
    assert.equal(report.environment.storageDriver, 'sqlite');
    assert.equal(report.environment.syntheticDataOnly, true);
    assert.equal(report.cases.every((item) => item.load.sampleSize === 3), true);
    assert.equal(report.cases.every((item) => item.persisted.staffCount === item.staffCount), true);
    assert.equal(report.cases.every((item) => item.persisted.customerCount === item.customerCount), true);
    assert.equal(report.cases.every((item) => item.persisted.ticketCount === item.operation.denominator), true);
    assert.equal(report.cases.every((item) => item.persisted.longCustomerNameCount === 1), true);
    assert.equal(report.cases.every((item) => item.load.errorCount === 0), true);
    assert.deepEqual(JSON.parse(await fs.readFile(reportPath, 'utf8')), report);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
