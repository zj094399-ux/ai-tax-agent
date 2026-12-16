import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import {
  createExecutionAttempt,
  reconcileExecution,
  requireManualReconciliation,
  transitionExecution
} from './executions/state-machine.js';
import { processInvoiceSandboxCallback } from './providers/callbacks.js';
import { normalizeProviderSettings, resolveProviderConfig } from './providers/config.js';
import { InvoiceProviderAdapter } from './providers/adapters.js';
import {
  ApprovedInvoiceSandboxAdapter,
  LocalMockProviderAdapter
} from '../tests/helpers/provider-test-adapters.js';
import { createStoreStorage } from './storage.js';

test('P4 vendor gate defaults closed and requires deployment and admission evidence', () => {
  const settings = providerSettings({
    mode: 'vendor_sandbox',
    enabled: true,
    killSwitchActive: true,
    approvedHostnames: ['sandbox.vendor.example'],
    credentialRef: 'file:invoice-token'
  });
  assert.equal(resolveProviderConfig('invoice', settings, env()).errorCode,
    'VENDOR_KILL_SWITCH_ACTIVE');
  settings.invoice.killSwitchActive = false;
  assert.equal(resolveProviderConfig('invoice', settings, env()).errorCode,
    'VENDOR_ADMISSION_NOT_APPROVED');
  settings.invoice.admissionApproved = true;
  assert.equal(resolveProviderConfig('invoice', settings, env()).errorCode,
    'DEPLOYMENT_GATE_NOT_VERIFIED');
  assert.equal(resolveProviderConfig('invoice', settings, {
    ...env(),
    P4_GATE_A_VERIFIED: 'true',
    P4_VENDOR_ADMISSION_APPROVAL_ID: 'fictional-approval',
    P4_APPROVED_VENDOR_NAME: 'fictional-vendor'
  }).errorCode, 'VENDOR_SANDBOX_EFFECT_NOT_CONFIRMED');
  settings.invoice.sandboxNoLegalEffectConfirmed = true;
  assert.equal(resolveProviderConfig('invoice', settings, {
    ...env(),
    P4_GATE_A_VERIFIED: 'true',
    P4_VENDOR_ADMISSION_APPROVAL_ID: 'fictional-approval',
    P4_APPROVED_VENDOR_NAME: 'fictional-vendor'
  }).errorCode, 'VENDOR_CREDENTIAL_EXPIRY_MISSING');
  settings.invoice.credentialExpiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  assert.equal(resolveProviderConfig('invoice', settings, {
    ...approvedEnv()
  }).errorCode, 'VENDOR_CREDENTIAL_EXPIRED_OR_EXPIRING');
  settings.invoice.enabled = false;
  assert.equal(resolveProviderConfig('invoice', settings, approvedEnv()).errorCode,
    'VENDOR_SANDBOX_DISABLED');
  settings.invoice.enabled = true;
  settings.invoice.credentialExpiresAt = '2099-12-31T00:00:00.000Z';
  assert.equal(resolveProviderConfig('invoice', settings, {
    ...env(),
    P4_GATE_A_VERIFIED: 'true'
  }).errorCode, 'VENDOR_APPROVAL_RECORD_MISSING');
  assert.equal(resolveProviderConfig('invoice', settings, {
    ...env(),
    P4_GATE_A_VERIFIED: 'true',
    P4_VENDOR_ADMISSION_APPROVAL_ID: 'fictional-approval'
  }).errorCode, 'APPROVED_VENDOR_NAME_MISSING');
});

test('approved sandbox adapter signs requests and caps 429 retries', async () => {
  let calls = 0;
  let signature = '';
  const adapter = new InvoiceProviderAdapter({
    settings: providerSettings({
      ...approvedConfig(),
      maxRetries: 2
    }),
    env: approvedEnv(),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    credentialResolver: async () => 'fictional-test-secret',
    fetchImpl: async (_url, options) => {
      calls += 1;
      signature = options.headers['x-sandbox-signature'];
      return calls < 3
        ? response(429, { code: 'RATE_LIMIT' })
        : response(200, { status: 'accepted', requestId: 'fictional-request-1' });
    }
  });
  const result = await execute(adapter);
  assert.equal(result.ok, true);
  assert.equal(calls, 3);
  assert.match(signature, /^[a-f0-9]{64}$/);
});

