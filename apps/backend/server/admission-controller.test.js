import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CapacityBusyError,
  createAdmissionController
} from './http/admission-controller.js';

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

const turn = () => new Promise((resolve) => setImmediate(resolve));

test('admission controller caps active and queued work and rejects request 31', async () => {
  const controller = createAdmissionController({
    totalActive: 10,
    standardActive: 8,
    queueMax: 20,
    queueTimeoutMs: 1000
  });
  const holds = Array.from({ length: 30 }, () => deferred());
  const requests = [];

  for (let index = 0; index < 8; index += 1) {
    requests.push(controller.run({ lane: 'standard', routeTemplate: '/standard' }, () => holds[index].promise));
  }
  for (let index = 8; index < 10; index += 1) {
    requests.push(controller.run({ lane: 'critical', routeTemplate: '/critical' }, () => holds[index].promise));
  }
  for (let index = 10; index < 30; index += 1) {
    requests.push(controller.run({ lane: 'standard', routeTemplate: '/queued' }, () => holds[index].promise));
  }
  await turn();

  assert.deepEqual(controller.snapshot().active, { total: 10, standard: 8, critical: 2 });
  assert.deepEqual(controller.snapshot().queued, { total: 20, standard: 20, critical: 0 });
  await assert.rejects(
    controller.run({ lane: 'standard', routeTemplate: '/overflow' }, async () => 'never'),
    (error) => error instanceof CapacityBusyError
      && error.code === 'SYSTEM_CAPACITY_BUSY'
      && error.httpStatus === 503
      && error.reason === 'queue_full'
  );

  for (const hold of holds) hold.resolve('done');
  await Promise.all(requests);
  assert.deepEqual(controller.snapshot(), {
    active: { total: 0, standard: 0, critical: 0 },
    queued: { total: 0, standard: 0, critical: 0 }
  });
});

test('queued critical work is admitted before queued standard work', async () => {
  const controller = createAdmissionController({
    totalActive: 1,
    standardActive: 1,
    queueMax: 4,
    queueTimeoutMs: 1000
  });
  const active = deferred();
  const critical = deferred();
  const order = [];
  const running = controller.run({ lane: 'standard' }, async () => {
    order.push('active');
    return active.promise;
  });
  const queuedStandard = controller.run({ lane: 'standard' }, async () => {
    order.push('standard');
    return 'standard';
  });
  const queuedCritical = controller.run({ lane: 'critical' }, async () => {
    order.push('critical');
    return critical.promise;
  });
  await turn();
  active.resolve('active');
  await turn();
  assert.deepEqual(order, ['active', 'critical']);
  critical.resolve('critical');
  await Promise.all([running, queuedStandard, queuedCritical]);
  assert.deepEqual(order, ['active', 'critical', 'standard']);
});

test('queued work times out with a stable capacity error and is removed', async () => {
  const controller = createAdmissionController({
    totalActive: 1,
    standardActive: 1,
    queueMax: 1,
    queueTimeoutMs: 15
  });
  const active = deferred();
  const running = controller.run({ lane: 'standard' }, () => active.promise);
  await assert.rejects(
    controller.run({ lane: 'standard' }, async () => 'never'),
    (error) => error instanceof CapacityBusyError
      && error.reason === 'queue_timeout'
      && error.waitMs >= 0
  );
  assert.equal(controller.snapshot().queued.total, 0);
  active.resolve('done');
  await running;
});

test('aborted queued work is removed without consuming a slot', async () => {
  const controller = createAdmissionController({
    totalActive: 1,
    standardActive: 1,
    queueMax: 1,
    queueTimeoutMs: 1000
  });
  const active = deferred();
  const abortController = new AbortController();
  const running = controller.run({ lane: 'standard' }, () => active.promise);
  const queued = controller.run({ lane: 'standard', signal: abortController.signal }, async () => 'never');
  await turn();
  abortController.abort();
  await assert.rejects(queued, (error) => (
    error instanceof CapacityBusyError && error.reason === 'aborted'
  ));
  assert.equal(controller.snapshot().queued.total, 0);
  active.resolve('done');
  await running;
});

test('thrown work always releases its active slot', async () => {
  const events = [];
  const controller = createAdmissionController({
    totalActive: 1,
    standardActive: 1,
    queueMax: 1,
    queueTimeoutMs: 1000
  }, {
    onChange: (snapshot) => events.push(snapshot)
  });

  await assert.rejects(
    controller.run({ lane: 'critical', routeTemplate: '/critical' }, async () => {
      throw new Error('expected-work-error');
    }),
    /expected-work-error/
  );
  assert.deepEqual(controller.snapshot(), {
    active: { total: 0, standard: 0, critical: 0 },
    queued: { total: 0, standard: 0, critical: 0 }
  });
  assert.equal(events.some((snapshot) => snapshot.active.critical === 1), true);
  assert.equal(events.at(-1).active.total, 0);
});
