import test from 'node:test';
import assert from 'node:assert/strict';
import { createFifoSerializer } from './fifo-serializer.js';

test('FIFO serializer starts one mutation at a time in arrival order', async () => {
  const serializer = createFifoSerializer();
  const events = [];
  const firstGate = deferred();
  const secondGate = deferred();

  const first = serializer.run(async () => {
    events.push('first:start');
    await firstGate.promise;
    events.push('first:end');
    return 'first';
  });
  const second = serializer.run(async () => {
    events.push('second:start');
    await secondGate.promise;
    events.push('second:end');
    return 'second';
  });
  const third = serializer.run(async () => {
    events.push('third:start');
    events.push('third:end');
    return 'third';
  });

  await waitFor(() => events.length === 1);
  assert.deepEqual(events, ['first:start']);
  assert.deepEqual(serializer.snapshot(), { active: 1, queued: 2 });

  firstGate.resolve();
  assert.equal(await first, 'first');
  await waitFor(() => events.includes('second:start'));
  assert.deepEqual(events, ['first:start', 'first:end', 'second:start']);

  secondGate.resolve();
  assert.deepEqual(await Promise.all([second, third]), ['second', 'third']);
  assert.deepEqual(events, [
    'first:start',
    'first:end',
    'second:start',
    'second:end',
    'third:start',
    'third:end'
  ]);
  assert.deepEqual(serializer.snapshot(), { active: 0, queued: 0 });
});

test('FIFO serializer releases the queue after an exception', async () => {
  const serializer = createFifoSerializer();
  const firstGate = deferred();
  const events = [];

  const rejected = serializer.run(async () => {
    events.push('rejected:start');
    await firstGate.promise;
    throw Object.assign(new Error('synthetic mutation failure'), {
      code: 'SYNTHETIC_MUTATION_FAILURE'
    });
  });
  const recovered = serializer.run(async () => {
    events.push('recovered:start');
    return 'queue-released';
  });

  await waitFor(() => events.length === 1);
  firstGate.resolve();
  await assert.rejects(rejected, { code: 'SYNTHETIC_MUTATION_FAILURE' });
  assert.equal(await recovered, 'queue-released');
  assert.deepEqual(events, ['rejected:start', 'recovered:start']);
  assert.deepEqual(serializer.snapshot(), { active: 0, queued: 0 });
});

test('FIFO serializer waits for a tracked detached write before releasing the queue', async () => {
  const serializer = createFifoSerializer();
  const writeGate = deferred();
  const events = [];

  const first = serializer.run(async () => {
    events.push('first:start');
    const detachedWrite = writeGate.promise.then(() => {
      events.push('first:write-settled');
    });
    void serializer.track(detachedWrite);
    events.push('first:handler-returned');
    return 'first';
  });
  const second = serializer.run(async () => {
    events.push('second:start');
    return 'second';
  });

  await waitFor(() => events.includes('first:handler-returned'));
  assert.deepEqual(events, ['first:start', 'first:handler-returned']);
  assert.deepEqual(serializer.snapshot(), { active: 1, queued: 1 });

  writeGate.resolve();
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
  assert.deepEqual(events, [
    'first:start',
    'first:handler-returned',
    'first:write-settled',
    'second:start'
  ]);
  assert.deepEqual(serializer.snapshot(), { active: 0, queued: 0 });
});

test('a rejected tracked write is settled and does not strand the next mutation', async () => {
  const serializer = createFifoSerializer();
  const writeGate = deferred();
  const events = [];

  const first = serializer.run(async () => {
    const detachedWrite = writeGate.promise.then(() => {
      throw Object.assign(new Error('synthetic detached failure'), {
        code: 'SYNTHETIC_DETACHED_FAILURE'
      });
    });
    void serializer.track(detachedWrite).catch(() => {
      events.push('detached:reported');
    });
    return 'request-completed';
  });
  const second = serializer.run(async () => {
    events.push('second:start');
    return 'queue-released';
  });

  writeGate.resolve();
  assert.equal(await first, 'request-completed');
  assert.equal(await second, 'queue-released');
  assert.deepEqual(events, ['detached:reported', 'second:start']);
  assert.deepEqual(serializer.snapshot(), { active: 0, queued: 0 });
});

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