test('P4 adapter variants expose local and approved invoice sandbox status', async () => {
  const local = new LocalMockProviderAdapter({ domain: 'invoice' });
  assert.equal(local.status().mode, 'local_mock');
  assert.equal((await execute(local)).externalApiCalled, false);
  const approved = new ApprovedInvoiceSandboxAdapter({
    settings: providerSettings(approvedConfig()),
    env: approvedEnv(),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    credentialResolver: async () => 'fictional-test-secret',
    fetchImpl: async () => response(200, { requestId: 'approved-request' })
  });
  assert.deepEqual(approved.status(), {
    domain: 'invoice',
    mode: 'vendor_sandbox',
    provider: 'fictional-invoice-vendor',
    environment: 'sandbox',
    ready: true,
    errorCode: null,
    circuitOpen: false,
    scope: 'invoice_minimum_closed_loop',
    legalEffect: false
  });
});

test('adapter rejects missing idempotency and opens circuit after bounded failures', async () => {
  const adapter = new InvoiceProviderAdapter({
    settings: providerSettings(approvedConfig()),
    env: approvedEnv(),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    credentialResolver: async () => 'fictional-test-secret',
    fetchImpl: async () => response(503, {})
  });
  const missing = await adapter.execute({
    operation: 'invoice.query',
    payload: {},
    requestId: 'missing-idempotency'
  });
  assert.equal(missing.errorCode, 'IDEMPOTENCY_KEY_REQUIRED');
  for (let index = 0; index < 3; index += 1) await execute(adapter);
  assert.equal(adapter.status().circuitOpen, true);
  assert.equal((await execute(adapter)).errorCode, 'PROVIDER_CIRCUIT_OPEN');
});

test('signed callback is scoped, replay protected and cannot mark execution successful', async () => {
  const fixture = executionFixture();
  const attempt = createCallingAttempt(fixture, 'callback-idem');
  attempt.providerRequestId = 'provider-request-1';
  const payload = JSON.stringify({
    eventId: 'event-1',
    providerRequestId: 'provider-request-1',
    organizationId: fixture.context.organizationId,
    status: 'succeeded'
  });
  const first = await callback(fixture.store, payload, 'nonce-00000001', fixture.context.organizationId);
  assert.equal(first.duplicate, false);
  assert.equal(attempt.status, 'unknown');
  assert.equal(attempt.externalApiCalled, true);
  assert.equal(fixture.store.vendorCallbacks[0].status, 'accepted_pending_validation');

  await assert.rejects(
    callback(fixture.store, payload, 'nonce-00000001', fixture.context.organizationId),
    /CALLBACK_REPLAY_DETECTED/
  );
  const duplicate = await callback(
    fixture.store,
    payload,
    'nonce-00000002',
    fixture.context.organizationId
  );
  assert.equal(duplicate.duplicate, true);
});

test('callback rejects bad signature, stale timestamp, unknown business and cross-tenant scope', async () => {
  const fixture = executionFixture();
  const attempt = createCallingAttempt(fixture, 'callback-negative');
  attempt.providerRequestId = 'provider-negative';
  const base = {
    eventId: 'event-negative',
    providerRequestId: 'provider-negative',
    organizationId: fixture.context.organizationId,
    status: 'accepted'
  };
  await assert.rejects(processInvoiceSandboxCallback(fixture.store, {
    rawBody: JSON.stringify(base),
    headers: callbackHeaders(JSON.stringify(base), 'nonce-negative1', Date.now(), 'wrong'),
    organizationId: fixture.context.organizationId,
    secretReference: 'file:test',
    secretResolver: async () => 'fictional-callback-secret'
  }), /CALLBACK_SIGNATURE_INVALID/);
  await assert.rejects(callback(
    fixture.store,
    JSON.stringify(base),
    'nonce-negative2',
    fixture.context.organizationId,
    Date.now() - 10 * 60 * 1000
  ), /CALLBACK_TIMESTAMP_INVALID/);
  await assert.rejects(callback(
    fixture.store,
    JSON.stringify({ ...base, eventId: 'event-unknown', providerRequestId: 'missing' }),
    'nonce-negative3',
    fixture.context.organizationId
  ), /CALLBACK_BUSINESS_NOT_FOUND/);
  await assert.rejects(callback(
    fixture.store,
    JSON.stringify({ ...base, eventId: 'event-scope', organizationId: 'organization_foreign' }),
    'nonce-negative4',
    fixture.context.organizationId
  ), /CALLBACK_SCOPE_MISMATCH/);
});

