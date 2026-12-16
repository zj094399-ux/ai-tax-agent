import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  containsCredentialLeak,
  dispatchRuntimeAlerts,
  getRuntimeMetrics,
  incrementMetric,
  normalizeCorrelationId,
  structuredLog
} from './observability/runtime.js';
import { sanitizeTelemetryText } from './observability/sanitization.js';
import { createAlertProvider } from './providers/alert-provider.js';

test('T77 correlation identifiers accept only bounded operational identifiers', () => {
  assert.equal(normalizeCorrelationId('req_20260729:abc-123'), 'req_20260729:abc-123');
  assert.equal(normalizeCorrelationId('  trace.valid-1  '), 'trace.valid-1');
  assert.equal(normalizeCorrelationId('../tenant/private'), '');
  assert.equal(normalizeCorrelationId('trace with spaces'), '');
  assert.equal(normalizeCorrelationId('trace\nforged-event'), '');
  assert.equal(normalizeCorrelationId(`req_${'a'.repeat(121)}`), '');
});

test('T77 structured logs expose one trusted correlation envelope and omit raw content fields', () => {
  let line = '';
  const payload = structuredLog('task_execution_failed', {
    requestId: 'req_t77_1',
    traceId: 'trace_t77_1',
    taskId: 'task_t77_1',
    auditId: 'audit_t77_1',
    organizationId: 'org_t77_1',
    enterpriseId: 'enterprise_t77_1',
    actorUserId: 'actor_t77_1',
    responsibleUserId: 'owner_t77_1',
    release: 'v2.0.25',
    environment: 'hongkong-gray',
    operation: 'task.execute',
    resultStatus: 'failed',
    requestBody: { taxpayerId: 'must-not-be-logged' },
    fileContent: 'must-not-be-logged',
    providerResponse: { raw: 'must-not-be-logged' }
  }, (value) => {
    line = value;
  });

  assert.equal(payload.requestId, 'req_t77_1');
  assert.equal(payload.traceId, 'trace_t77_1');
  assert.equal(payload.taskId, 'task_t77_1');
  assert.equal(payload.auditId, 'audit_t77_1');
  assert.equal(payload.organizationId, 'org_t77_1');
  assert.equal(payload.enterpriseId, 'enterprise_t77_1');
  assert.equal(payload.actorUserId, 'actor_t77_1');
  assert.equal(payload.responsibleUserId, 'owner_t77_1');
  assert.equal(payload.release, 'v2.0.25');
  assert.equal(payload.environment, 'hongkong-gray');
  assert.equal(payload.userId, 'actor_t77_1');
  assert.equal('requestBody' in payload, false);
  assert.equal('fileContent' in payload, false);
  assert.equal('providerResponse' in payload, false);
  assert.equal(line.includes('must-not-be-logged'), false);
});

test('T77 structured logs redact Chinese finance identifiers and credentials from diagnostics', () => {
  const phone = '13800138000';
  const email = 'accountant@example.invalid';
  const taxId = '91330100MA2B2C3D45';
  const bankAccount = '6222020202020202';
  const spacedBankAccount = '6222 0202 0202 0202';
  const hyphenatedBankAccount = '6222-0202-0202-0202';
  const identityCard = '110101199001011234';
  const credential = 'synthetic-secret-value';
  const quotedRawContent = 'quoted-provider-raw-must-not-leak';
  let line = '';

  structuredLog('request_failed', {
    requestId: 'req_t77_redaction',
    errorSummary: [
      `phone=${phone}`,
      `email=${email}`,
      `taxId=${taxId}`,
      `bankAccount=${bankAccount}`,
      `spacedBankAccount=${spacedBankAccount}`,
      `hyphenatedBankAccount=${hyphenatedBankAccount}`,
      `identityCard=${identityCard}`,
      `token=${credential}`
    ].join(' '),
    errorStack: `ProviderError: {"providerResponse":{"debug":"${quotedRawContent}","phone":"${phone}","token":"${credential}"}}`
  }, (value) => {
    line = value;
  });

  for (const sensitive of [
    phone,
    email,
    taxId,
    bankAccount,
    spacedBankAccount,
    hyphenatedBankAccount,
    identityCard,
    credential,
    quotedRawContent
  ]) {
    assert.equal(line.includes(sensitive), false, sensitive);
  }
  assert.match(line, /\[redacted-phone\]/);
  assert.match(line, /\[redacted-email\]/);
  assert.match(line, /\[redacted-tax-id\]/);
  assert.match(line, /\[redacted-bank-account\]/);
  assert.match(line, /\[redacted-id\]/);
  assert.match(line, /\[redacted-content\]/);
});

