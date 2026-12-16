import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  handleCapacityValidationRoute,
  resolveCapacityValidationLane
} from './http/capacity-validation-route.js';

test('synthetic capacity hold is hidden unless explicitly enabled with isolated source and token', async () => {
  const base = request();
  assert.equal(await handleCapacityValidationRoute(base, {}), null);
  assert.equal(await handleCapacityValidationRoute(base, env(), { remoteAddress: '192.0.2.10' }), null);
  assert.equal(await handleCapacityValidationRoute({ ...base, token: 'wrong' }, env()), null);
});

test('synthetic capacity hold clamps work to 1-5000 ms and never receives business data', async () => {
  const waits = [];
  const result = await handleCapacityValidationRoute(request({ holdMs: 9000 }), env(), {
    wait: async (ms) => waits.push(ms),
    now: sequenceNow(100, 5100)
  });
  assert.deepEqual(waits, [5000]);
  assert.deepEqual(result, {
    status: 200,
    body: { ok: true, heldMs: 5000, startedAtMs: 100, completedAtMs: 5100 }
  });

  const minimum = await handleCapacityValidationRoute(request({ holdMs: -1 }), env(), {
    wait: async (ms) => waits.push(ms)
  });
  assert.equal(minimum.body.heldMs, 1);
  assert.equal(JSON.stringify(result).includes('organization'), false);
});

test('synthetic status proves an aborted queued validation never started', async () => {
  const validationId = 'cancel-proof-123';
  const before = await handleCapacityValidationRoute(request({
    action: 'status', validationId
  }, '/internal/capacity/status'), env());
  assert.deepEqual(before, { status: 200, body: { ok: true, started: false } });
  await handleCapacityValidationRoute(request({ holdMs: 1, validationId }), env());
  const after = await handleCapacityValidationRoute(request({
    action: 'status', validationId
  }, '/internal/capacity/status'), env());
  assert.deepEqual(after, { status: 200, body: { ok: true, started: true } });
});

test('synthetic critical lane is server-validated from isolated source and token', () => {
  assert.equal(resolveCapacityValidationLane({
    method: 'POST',
    pathname: '/internal/capacity/hold',
    token: env().CAPACITY_SYNTHETIC_TOKEN,
    lane: 'critical',
    remoteAddress: '172.20.0.1'
  }, env()), 'critical');
  assert.equal(resolveCapacityValidationLane({
    method: 'POST',
    pathname: '/internal/capacity/hold',
    token: 'wrong',
    lane: 'critical',
    remoteAddress: '172.20.0.1'
  }, env()), null);
  assert.equal(resolveCapacityValidationLane({
    method: 'POST',
    pathname: '/api/approvals/review',
    token: env().CAPACITY_SYNTHETIC_TOKEN,
    lane: 'critical',
    remoteAddress: '172.20.0.1'
  }, env()), null);
});

test('synthetic hold is inside admission and after health and CSRF handling', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const health = source.indexOf('url.pathname === "/health/live"');
  const csrf = source.indexOf('const csrfCheck = validateCookieMutationOrigin');
  const admission = source.indexOf('await requestAdmission.run');
  const synthetic = source.indexOf('handleCapacityValidationRoute', admission);
  assert.equal(health < csrf && csrf < admission && admission < synthetic, true);
});

function env() {
  return { CAPACITY_SYNTHETIC_VALIDATION: 'true', CAPACITY_SYNTHETIC_TOKEN: '0123456789abcdef0123456789abcdef' };
}

function request(body = { holdMs: 10 }, pathname = '/internal/capacity/hold') {
  return {
    method: 'POST',
    pathname,
    token: '0123456789abcdef0123456789abcdef',
    remoteAddress: '127.0.0.1',
    body
  };
}

function sequenceNow(...values) {
  return () => values.shift();
}