test('callback rejects malformed transport, nonce, body, secret and JSON before business handling', async () => {
  const fixture = executionFixture();
  await assert.rejects(processInvoiceSandboxCallback(fixture.store, {
    rawBody: '{}',
    headers: { 'content-type': 'text/plain' },
    organizationId: fixture.context.organizationId
  }), /CALLBACK_CONTENT_TYPE_INVALID/);
  await assert.rejects(processInvoiceSandboxCallback(fixture.store, {
    rawBody: 'x'.repeat(70 * 1024),
    headers: { 'content-type': 'application/json' },
    organizationId: fixture.context.organizationId
  }), /CALLBACK_BODY_TOO_LARGE/);
  const timestamp = Date.now();
  await assert.rejects(processInvoiceSandboxCallback(fixture.store, {
    rawBody: '{}',
    headers: callbackHeaders('{}', 'short', timestamp),
    organizationId: fixture.context.organizationId,
    secretResolver: async () => 'fictional-callback-secret',
    nowMs: timestamp
  }), /CALLBACK_NONCE_INVALID/);
  await assert.rejects(processInvoiceSandboxCallback(fixture.store, {
    rawBody: '{}',
    headers: callbackHeaders('{}', 'nonce-no-secret', timestamp),
    organizationId: fixture.context.organizationId,
    secretResolver: async () => '',
    nowMs: timestamp
  }), /CALLBACK_SECRET_UNAVAILABLE/);
  const invalidJson = '{';
  await assert.rejects(processInvoiceSandboxCallback(fixture.store, {
    rawBody: invalidJson,
    headers: callbackHeaders(invalidJson, 'nonce-invalid-json', timestamp),
    organizationId: fixture.context.organizationId,
    secretResolver: async () => 'fictional-callback-secret',
    nowMs: timestamp
  }), /CALLBACK_JSON_INVALID/);
});

test('unknown execution requires append-only manual reconciliation before final outcome', () => {
  const fixture = executionFixture();
  const attempt = createCallingAttempt(fixture, 'reconcile-idem');
  transitionExecution(fixture.store, fixture.context, attempt, 'unknown', {
    externalApiCalled: true
  });
  requireManualReconciliation(fixture.store, fixture.context, attempt.id, '核对虚构回执');
  const result = reconcileExecution(fixture.store, fixture.context, attempt.id, 'succeeded', {
    providerEvidenceReference: 'fictional-evidence-001',
    comment: '仅测试证据'
  });
  assert.equal(result.attempt.status, 'succeeded');
  assert.equal(result.attempt.reconciliationRequired, false);
  assert.equal(fixture.store.reconciliationRecords.length, 1);
  assert.ok(fixture.store.executionAttemptEvents.length >= 6);
  assert.throws(() => reconcileExecution(
    fixture.store,
    fixture.context,
    attempt.id,
    'failed'
  ), /RECONCILIATION_STATE_INVALID/);
});

test('P4 state chain and reconciliation reject invalid and out-of-scope decisions', () => {
  const fixture = executionFixture();
  const attempt = createExecutionAttempt(fixture.store, fixture.context, {
    enterpriseId: 'enterprise_demo',
    businessType: 'invoice',
    businessId: 'p4-state-chain',
    operation: 'invoice.query',
    idempotencyKey: 'p4-state-chain'
  });
  transitionExecution(fixture.store, fixture.context, attempt, 'pending_customer_confirmation');
  transitionExecution(fixture.store, fixture.context, attempt, 'submitted');
  transitionExecution(fixture.store, fixture.context, attempt, 'pending_review');
  transitionExecution(fixture.store, fixture.context, attempt, 'approved');
  transitionExecution(fixture.store, fixture.context, attempt, 'calling');
  transitionExecution(fixture.store, fixture.context, attempt, 'timed_out', {
    externalApiCalled: true
  });
  transitionExecution(fixture.store, fixture.context, attempt, 'unknown');
  requireManualReconciliation(fixture.store, fixture.context, attempt.id);
  assert.throws(() => reconcileExecution(
    fixture.store,
    fixture.context,
    attempt.id,
    'unknown'
  ), /RECONCILIATION_OUTCOME_INVALID/);
  const foreign = {
    ...fixture.context,
    organizationId: 'organization_foreign',
    allowedEnterpriseIds: []
  };
  assert.throws(() => reconcileExecution(
    fixture.store,
    foreign,
    attempt.id,
    'failed'
  ), /EXECUTION_NOT_FOUND/);
  const resolved = reconcileExecution(
    fixture.store,
    fixture.context,
    attempt.id,
    'failed'
  );
  assert.equal(resolved.attempt.status, 'failed');
});