test('T77 diagnostics redact JSON credentials, snake-case aliases, legacy identifiers and raw payloads', () => {
  const sensitive = [
    'json-token-must-not-leak',
    'snake-secret-must-not-leak',
    'snake-api-key-must-not-leak',
    'credential-must-not-leak',
    'raw-payload-must-not-leak',
    '123456789012345',
    '010-12345678'
  ];
  let line = '';

  structuredLog('request_failed', {
    errorSummary: [
      `{"token":"${sensitive[0]}"}`,
      `client_secret=${sensitive[1]}`,
      `api_key=${sensitive[2]}`,
      `credential=${sensitive[3]}`,
      `legacyTaxId=${sensitive[5]}`,
      `telephone=${sensitive[6]}`,
      `payload={"debug":"${sensitive[4]}"}`
    ].join(' ')
  }, (value) => {
    line = value;
  });

  for (const value of sensitive) assert.equal(line.includes(value), false, value);
  assert.equal(line.includes('123456789012345'), false);
  assert.equal(line.includes('010-12345678'), false);
  assert.match(line, /\[redacted-content\]/);
  assert.match(line, /\[redacted-tax-id\]/);
  assert.match(line, /\[redacted-phone\]/);
});

test('T77 credential leak detection recognizes common credential aliases', () => {
  for (const unsafe of [
    'password=plain-value',
    'secret=plain-value',
    'api_key=plain-value',
    'client_secret=plain-value',
    '{"token":"plain-value"}',
    'authorization=Bearer plain-value'
  ]) assert.equal(containsCredentialLeak(unsafe), true, unsafe);
  assert.equal(containsCredentialLeak('password=[redacted] token=[redacted]'), false);
});

test('T77 internal server failures create an immediate dispatchable runtime alert', async () => {
  incrementMetric('internal_error_total');
  const metrics = getRuntimeMetrics({});
  assert.ok(metrics.internalErrorTotal >= 1);
  assert.ok(metrics.activeAlerts.some((alert) => alert.code === 'INTERNAL_SERVER_ERROR'));

  const source = await fs.readFile(new URL('./index.js', import.meta.url), 'utf8');
  const statusDecision = source.indexOf('const statusCode =');
  const internalIncrement = source.indexOf('incrementMetric("internal_error_total")', statusDecision);
  const alertDispatch = source.indexOf('void dispatchAlertsSafely(getRuntimeMetrics({})', internalIncrement);
  assert.ok(statusDecision > -1);
  assert.ok(internalIncrement > statusDecision);
  assert.ok(alertDispatch > internalIncrement);
});

