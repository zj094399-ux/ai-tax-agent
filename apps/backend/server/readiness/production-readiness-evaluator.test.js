import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateProductionReadiness } from './production-readiness-evaluator.js';

const checkedAt = '2026-07-16T02:00:00.000Z';

test('deferred optional capabilities are explicitly disabled without making core readiness fail', () => {
  const report = evaluateProductionReadiness({
    env: deferredEnvironment(),
    storageHealth: healthyPostgres(),
    startupCheck: { ok: true, issues: [] },
    capabilityStatuses: deferredCapabilities(),
    now: () => checkedAt
  });

  assert.equal(report.ok, true);
  assert.equal(report.status, 'ready');
  assert.equal(report.checks.postgres_storage, 'available');
  assert.equal(report.checks.database_migrations, 'available');
  assert.equal(report.checks.configuration, 'available');
  assert.equal(report.checks.model, 'disabled');
  assert.equal(report.checks.ocr, 'disabled');
  assert.equal(report.checks.object_storage, 'disabled');
  assert.equal(report.summary.degraded, 0);
  assert.equal(report.summary.unavailable, 0);
  assert.equal('score' in report.summary, false);
});

test('an activated but unvalidated provider is degraded and blocks readiness', () => {
  const capabilities = deferredCapabilities().map((item) => item.capability === 'model'
    ? {
        ...item,
        provider: 'deepseek',
        configured: true,
        providerConfigured: true,
        state: 'degraded',
        reason: 'PROVIDER_VALIDATION_PENDING'
      }
    : item);
  const report = evaluateProductionReadiness({
    env: {
      ...deferredEnvironment(),
      MODEL_PROVIDER: 'deepseek',
      MODEL_GATEWAY_ENABLED: 'true',
      DEEPSEEK_API_KEY: 'fictional-test-key'
    },
    storageHealth: healthyPostgres(),
    startupCheck: { ok: true, issues: [] },
    capabilityStatuses: capabilities,
    modelProbe: null,
    now: () => checkedAt
  });

  assert.equal(report.ok, false);
  assert.equal(report.status, 'not_ready');
  assert.equal(report.checks.model, 'degraded');
  assert.equal(report.summary.degraded, 1);
  assert.equal(report.dependencies.optional.find((item) => item.id === 'model')?.reason, 'MODEL_PROBE_REQUIRED');
});

test('an unavailable critical dependency fails closed without fixed success fields', () => {
  const report = evaluateProductionReadiness({
    env: deferredEnvironment(),
    storageHealth: {
      ok: false,
      driver: 'postgres',
      error: 'ECONNREFUSED secret-hostname-must-not-leak'
    },
    startupCheck: { ok: true, issues: [] },
    capabilityStatuses: deferredCapabilities(),
    now: () => checkedAt
  });

  assert.equal(report.ok, false);
  assert.equal(report.status, 'not_ready');
  assert.equal(report.checks.postgres_storage, 'unavailable');
  assert.equal(report.checks.database_migrations, 'unavailable');
  assert.equal(report.summary.unavailable, 2);
  assert.equal(JSON.stringify(report).includes('secret-hostname'), false);
  assert.equal('score' in report.summary, false);
});

test('a configured model becomes available only after a fresh successful probe', () => {
  const capabilities = deferredCapabilities().map((item) => item.capability === 'model'
    ? {
        ...item,
        provider: 'deepseek',
        configured: true,
        providerConfigured: true,
        state: 'degraded',
        reason: 'PROVIDER_VALIDATION_PENDING'
      }
    : item);
  const report = evaluateProductionReadiness({
    env: {
      ...deferredEnvironment(),
      MODEL_PROVIDER: 'deepseek',
      MODEL_GATEWAY_ENABLED: 'true',
      DEEPSEEK_API_KEY: 'fictional-test-key'
    },
    storageHealth: healthyPostgres(),
    startupCheck: { ok: true, issues: [] },
    capabilityStatuses: capabilities,
    modelProbe: { ok: true, checkedAt: '2026-07-16T01:55:00.000Z' },
    now: () => checkedAt
  });

  assert.equal(report.ok, true);
  assert.equal(report.checks.model, 'available');
  assert.equal(report.dependencies.optional.find((item) => item.id === 'model')?.reason, 'MODEL_PROBE_PASSED');
});

test('invalid core configuration blocks readiness without exposing issue details', () => {
  const report = evaluateProductionReadiness({
    env: deferredEnvironment(),
    storageHealth: healthyPostgres(),
    startupCheck: { ok: false, issues: ['secret configuration value'] },
    capabilityStatuses: deferredCapabilities(),
    now: () => checkedAt
  });

  assert.equal(report.ok, false);
  assert.equal(report.checks.configuration, 'degraded');
  assert.equal(JSON.stringify(report).includes('secret configuration value'), false);
});

function deferredEnvironment() {
  return {
    NODE_ENV: 'production',
    PRODUCTION_READINESS_REQUIRED: 'true',
    EXTERNAL_CAPABILITY_POLICY: 'deferred',
    STORAGE_DRIVER: 'postgres',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
    OCR_PROVIDER: 'disabled',
    ATTACHMENT_STORAGE_PROVIDER: 'local_filesystem',
    REAL_ATTACHMENT_UPLOAD_ENABLED: 'false',
    ALERT_PROVIDER: 'disabled',
    CENTRAL_LOGGING_PROVIDER: 'disabled'
  };
}

function healthyPostgres() {
  return {
    ok: true,
    driver: 'postgres',
    pgvector: true,
    migrationsReady: true
  };
}

function deferredCapabilities() {
  return [
    capability('model'),
    capability('ocr'),
    capability('object_storage', { provider: 'local_filesystem' }),
    capability('alerting'),
    capability('central_logging'),
    capability('enterprise_messaging')
  ];
}

function capability(name, overrides = {}) {
  return {
    capability: name,
    provider: 'disabled',
    configured: false,
    providerConfigured: false,
    productionReady: false,
    productionValidated: false,
    activationAllowed: false,
    state: 'disabled',
    reason: `${name.toUpperCase()}_NOT_CONFIGURED`,
    ...overrides
  };
}
