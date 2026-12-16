import test from 'node:test';
import assert from 'node:assert/strict';
import { executeProviderOperation } from './providers/external-provider-runtime.js';

test('external provider runtime fails closed on timeout', async () => {
  const result = await executeProviderOperation({
    errorNamespace: 'TEST_PROVIDER',
    provider: 'fictional',
    operation: 'recognize',
    timeoutMs: 10,
    invoke: () => new Promise(() => {}),
    validateResult: () => true
  });

  assert.deepEqual(result, {
    ok: false,
    provider: 'fictional',
    operation: 'recognize',
    attemptCount: 1,
    errorCode: 'TEST_PROVIDER_TIMEOUT'
  });
});

test('external provider runtime classifies an adapter TimeoutError as timeout', async () => {
  const result = await executeProviderOperation({
    errorNamespace: 'TEST_PROVIDER',
    provider: 'fictional',
    operation: 'recognize',
    timeoutMs: 100,
    invoke: async () => {
      const error = new Error('fictional adapter timeout');
      error.name = 'TimeoutError';
      throw error;
    },
    validateResult: () => true
  });

  assert.equal(result.errorCode, 'TEST_PROVIDER_TIMEOUT');
  assert.equal(result.attemptCount, 1);
});

test('external provider runtime retries one rate limit and then succeeds', async () => {
  let attempts = 0;
  const result = await executeProviderOperation({
    errorNamespace: 'TEST_PROVIDER',
    provider: 'fictional',
    operation: 'dispatch',
    timeoutMs: 100,
    maxRetries: 1,
    retryDelay: async () => {},
    invoke: async () => {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 429 };
      return { ok: true, status: 202, receiptId: 'receipt-1' };
    },
    validateResult: (value) => value?.ok === true && value?.status === 202
  });

  assert.equal(attempts, 2);
  assert.deepEqual(result, {
    ok: true,
    provider: 'fictional',
    operation: 'dispatch',
    attemptCount: 2,
    result: { ok: true, status: 202, receiptId: 'receipt-1' }
  });
});

test('external provider runtime bounds unavailable retries', async () => {
  let attempts = 0;
  const result = await executeProviderOperation({
    errorNamespace: 'TEST_PROVIDER',
    provider: 'fictional',
    operation: 'put',
    timeoutMs: 100,
    maxRetries: 1,
    retryDelay: async () => {},
    invoke: async () => {
      attempts += 1;
      const error = new Error('provider unavailable');
      error.status = 503;
      throw error;
    },
    validateResult: () => true
  });

  assert.equal(attempts, 2);
  assert.equal(result.errorCode, 'TEST_PROVIDER_UNAVAILABLE');
  assert.equal(result.attemptCount, 2);
});

test('external provider runtime rejects an invalid response without retrying', async () => {
  let attempts = 0;
  const result = await executeProviderOperation({
    errorNamespace: 'TEST_PROVIDER',
    provider: 'fictional',
    operation: 'recognize',
    timeoutMs: 100,
    maxRetries: 2,
    retryDelay: async () => {},
    invoke: async () => {
      attempts += 1;
      return { unexpected: true };
    },
    validateResult: (value) => value?.status === 'succeeded'
  });

  assert.equal(attempts, 1);
  assert.equal(result.errorCode, 'TEST_PROVIDER_RESPONSE_INVALID');
  assert.equal(result.attemptCount, 1);
});

test('external provider runtime never returns raw provider error text', async () => {
  const secret = 'fictional-provider-secret-token-1234567890';
  const result = await executeProviderOperation({
    errorNamespace: 'TEST_PROVIDER',
    provider: 'fictional',
    operation: 'dispatch',
    timeoutMs: 100,
    invoke: async () => {
      throw new Error(`Bearer ${secret}`);
    },
    validateResult: () => true
  });

  assert.equal(result.errorCode, 'TEST_PROVIDER_REQUEST_FAILED');
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.deepEqual(Object.keys(result).sort(), [
    'attemptCount',
    'errorCode',
    'ok',
    'operation',
    'provider'
  ]);
});