test('T77 key asynchronous failures create a dispatchable alert and use the safe reporter', async () => {
  incrementMetric('async_task_error_total');
  const metrics = getRuntimeMetrics({});
  assert.ok(metrics.asyncTaskErrorTotal >= 1);
  assert.ok(metrics.activeAlerts.some((alert) => alert.code === 'ASYNC_TASK_FAILED'));

  const source = await fs.readFile(new URL('./index.js', import.meta.url), 'utf8');
  assert.match(source, /reportAsyncFailure\(\s*"audit_persistence_failed"/);
  assert.match(source, /reportAsyncFailure\("policy_maintenance_failed"/);
  assert.match(source, /function reportAsyncFailure\(/);
  assert.match(source, /void dispatchAlertsSafely\(getRuntimeMetrics\(\{\}\), context\)/);
});

test('T77 alert payload includes correlation, ownership, SLA and runbook without raw payloads', async () => {
  let request = null;
  const provider = createAlertProvider({
    env: {
      NODE_ENV: 'production',
      ALERT_PROVIDER: 'https_webhook',
      ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
      ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example',
      ZHANGLING_DEPLOYMENT_TARGET: 'hongkong-gray',
      RELEASE_TAG: 'v2.0.25',
      ALERT_DEFAULT_OWNER: 'platform_operations',
      ALERT_ACK_SLA_MINUTES: '10',
      ALERT_RESOLUTION_SLA_MINUTES: '45',
      ALERT_DEFAULT_RUNBOOK: 'runtime-alerts/database'
    },
    requestImpl: async (url, options) => {
      request = { url: String(url), options };
      return {
        ok: true,
        status: 202,
        headers: new Headers({ 'x-request-id': 'receipt_t77_1' })
      };
    },
    credentialResolver: async (reference) => {
      assert.equal(reference, 'file:alert-webhook-url');
      return 'https://monitor.example/hooks/synthetic';
    },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    dispatchIdFactory: () => '658682e2-9528-4834-8855-3520e9bfa432'
  });

  const result = await provider.dispatch([{
    code: 'DATABASE_ERROR_RATE_HIGH',
    severity: 'critical',
    value: 2,
    threshold: 1,
    requestId: 'req_t77_alert',
    traceId: 'trace_t77_alert',
    taskId: 'task_t77_alert',
    auditId: 'audit_t77_alert',
    organizationId: 'org_t77_alert',
    enterpriseId: 'enterprise_t77_alert',
    actorUserId: 'actor_t77_alert',
    responsibleUserId: 'owner_t77_alert',
    sourceRequestId: 'req_t77_source',
    clientEventId: 'client_error_t77_event',
    errorFingerprint: 'fp_abcdef01-23456789-abcdef01-23456789',
    requestBody: { password: 'must-not-leave-server' },
    providerResponse: { raw: 'must-not-leave-server' }
  }]);

  const body = JSON.parse(request.options.body);
  assert.equal(result.sent, true);
  assert.equal(body.environment, 'hongkong-gray');
  assert.equal(body.release, 'v2.0.25');
  assert.equal(request.options.redirect, 'manual');
  assert.equal(body.dispatchId, request.options.headers['Idempotency-Key']);
  assert.match(body.dispatchId, /^alert_(?:[0-9a-f]{8}_){4}[0-9a-f]{8}$/);
  assert.equal(sanitizeTelemetryText(body.dispatchId), body.dispatchId);
  assert.equal(request.options.pinnedAddress, '93.184.216.34');
  assert.equal(request.options.pinnedFamily, 4);
  assert.equal(request.options.tlsServername, 'monitor.example');
  assert.deepEqual(body.alerts[0], {
    code: 'DATABASE_ERROR_RATE_HIGH',
    severity: 'critical',
    value: 2,
    threshold: 1,
    requestId: 'req_t77_alert',
    traceId: 'trace_t77_alert',
    taskId: 'task_t77_alert',
    auditId: 'audit_t77_alert',
    organizationId: 'org_t77_alert',
    enterpriseId: 'enterprise_t77_alert',
    actorUserId: 'actor_t77_alert',
    responsibleUserId: 'owner_t77_alert',
    sourceRequestId: 'req_t77_source',
    clientEventId: 'client_error_t77_event',
    errorFingerprint: 'fp_abcdef01-23456789-abcdef01-23456789',
    owner: 'platform_operations',
    sla: {
      acknowledgeWithinMinutes: 10,
      resolveWithinMinutes: 45
    },
    runbook: 'runtime-alerts/database'
  });
  assert.equal(request.options.body.includes('must-not-leave-server'), false);
});

test('T77 production alert provider requires a bounded credential reference and rejects plaintext URL', async () => {
  const plaintext = createAlertProvider({
    env: {
      NODE_ENV: 'production',
      ALERT_PROVIDER: 'https_webhook',
      ALERT_WEBHOOK_URL: 'https://monitor.example/hooks/plaintext'
    },
    fetchImpl: async () => {
      throw new Error('plaintext production URL must not be called');
    }
  });
  assert.equal(plaintext.status().configured, false);
  assert.equal(plaintext.status().reason, 'ALERT_WEBHOOK_REFERENCE_REQUIRED');
  assert.deepEqual(await plaintext.dispatch([{ code: 'DATABASE_ERROR_RATE_HIGH' }]), {
    sent: false,
    reason: 'ALERT_WEBHOOK_REFERENCE_REQUIRED',
    manualActionRequired: true
  });
  assert.equal(createAlertProvider({
    env: {
      APP_ENV: 'production',
      ALERT_PROVIDER: 'https_webhook',
      ALERT_WEBHOOK_URL: 'https://monitor.example/hooks/plaintext'
    }
  }).status().reason, 'ALERT_WEBHOOK_REFERENCE_REQUIRED');

  assert.equal(createAlertProvider({
    env: {
      NODE_ENV: 'production',
      ALERT_PROVIDER: 'https_webhook',
      ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url'
    }
  }).status().reason, 'ALERT_WEBHOOK_HOST_ALLOWLIST_REQUIRED');

  let called = false;
  const referenced = createAlertProvider({
    env: {
      NODE_ENV: 'production',
      ALERT_PROVIDER: 'https_webhook',
      ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
      ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example',
      P3_SECRET_ROOT: '/run/secrets'
    },
    credentialResolver: async (reference, options) => {
      assert.equal(reference, 'file:alert-webhook-url');
      assert.equal(options.secretRoot, '/run/secrets');
      return 'https://monitor.example/hooks/from-secret-file';
    },
    requestImpl: async (url) => {
      called = true;
      assert.equal(String(url), 'https://monitor.example/hooks/from-secret-file');
      return { ok: true, status: 202, headers: new Headers() };
    },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }]
  });
  assert.equal(referenced.status().configured, true);
  assert.equal((await referenced.dispatch([{ code: 'DATABASE_ERROR_RATE_HIGH' }])).sent, true);
  assert.equal(called, true);
});

test('T77 production alert provider resolves the deployed file reference through the default credential resolver', async (t) => {
  const secretRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-alert-secret-'));
  t.after(() => fs.rm(secretRoot, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(secretRoot, 'alert-webhook-url'),
    'https://monitor.example/hooks/from-mounted-secret\n',
    { mode: 0o600 }
  );

  let called = false;
  const provider = createAlertProvider({
    env: {
      NODE_ENV: 'production',
      ALERT_PROVIDER: 'https_webhook',
      ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
      ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example',
      P3_SECRET_ROOT: secretRoot
    },
    requestImpl: async (url) => {
      called = true;
      assert.equal(String(url), 'https://monitor.example/hooks/from-mounted-secret');
      return { ok: true, status: 202, headers: new Headers() };
    },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }]
  });

  assert.equal((await provider.dispatch([{ code: 'DATABASE_ERROR_RATE_HIGH' }])).sent, true);
  assert.equal(called, true);
});

