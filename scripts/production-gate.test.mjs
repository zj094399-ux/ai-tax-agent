import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PRODUCTION_GATE_CHECKS,
  productionGateEvidenceName,
  runProductionGate
} from './production-gate.mjs';
import { REQUIRED_PRODUCTION_GATE_CHECK_IDS } from './release-evidence.mjs';

const COMMIT_SHA = 'a'.repeat(40);
const TREE_SHA = 'b'.repeat(40);
const BASE_SHA = 'c'.repeat(40);

test('T42 production gate runs one ordered check list and writes immutable passing evidence', async () => {
  assert.deepEqual(PRODUCTION_GATE_CHECKS.map((check) => check.id), REQUIRED_PRODUCTION_GATE_CHECK_IDS);
  assert.equal(PRODUCTION_GATE_CHECKS.find((check) => check.id === 'dependency_audit').maxAttempts, 3);
  const calls = [];
  const writes = [];
  const result = await runProductionGate({
    commitSha: COMMIT_SHA,
    treeSha: TREE_SHA,
    baseSha: BASE_SHA,
    mode: 'test',
    checks: PRODUCTION_GATE_CHECKS,
    runCheck: async (check) => {
      calls.push(check.id);
      return { durationMs: 1 };
    },
    writeEvidence: async (name, evidence) => writes.push({ name, evidence }),
    now: () => '2026-07-16T00:00:00.000Z'
  });

  assert.deepEqual(calls, PRODUCTION_GATE_CHECKS.map((check) => check.id));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].name, `gate-evidence-${COMMIT_SHA}.json`);
  assert.equal(writes[0].evidence.result, 'passed');
  assert.equal(writes[0].evidence.commitSha, COMMIT_SHA);
  assert.equal(writes[0].evidence.treeSha, TREE_SHA);
  assert.equal(writes[0].evidence.productionBaseSha, BASE_SHA);
  assert.equal(result.result, 'passed');
});

test('T42 production gate retries only an explicitly bounded transient check and records attempts', async () => {
  const calls = [];
  const waits = [];
  const writes = [];
  const result = await runProductionGate({
    commitSha: COMMIT_SHA,
    treeSha: TREE_SHA,
    baseSha: BASE_SHA,
    mode: 'test',
    checks: [{ id: 'dependency_audit', command: 'npm', args: ['audit'], maxAttempts: 3, retryDelayMs: 10 }],
    runCheck: async (check) => {
      calls.push(check.id);
      if (calls.length < 3) throw new Error('synthetic network failure');
      return { durationMs: 1 };
    },
    wait: async (milliseconds) => waits.push(milliseconds),
    writeEvidence: async (name, evidence) => writes.push({ name, evidence }),
    now: () => '2026-07-16T00:00:00.000Z'
  });

  assert.deepEqual(calls, ['dependency_audit', 'dependency_audit', 'dependency_audit']);
  assert.deepEqual(waits, [10, 20]);
  assert.equal(result.checks[0].attempts, 3);
  assert.equal(writes.length, 1);
});

test('T42 production gate remains fail closed after bounded retry exhaustion', async () => {
  const calls = [];
  const writes = [];
  await assert.rejects(runProductionGate({
    commitSha: COMMIT_SHA,
    treeSha: TREE_SHA,
    baseSha: BASE_SHA,
    mode: 'test',
    checks: [{ id: 'dependency_audit', command: 'npm', args: ['audit'], maxAttempts: 3, retryDelayMs: 1 }],
    runCheck: async (check) => {
      calls.push(check.id);
      throw new Error('synthetic network failure');
    },
    wait: async () => {},
    writeEvidence: async (name, evidence) => writes.push({ name, evidence }),
    now: () => '2026-07-16T00:00:00.000Z'
  }), (error) => error.code === 'PRODUCTION_GATE_CHECK_FAILED');

  assert.deepEqual(calls, ['dependency_audit', 'dependency_audit', 'dependency_audit']);
  assert.deepEqual(writes, []);
});

test('T42 production gate stops on the first failed check and never emits passing evidence', async () => {
  const calls = [];
  const writes = [];
  await assert.rejects(
    runProductionGate({
      commitSha: COMMIT_SHA,
      treeSha: TREE_SHA,
      baseSha: BASE_SHA,
      mode: 'test',
      checks: [
        { id: 'quality', command: 'npm', args: ['run', 'test:ci'] },
        { id: 'release_drill', command: 'npm', args: ['run', 'test:release-drill'] }
      ],
      runCheck: async (check) => {
        calls.push(check.id);
        if (check.id === 'quality') throw new Error('synthetic test failure');
        return { durationMs: 1 };
      },
      writeEvidence: async (name, evidence) => writes.push({ name, evidence }),
      now: () => '2026-07-16T00:00:00.000Z'
    }),
    (error) => error.code === 'PRODUCTION_GATE_CHECK_FAILED'
  );
  assert.deepEqual(calls, ['quality']);
  assert.deepEqual(writes, []);
});

test('T42 production gate refuses passing evidence when validation dirties the source tree', async () => {
  const writes = [];
  await assert.rejects(runProductionGate({
    commitSha: COMMIT_SHA,
    treeSha: TREE_SHA,
    baseSha: BASE_SHA,
    mode: 'test',
    checks: [{ id: 'quality', command: 'npm', args: ['run', 'test:ci'] }],
    runCheck: async () => ({ durationMs: 1 }),
    validateClean: async () => { throw Object.assign(new Error('dirty'), { code: 'PRODUCTION_GATE_DIRTY_WORKTREE' }); },
    writeEvidence: async (name, evidence) => writes.push({ name, evidence }),
    now: () => '2026-07-16T00:00:00.000Z'
  }), (error) => error.code === 'PRODUCTION_GATE_DIRTY_WORKTREE');
  assert.deepEqual(writes, []);
});

test('T42 gate evidence filename requires a full commit SHA', () => {
  assert.equal(productionGateEvidenceName(COMMIT_SHA), `gate-evidence-${COMMIT_SHA}.json`);
  assert.throws(() => productionGateEvidenceName('a3c3e08'), /FULL_GIT_SHA_REQUIRED/);
});