test('callback nonce and reconciliation evidence persist across restart', async () => {
  const fixture = executionFixture();
  const attempt = createCallingAttempt(fixture, 'persist-callback');
  attempt.providerRequestId = 'provider-persist';
  const payload = JSON.stringify({
    eventId: 'event-persist',
    providerRequestId: 'provider-persist',
    organizationId: fixture.context.organizationId,
    status: 'accepted'
  });
  await callback(fixture.store, payload, 'nonce-persist01', fixture.context.organizationId);
  requireManualReconciliation(fixture.store, fixture.context, attempt.id, '等待人工核对');
  reconcileExecution(fixture.store, fixture.context, attempt.id, 'failed', {
    providerEvidenceReference: 'fictional-evidence-persist',
    comment: '离线测试'
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p4-persist-'));
  try {
    const storage = createStoreStorage({ dataDir: directory });
    await storage.write(fixture.store);
    const loaded = await storage.read();
    assert.equal(loaded.vendorCallbacks[0].providerEventId, 'event-persist');
    assert.equal(loaded.vendorCallbackNonces[0].nonce, 'nonce-persist01');
    assert.equal(loaded.reconciliationRecords[0].outcome, 'failed');
    storage.close();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function providerSettings(config) {
  return normalizeProviderSettings({ invoice: config });
}

function approvedConfig() {
  return {
    mode: 'vendor_sandbox',
    enabled: true,
    admissionApproved: true,
    sandboxNoLegalEffectConfirmed: true,
    killSwitchActive: false,
    credentialExpiresAt: '2099-12-31T00:00:00.000Z',
    approvedHostnames: ['sandbox.vendor.example'],
    credentialRef: 'file:invoice-token'
  };
}

function env() {
  return { INVOICE_SANDBOX_API_URL: 'https://sandbox.vendor.example/invoice' };
}

function approvedEnv() {
  return {
    ...env(),
    P4_GATE_A_VERIFIED: 'true',
    P4_VENDOR_ADMISSION_APPROVAL_ID: 'fictional-approval-record',
    P4_APPROVED_VENDOR_NAME: 'fictional-invoice-vendor'
  };
}

function execute(adapter) {
  return adapter.execute({
    operation: 'invoice.query',
    payload: { fictionalInvoiceReference: 'FICTIONAL-001' },
    idempotencyKey: 'p4-test-idempotency',
    requestId: 'p4-request',
    traceId: 'p4-trace'
  });
}

function response(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function executionFixture() {
  const store = createInitialStore();
  const service = store.users.find((user) => user.role === 'service');
  delete service.permissions;
  return { store, context: buildTrustedAccessContext(store, service) };
}

function createCallingAttempt(fixture, idempotencyKey) {
  const attempt = createExecutionAttempt(fixture.store, fixture.context, {
    enterpriseId: 'enterprise_demo',
    businessType: 'invoice',
    businessId: `business-${idempotencyKey}`,
    operation: 'invoice.query',
    idempotencyKey
  });
  transitionExecution(fixture.store, fixture.context, attempt, 'approved');
  transitionExecution(fixture.store, fixture.context, attempt, 'calling', {
    externalApiCalled: true,
    provider: 'fictional-invoice-vendor',
    mode: 'vendor_sandbox'
  });
  return attempt;
}

function callback(store, rawBody, nonce, organizationId, timestamp = Date.now()) {
  return processInvoiceSandboxCallback(store, {
    rawBody,
    headers: callbackHeaders(rawBody, nonce, timestamp),
    organizationId,
    secretReference: 'file:test',
    secretResolver: async () => 'fictional-callback-secret',
    nowMs: Date.now()
  });
}

function callbackHeaders(rawBody, nonce, timestamp, signatureOverride = '') {
  const signature = signatureOverride || crypto.createHmac('sha256', 'fictional-callback-secret')
    .update(`${timestamp}.${nonce}.${rawBody}`)
    .digest('hex');
  return {
    'content-type': 'application/json',
    'x-callback-timestamp': String(timestamp),
    'x-callback-nonce': nonce,
    'x-callback-signature': signature
  };
}