test('T77 mounted alert credential reference refuses a symlink outside the secret root', async (t) => {
  const secretRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-alert-secret-root-'));
  const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-alert-secret-outside-'));
  t.after(() => Promise.all([
    fs.rm(secretRoot, { recursive: true, force: true }),
    fs.rm(outsideRoot, { recursive: true, force: true })
  ]));
  const outsideSecret = path.join(outsideRoot, 'external-alert-webhook-url');
  await fs.writeFile(outsideSecret, 'https://monitor.example/hooks/outside-secret\n', { mode: 0o600 });
  await fs.symlink(outsideSecret, path.join(secretRoot, 'alert-webhook-url'));

  let called = false;
  const provider = createAlertProvider({
    env: {
      NODE_ENV: 'production',
      ALERT_PROVIDER: 'https_webhook',
      ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
      ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example',
      P3_SECRET_ROOT: secretRoot
    },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    requestImpl: async () => {
      called = true;
      return { ok: true, status: 202, headers: new Headers() };
    }
  });

  assert.equal((await provider.dispatch([{ code: 'DATABASE_ERROR_RATE_HIGH' }])).reason,
    'ALERT_WEBHOOK_REFERENCE_UNRESOLVED');
  assert.equal(called, false);
});

test('T77 production alert provider rejects private DNS targets and blocks redirects', async () => {
  let privateFetchCalled = false;
  const privateTarget = createAlertProvider({
    env: {
      NODE_ENV: 'production',
      ALERT_PROVIDER: 'https_webhook',
      ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
      ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'internal.example'
    },
    credentialResolver: async () => 'https://internal.example/hooks/alert',
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    requestImpl: async () => {
      privateFetchCalled = true;
      return { ok: true, status: 202, headers: new Headers() };
    }
  });
  assert.deepEqual(await privateTarget.dispatch([{ code: 'DATABASE_ERROR_RATE_HIGH' }]), {
    sent: false,
    reason: 'ALERT_WEBHOOK_TARGET_ADDRESS_FORBIDDEN',
    manualActionRequired: true,
    errorCode: 'ALERT_WEBHOOK_TARGET_ADDRESS_FORBIDDEN',
    attemptCount: 0
  });
  assert.equal(privateFetchCalled, false);

  let redirectMode = '';
  const redirectingTarget = createAlertProvider({
    env: {
      NODE_ENV: 'production',
      ALERT_PROVIDER: 'https_webhook',
      ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
      ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example',
      ALERT_PROVIDER_MAX_RETRIES: '0'
    },
    credentialResolver: async () => 'https://monitor.example/hooks/alert',
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    requestImpl: async (_url, options) => {
      redirectMode = options.redirect;
      return { ok: false, status: 302, headers: new Headers({ location: 'https://127.0.0.1' }) };
    }
  });
  const redirectResult = await redirectingTarget.dispatch([{ code: 'DATABASE_ERROR_RATE_HIGH' }]);
  assert.equal(redirectMode, 'manual');
  assert.equal(redirectResult.sent, false);
  assert.equal(redirectResult.errorCode, 'ALERT_PROVIDER_RESPONSE_INVALID');
});

