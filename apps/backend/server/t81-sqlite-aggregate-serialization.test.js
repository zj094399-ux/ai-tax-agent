import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createFifoSerializer } from './http/fifo-serializer.js';

const indexSource = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');

test('SQLite HTTP, startup and policy maintenance mutations share one aggregate serializer', () => {
  const genericWrapper = functionSource('runSqliteAggregateMutationOperation');
  const requestWrapper = functionSource('runSqliteAggregateMutation');
  const policyMaintenance = functionSource('runPolicyMaintenance');
  const listenCallback = sourceBetween('server.listen(port, host, async () => {', 'function enforceStartupReadinessGate');

  assert.match(genericWrapper, /sqliteAggregateMutationSerializer\.run\(operation\)/);
  assert.match(requestWrapper, /runSqliteAggregateMutationOperation\(operation\)/);
  assert.match(policyMaintenance, /runSqliteAggregateMutationOperation\(async \(\) =>/);
  assert.match(listenCallback, /runSqliteAggregateMutationOperation\(async \(\) =>/);
});

test('SQLite aggregate serializer tracks detached persistence before releasing a request', () => {
  const writeStore = functionSource('writeStore');

  assert.match(writeStore, /sqliteAggregateMutationSerializer\.track\(persistence\)/);
});

test('aggregate GET routes that persist access audits are mutation-classified while ordinary reads stay outside', () => {
  const predicate = functionSource('shouldSerializeSqliteAggregateMutation');

  assert.match(predicate, /\/api\/sessions\//);
  assert.match(predicate, /\/api\/chat\/attachments\//);
  assert.match(predicate, /content/);
  assert.doesNotMatch(predicate, /api\/bootstrap/);
});

test('one serializer preserves both background and HTTP cost facts across an external-call pause', async () => {
  const serializer = createFifoSerializer();
  const providerGate = deferred();
  const events = [];
  let persisted = { revision: 0, facts: [] };

  async function aggregateMutation(source, pause = null) {
    const snapshot = structuredClone(persisted);
    events.push(`${source}:read:${snapshot.revision}`);
    if (pause) await pause.promise;
    events.push(`${source}:provider-complete`);
    if (snapshot.revision !== persisted.revision) {
      throw Object.assign(new Error('stale aggregate snapshot'), {
        code: 'STORE_VERSION_CONFLICT'
      });
    }
    snapshot.revision += 1;
    snapshot.facts.push(source);
    persisted = snapshot;
  }

  const maintenance = serializer.run(() => aggregateMutation('maintenance', providerGate));
  const http = serializer.run(() => aggregateMutation('http-cost'));

  await waitFor(() => events.length === 1);
  assert.deepEqual(events, ['maintenance:read:0']);
  providerGate.resolve();
  await Promise.all([maintenance, http]);

  assert.deepEqual(events, [
    'maintenance:read:0',
    'maintenance:provider-complete',
    'http-cost:read:1',
    'http-cost:provider-complete'
  ]);
  assert.deepEqual(persisted, {
    revision: 2,
    facts: ['maintenance', 'http-cost']
  });
});

function functionSource(name) {
  const start = indexSource.indexOf(`function ${name}`);
  assert.notEqual(start, -1, `${name} must exist`);
  const nextFunction = indexSource.indexOf('\nfunction ', start + 1);
  return indexSource.slice(start, nextFunction === -1 ? undefined : nextFunction);
}

function sourceBetween(startMarker, endMarker) {
  const start = indexSource.indexOf(startMarker);
  const end = indexSource.indexOf(endMarker, start + 1);
  assert.notEqual(start, -1, `${startMarker} must exist`);
  assert.notEqual(end, -1, `${endMarker} must exist`);
  return indexSource.slice(start, end);
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('condition was not met');
}