test('T77 production alert retries stay pinned and reuse one dispatch idempotency key', async () => {
  const attempts = [];
  const provider = createAlertProvider({
    env: {
      NODE_ENV: 'production',
      ALERT_PROVIDER: 'https_webhook',
      ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
      ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example',
      ALERT_PROVIDER_MAX_RETRIES: '1'
    },
    credentialResolver: async () => 'https://monitor.example/hooks/alert',
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    dispatchIdFactory: () => 'dispatch_t77_stable_1',
    requestImpl: async (url, options) => {
      attempts.push({
        url: String(url),
        pinnedAddress: options.pinnedAddress,
        servername: options.tlsServername,
        idempotencyKey: options.headers['Idempotency-Key'],
        bodyDispatchId: JSON.parse(options.body).dispatchId
      });
      return attempts.length === 1
        ? { ok: false, status: 429, headers: new Headers() }
        : { ok: true, status: 202, headers: new Headers() };
    }
  });

  assert.equal((await provider.dispatch([{ code: 'DATABASE_ERROR_RATE_HIGH' }])).sent, true);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts, [
    {
      url: 'https://monitor.example/hooks/alert',
      pinnedAddress: '93.184.216.34',
      servername: 'monitor.example',
      idempotencyKey: 'dispatch_t77_stable_1',
      bodyDispatchId: 'dispatch_t77_stable_1'
    },
    {
      url: 'https://monitor.example/hooks/alert',
      pinnedAddress: '93.184.216.34',
      servername: 'monitor.example',
      idempotencyKey: 'dispatch_t77_stable_1',
      bodyDispatchId: 'dispatch_t77_stable_1'
    }
  ]);
});

test('T77 failed alert delivery emits a stable observable failure without changing the public result', async () => {
  const logLines = [];
  const result = await dispatchRuntimeAlerts({
    activeAlerts: [{
      code: 'T77_DELIVERY_FAILURE',
      severity: 'critical',
      value: 1,
      threshold: 1,
      requestId: 'req_t77_failed_delivery',
      traceId: 'trace_t77_failed_delivery',
      organizationId: 'org_t77_failed_delivery',
      taskId: 'task_t77_failed_delivery',
      responsibleUserId: 'owner_t77_failed_delivery'
    }]
  }, {
    ALERT_PROVIDER: 'disabled',
    ZHANGLING_DEPLOYMENT_TARGET: 'hongkong-gray',
    RELEASE_TAG: 'v2.0.25'
  }, async () => {
    throw new Error('network must not be called');
  }, {
    logWriter: (line) => logLines.push(line)
  });

  assert.deepEqual(result, {
    sent: false,
    reason: 'ALERT_PROVIDER_NOT_CONFIGURED',
    manualActionRequired: true
  });
  assert.equal(logLines.length, 1);
  const failure = JSON.parse(logLines[0]);
  assert.equal(failure.event, 'runtime_alert_dispatch_failed');
  assert.equal(failure.errorCode, 'ALERT_PROVIDER_NOT_CONFIGURED');
  assert.equal(failure.requestId, 'req_t77_failed_delivery');
  assert.equal(failure.traceId, 'trace_t77_failed_delivery');
  assert.equal(failure.organizationId, 'org_t77_failed_delivery');
  assert.equal(failure.taskId, 'task_t77_failed_delivery');
  assert.equal(failure.responsibleUserId, 'owner_t77_failed_delivery');
  assert.ok(getRuntimeMetrics().alertDispatchFailureTotal >= 1);
});

test('T77 failed alert delivery enters cooldown instead of creating a retry and log storm', async () => {
  const logLines = [];
  const metrics = {
    activeAlerts: [{
      code: 'T77_COOLDOWN_FAILURE',
      severity: 'critical',
      value: 1,
      threshold: 1
    }]
  };
  const env = {
    ALERT_PROVIDER: 'disabled',
    ALERT_FAILURE_COOLDOWN_MS: '60000'
  };

  assert.equal((await dispatchRuntimeAlerts(metrics, env, fetch, {
    logWriter: (line) => logLines.push(line)
  })).reason, 'ALERT_PROVIDER_NOT_CONFIGURED');
  assert.deepEqual(await dispatchRuntimeAlerts(metrics, env, fetch, {
    logWriter: (line) => logLines.push(line)
  }), {
    sent: false,
    reason: 'ALERT_COOLDOWN'
  });
  assert.equal(logLines.length, 1);
});

test('T77 cumulative error counters alert only when a new occurrence is observed', async () => {
  let timestamp = 1_722_220_000_000;
  let calls = 0;
  const env = {
    NODE_ENV: 'development',
    ALERT_PROVIDER: 'https_webhook',
    ALERT_WEBHOOK_URL: 'https://monitor.example/hooks/synthetic',
    ALERT_DISPATCH_COOLDOWN_MS: '30000'
  };
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true, status: 202, headers: new Headers() };
  };
  const metrics = (value) => ({
    activeAlerts: [{
      code: 'FRONTEND_CLIENT_ERROR',
      severity: 'warning',
      value,
      threshold: 1
    }]
  });

  assert.equal((await dispatchRuntimeAlerts(metrics(1), env, fetchImpl, {
    now: () => timestamp
  })).sent, true);
  timestamp += 60_000;
  assert.deepEqual(await dispatchRuntimeAlerts(metrics(1), env, fetchImpl, {
    now: () => timestamp
  }), {
    sent: false,
    reason: 'NO_NEW_ALERT_OCCURRENCE'
  });
  assert.equal((await dispatchRuntimeAlerts(metrics(2), env, fetchImpl, {
    now: () => timestamp
  })).sent, true);
  assert.equal(calls, 2);
});

test('T77 alert dispatch falls back to the system clock when an injected clock is invalid', async () => {
  let calls = 0;
  const result = await dispatchRuntimeAlerts({
    activeAlerts: [{
      code: 'T77_INVALID_CLOCK',
      severity: 'warning',
      value: 1,
      threshold: 1
    }]
  }, {
    NODE_ENV: 'development',
    ALERT_PROVIDER: 'https_webhook',
    ALERT_WEBHOOK_URL: 'https://monitor.example/hooks/synthetic'
  }, async () => {
    calls += 1;
    return { ok: true, status: 202, headers: new Headers() };
  }, {
    now: () => Number.NaN
  });

  assert.equal(result.sent, true);
  assert.equal(calls, 1);
});
