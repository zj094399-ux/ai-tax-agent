import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import {
  InvoiceProviderAdapter,
  TaxProviderAdapter
} from './providers/adapters.js';
import {
  isForbiddenTargetAddress,
  normalizeProviderSettings,
  resolveProviderConfig,
  runStartupSecurityChecks
} from './providers/config.js';
import {
  cancelPendingExecution,
  createExecutionAttempt,
  recoverInterruptedExecutions,
  transitionExecution
} from './executions/state-machine.js';
import {
  evaluateOperationalAlerts,
  listAlertAssignees,
  listAlertEvents,
  listAlerts,
  transitionAlert
} from './alerts/workflow.js';
import {
  containsCredentialLeak,
  dispatchRuntimeAlerts,
  recordAdmissionCompletion,
  recordAdmissionRejection,
  updateAdmissionSnapshot,
  updateReadinessStatus,
  updateResourceSnapshot,
  structuredLog
} from './observability/runtime.js';
import { resolveCredentialReference } from './providers/credentials.js';
import { updateProviderSettings } from './providers/settings.js';
import { incrementMetric, getRuntimeMetrics } from './observability/runtime.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStoreStorage } from './storage.js';

test('provider configuration defaults to local mock and production is hard disabled', () => {
  const local = resolveProviderConfig('invoice', normalizeProviderSettings());
  assert.equal(local.ready, true);
  assert.equal(local.mode, 'local_mock');
  const production = resolveProviderConfig('invoice', providerSettings('invoice', {
    mode: 'production_disabled',
    enabled: true
  }));
  assert.equal(production.ready, false);
  assert.equal(production.errorCode, 'PRODUCTION_MODE_DISABLED');
  assert.equal(runStartupSecurityChecks({}, { PROVIDER_EXECUTION_ENV: 'production' }).ok, false);
  assert.equal(resolveProviderConfig('unsupported', {}).errorCode, 'UNSUPPORTED_PROVIDER_DOMAIN');
  const unsafe = runStartupSecurityChecks({}, {
    TOKEN_SECRET: 'change-me',
    LOG_LEVEL: 'trace'
  });
  assert.equal(unsafe.ok, false);
  assert.ok(unsafe.issues.some((item) => item.code === 'TRACE_LOGGING_FORBIDDEN'));
});

test('vendor configuration rejects missing, non-HTTPS and unapproved endpoints', () => {
  const settings = providerSettings('invoice', vendorConfig());
  assert.equal(resolveProviderConfig('invoice', settings, {}).errorCode, 'VENDOR_ENDPOINT_MISSING');
  assert.equal(resolveProviderConfig('invoice', settings, {
    INVOICE_SANDBOX_API_URL: 'http://sandbox.vendor.example/invoice'
  }).errorCode, 'VENDOR_HTTPS_REQUIRED');
  assert.equal(resolveProviderConfig('invoice', settings, {
    INVOICE_SANDBOX_API_URL: 'https://evil.example/invoice'
  }).errorCode, 'VENDOR_HOST_NOT_APPROVED');
  assert.equal(resolveProviderConfig('invoice', settings, {
    INVOICE_SANDBOX_API_URL: 'not-a-url'
  }).errorCode, 'VENDOR_ENDPOINT_INVALID');
  assert.equal(resolveProviderConfig('invoice', providerSettings('invoice', {
    ...vendorConfig(),
    credentialRef: ''
  }), {
    INVOICE_SANDBOX_API_URL: 'https://sandbox.vendor.example/invoice'
  }).errorCode, 'VENDOR_CREDENTIAL_REFERENCE_MISSING');
});

test('network target validation rejects loopback, private, metadata and DNS failures', async () => {
  for (const address of [
    '127.0.0.1',
    '10.0.0.1',
    '100.64.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:100.64.0.1',
    '::ffff:192.168.1.1',
    'fc00::1',
    'fe80::1',
    '2001:2::1',
    '2001:db8::1',
    '3fff::1'
  ]) {
    assert.equal(isForbiddenTargetAddress(address), true, address);
  }
  for (const address of ['8.8.8.8', '93.184.216.34', '2001:4860:4860::8888']) {
    assert.equal(isForbiddenTargetAddress(address), false, address);
  }
  const adapter = adapterFor({
    lookup: async () => [{ address: '169.254.169.254', family: 4 }]
  });
  assert.equal((await adapter.validateNetworkTarget(adapter.config.endpoint)).errorCode,
    'VENDOR_TARGET_ADDRESS_FORBIDDEN');
  const failedDns = adapterFor({ lookup: async () => { throw new Error('dns'); } });
  assert.equal((await failedDns.validateNetworkTarget(failedDns.config.endpoint)).errorCode,
    'VENDOR_DNS_LOOKUP_FAILED');
});

test('vendor adapter maps 401, 403, 429 and 5xx without leaking response bodies', async () => {
  for (const [status, code] of [[401, 'VENDOR_HTTP_401'], [403, 'VENDOR_HTTP_403'], [429, 'VENDOR_HTTP_429'], [503, 'VENDOR_HTTP_5XX']]) {
    const adapter = adapterFor({
      fetchImpl: async () => jsonResponse(status, { message: 'denied', token: 'should-not-persist' })
    });
    const result = await execute(adapter);
    assert.equal(result.errorCode, code);
    assert.equal(result.externalApiCalled, true);
    assert.equal(JSON.stringify(result).includes('should-not-persist'), false);
  }
});

test('vendor adapter handles timeout, illegal JSON, oversized response and redirect safely', async () => {
  const timeout = adapterFor({
    fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }),
    settings: providerSettings('invoice', {
      ...vendorConfig(),
      connectTimeoutMs: 100,
      readTimeoutMs: 100
    })
  });
  assert.equal((await execute(timeout)).errorCode, 'VENDOR_TIMEOUT_UNKNOWN');

  const invalid = adapterFor({
    fetchImpl: async () => new Response('{not-json', {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  });
  assert.equal((await execute(invalid)).errorCode, 'VENDOR_RESPONSE_INVALID_JSON');

  const oversized = adapterFor({
    settings: providerSettings('invoice', { ...vendorConfig(), maxResponseBytes: 1024 }),
    fetchImpl: async () => new Response(JSON.stringify({ result: 'x'.repeat(2048) }), { status: 200 })
  });
  assert.equal((await execute(oversized)).errorCode, 'VENDOR_RESPONSE_TOO_LARGE');

  const redirect = adapterFor({
    fetchImpl: async () => new Response('', {
      status: 302,
      headers: { location: 'https://evil.example/' }
    })
  });
  assert.equal((await execute(redirect)).errorCode, 'VENDOR_REDIRECT_BLOCKED');
});

test('successful vendor response is normalized and provider request id is retained', async () => {
  const adapter = new TaxProviderAdapter({
    domain: 'vat',
    settings: providerSettings('vat', vendorConfig()),
    env: {
      VAT_SANDBOX_API_URL: 'https://sandbox.vendor.example/vat',
      P4_GATE_A_VERIFIED: 'true',
      P4_VENDOR_ADMISSION_APPROVAL_ID: 'fictional-approval',
      P4_APPROVED_VENDOR_NAME: 'fictional-vendor'
    },
    lookup: publicLookup,
    credentialResolver: async () => 'test-only-secret',
    fetchImpl: async () => jsonResponse(200, {
      success: true,
      status: 'accepted',
      sandboxReference: 'vendor-request-001',
      unexpected: 'discarded'
    })
  });
  const result = await execute(adapter);
  assert.equal(result.ok, true);
  assert.equal(result.providerRequestId, 'vendor-request-001');
  assert.equal(result.responseSummary.unexpected, undefined);
});

test('credential references only resolve bounded files from the configured secret root', async () => {
  const secretRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'p3-secrets-'));
  const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'p3-outside-'));
  try {
    await fs.writeFile(path.join(secretRoot, 'invoice-token'), 'fictional-test-token\n', { mode: 0o600 });
    await fs.writeFile(path.join(outsideRoot, 'outside-token'), 'must-not-be-readable\n', { mode: 0o600 });
    await fs.symlink(path.join(outsideRoot, 'outside-token'), path.join(secretRoot, 'linked-token'));
    assert.equal(await resolveCredentialReference('file:invoice-token', { secretRoot }),
      'fictional-test-token');
    assert.equal(await resolveCredentialReference('file:linked-token', { secretRoot }), '');
    assert.equal(await resolveCredentialReference('vault:sandbox/invoice', { secretRoot }), '');
    assert.equal(await resolveCredentialReference('file:../outside', { secretRoot }), '');
    assert.equal(await resolveCredentialReference('file:missing', { secretRoot }), '');
  } finally {
    await fs.rm(secretRoot, { recursive: true, force: true });
    await fs.rm(outsideRoot, { recursive: true, force: true });
  }
});

test('execution state machine blocks illegal transitions, duplicates and cancellation after call', () => {
  const fixture = createFixture();
  const attempt = createExecutionAttempt(fixture.store, fixture.serviceContext, executionInput('idem-1'));
  assert.throws(() => createExecutionAttempt(
    fixture.store,
    fixture.serviceContext,
    executionInput('idem-1')
  ), /EXECUTION_IDEMPOTENCY_CONFLICT/);
  assert.throws(() => transitionExecution(
    fixture.store,
    fixture.serviceContext,
    attempt,
    'succeeded'
  ), /ILLEGAL_EXECUTION_TRANSITION/);
  transitionExecution(fixture.store, fixture.serviceContext, attempt, 'approved');
  transitionExecution(fixture.store, fixture.serviceContext, attempt, 'calling', {
    externalApiCalled: true
  });
  assert.throws(() => cancelPendingExecution(
    fixture.store,
    fixture.serviceContext,
    attempt.id
  ), /EXECUTION_CANCEL_AFTER_CALL_FORBIDDEN/);
  transitionExecution(fixture.store, fixture.serviceContext, attempt, 'unknown', {
    externalApiCalled: true
  });
  assert.equal(attempt.reconciliationRequired, true);
});

test('pending execution can be cancelled and restart recovery moves calling to unknown', () => {
  const fixture = createFixture();
  const cancellable = createExecutionAttempt(
    fixture.store,
    fixture.serviceContext,
    executionInput('idem-cancel')
  );
  assert.equal(cancelPendingExecution(
    fixture.store,
    fixture.serviceContext,
    cancellable.id
  ).status, 'cancelled');
  const interrupted = createExecutionAttempt(
    fixture.store,
    fixture.serviceContext,
    executionInput('idem-recover')
  );
  transitionExecution(fixture.store, fixture.serviceContext, interrupted, 'approved');
  transitionExecution(fixture.store, fixture.serviceContext, interrupted, 'calling', {
    externalApiCalled: true
  });
  assert.deepEqual(recoverInterruptedExecutions(fixture.store), [interrupted.id]);
  assert.equal(interrupted.status, 'unknown');
  assert.equal(interrupted.externalApiCalled, true);
  const queued = createExecutionAttempt(
    fixture.store,
    fixture.serviceContext,
    executionInput('idem-queued')
  );
  transitionExecution(fixture.store, fixture.serviceContext, queued, 'queued');
  transitionExecution(fixture.store, fixture.serviceContext, queued, 'approved');
  assert.equal(queued.status, 'approved');
  assert.deepEqual(recoverInterruptedExecutions(fixture.store, fixture.serviceContext), []);
  assert.throws(() => cancelPendingExecution(
    fixture.store,
    fixture.serviceContext,
    'missing-attempt'
  ), /EXECUTION_NOT_FOUND/);
});

test('execution state machine hides attempts across organizations and rejects unknown states', () => {
  const fixture = createFixture();
  const attempt = createExecutionAttempt(
    fixture.store,
    fixture.serviceContext,
    executionInput('idem-scope')
  );
  const foreignContext = {
    ...fixture.serviceContext,
    organizationId: 'organization_foreign',
    allowedEnterpriseIds: []
  };
  assert.throws(() => transitionExecution(
    fixture.store,
    foreignContext,
    attempt,
    'approved'
  ), /EXECUTION_NOT_FOUND/);
  assert.throws(() => transitionExecution(
    fixture.store,
    fixture.serviceContext,
    attempt,
    'not-a-state'
  ), /ILLEGAL_EXECUTION_TRANSITION/);
  const emptyStore = {};
  assert.throws(() => createExecutionAttempt(
    emptyStore,
    fixture.serviceContext,
    executionInput('idem-empty')
  ), /EXECUTION_NOT_FOUND/);
});

test('provider settings require administrator permission, audit change and redact references', () => {
  const fixture = createFixture();
  assert.throws(() => updateProviderSettings(fixture.store, fixture.serviceContext, {
    providers: providerSettings('invoice', vendorConfig())
  }), /PERMISSION_DENIED/);
  const result = updateProviderSettings(fixture.store, fixture.adminContext, {
    providers: providerSettings('invoice', {
      mode: 'local_mock',
      enabled: false,
      credentialRef: 'vault:sandbox/invoice'
    })
  });
  assert.equal(result.providers.invoice.credentialRef, '[configured-reference]');
  assert.equal(fixture.store.auditLogs[0].action, 'provider_config:updated');
  assert.throws(() => updateProviderSettings(fixture.store, fixture.adminContext, {
    providers: providerSettings('invoice', vendorConfig())
  }), /PROVIDER_CONFIGURATION_UNSAFE/);
});

test('alerts are created, queried, acknowledged and closed with immutable events', () => {
  const fixture = createFixture();
  for (let index = 0; index < 3; index += 1) {
    fixture.store.businessExecutionAttempts.push({
      ...executionInput(`failure-${index}`),
      id: `failure-${index}`,
      organizationId: fixture.serviceContext.organizationId,
      status: 'failed',
      externalApiCalled: true,
      startedAt: new Date().toISOString()
    });
  }
  const created = evaluateOperationalAlerts(fixture.store, fixture.adminContext);
  assert.ok(created.some((item) => item.ruleCode === 'EXTERNAL_CALL_FAILURE_BURST'));
  const alert = listAlerts(fixture.store, fixture.adminContext)[0];
  transitionAlert(fixture.store, fixture.adminContext, {
    alertId: alert.id,
    action: 'acknowledged'
  });
  transitionAlert(fixture.store, fixture.adminContext, {
    alertId: alert.id,
    action: 'closed',
    comment: '已确认外部调用处于沙箱环境，完成处置。'
  });
  assert.equal(alert.status, 'closed');
  assert.deepEqual(fixture.store.alertEvents.slice(0, 3).map((item) => item.action),
    ['closed', 'acknowledged', 'created']);
});

test('alert rules cover timeout, stale unknown, backlog, security signals and repeated alerts', () => {
  const fixture = createFixture();
  const stale = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  for (let index = 0; index < 3; index += 1) {
    fixture.store.businessExecutionAttempts.push({
      ...executionInput(`timeout-${index}`),
      id: `timeout-${index}`,
      organizationId: fixture.adminContext.organizationId,
      status: index === 0 ? 'unknown' : 'timed_out',
      externalApiCalled: true,
      startedAt: stale,
      finishedAt: stale
    });
  }
  for (let index = 0; index < 10; index += 1) {
    fixture.store.approvals.push({
      id: `approval-backlog-${index}`,
      organizationId: fixture.adminContext.organizationId,
      currentState: 'pending_review'
    });
  }
  fixture.store.runtimeSignals = {
    idempotencyConflicts: 3,
    tenantIsolationDenials: 3
  };
  const first = evaluateOperationalAlerts(fixture.store, fixture.adminContext, {
    recentLog: 'authorization=Bearer fictional-leak'
  });
  assert.deepEqual(new Set(first.map((item) => item.ruleCode)), new Set([
    'EXTERNAL_TIMEOUT_BURST',
    'UNKNOWN_EXECUTION_STALE',
    'APPROVAL_BACKLOG',
    'CREDENTIAL_LEAK_SUSPECTED',
    'IDEMPOTENCY_CONFLICT_BURST',
    'TENANT_ISOLATION_ANOMALY'
  ]));
  const second = evaluateOperationalAlerts(fixture.store, fixture.adminContext);
  assert.ok(second.every((item) => item.occurrenceCount === 2));
  assert.ok(fixture.store.alertEvents.some((item) => item.action === 'repeated'));
});

test('alert workflow supports claim, transfer, close and reopen with responsible ownership and immutable events', () => {
  const fixture = createFixture();
  evaluateOperationalAlerts(fixture.store, fixture.adminContext, {
    recentLog: 'authorization=Bearer fictional-leak'
  });
  const alert = listAlerts(fixture.store, fixture.adminContext)[0];

  transitionAlert(fixture.store, fixture.adminContext, {
    alertId: alert.id,
    action: 'claimed'
  });
  assert.equal(alert.status, 'acknowledged');
  assert.equal(alert.acknowledgedBy, fixture.adminContext.actorUserId);

  transitionAlert(fixture.store, fixture.adminContext, {
    alertId: alert.id,
    action: 'transferred',
    assigneeUserId: fixture.serviceContext.actorUserId,
    comment: '转交给当班财税人员核对运行记录。'
  });
  assert.equal(alert.acknowledgedBy, fixture.serviceContext.actorUserId);

  transitionAlert(fixture.store, fixture.serviceContext, {
    alertId: alert.id,
    action: 'closed',
    comment: '已完成核查，未发现真实凭据泄露。'
  });
  assert.equal(alert.status, 'closed');

  transitionAlert(fixture.store, fixture.adminContext, {
    alertId: alert.id,
    action: 'reopened',
    comment: '出现新的同类证据，需要重新核查。'
  });
  assert.equal(alert.status, 'open');
  assert.equal(alert.acknowledgedBy, null);
  assert.equal(alert.closedBy, null);
  assert.deepEqual(
    listAlertEvents(fixture.store, fixture.adminContext, alert.id)
      .slice(0, 5)
      .map((item) => item.action),
    ['reopened', 'closed', 'transferred', 'claimed', 'created']
  );
  assert.deepEqual(
    fixture.store.alertEvents.slice(0, 5).map((item) => item.action),
    ['acknowledged', 'closed', 'acknowledged', 'acknowledged', 'created']
  );
  assert.equal(
    fixture.store.auditLogs.some((item) => item.action === 'alert:transferred'),
    true
  );
});

test('alert workflow limits assignees and cross-organization visibility to platform administrators', () => {
  const fixture = createFixture();
  const platformAdmin = fixture.store.users.find((user) => user.roles?.includes('system_admin'));
  const platformContext = buildTrustedAccessContext(fixture.store, platformAdmin);
  const crossOrganizationPlatformContext = {
    ...platformContext,
    organizationId: 'platform_org'
  };
  evaluateOperationalAlerts(fixture.store, fixture.adminContext, {
    recentLog: 'authorization=Bearer fictional-leak'
  });

  assert.equal(listAlerts(fixture.store, platformContext).length, 1);
  assert.equal(listAlertAssignees(fixture.store, platformContext).every((item) => {
    return item.organizationId === platformContext.organizationId;
  }), true);
  const crossOrganizationAlert = listAlerts(fixture.store, crossOrganizationPlatformContext)[0];
  assert.throws(() => transitionAlert(fixture.store, crossOrganizationPlatformContext, {
    alertId: crossOrganizationAlert.id,
    action: 'closed',
    comment: '平台巡检不能代替机构处置告警。'
  }), /ALERT_ACTOR_SCOPE_DENIED/);

  fixture.store.users.push({
    id: 'foreign_operator',
    organizationId: 'organization_foreign',
    tenantId: 'organization_foreign',
    role: 'service',
    roles: ['finance_operator'],
    status: 'active',
    name: '外部机构人员'
  });
  const alert = listAlerts(fixture.store, fixture.adminContext)[0];
  assert.throws(() => transitionAlert(fixture.store, fixture.adminContext, {
    alertId: alert.id,
    action: 'transferred',
    assigneeUserId: 'foreign_operator',
    comment: '错误的跨机构转交。'
  }), /ALERT_ASSIGNEE_SCOPE_DENIED/);
});

test('alert workflow enforces permission, organization, action and state transitions', () => {
  const fixture = createFixture();
  const customer = fixture.store.users.find((user) => user.role === 'customer');
  delete customer.permissions;
  const customerContext = buildTrustedAccessContext(fixture.store, customer);
  assert.throws(() => listAlerts(fixture.store, customerContext), /PERMISSION_DENIED/);
  evaluateOperationalAlerts(fixture.store, fixture.adminContext, {
    recentLog: 'authorization=Bearer fictional-leak'
  });
  const alert = fixture.store.alerts[0];
  assert.throws(() => transitionAlert(fixture.store, fixture.adminContext, {
    alertId: 'missing',
    action: 'closed'
  }), /ALERT_NOT_FOUND/);
  assert.throws(() => transitionAlert(fixture.store, fixture.adminContext, {
    alertId: alert.id,
    action: 'invalid'
  }), /ALERT_ACTION_INVALID/);
  transitionAlert(fixture.store, fixture.adminContext, {
    alertId: alert.id,
    action: 'closed',
    comment: '已完成人工核查并记录处置结论。'
  });
  assert.throws(() => transitionAlert(fixture.store, fixture.adminContext, {
    alertId: alert.id,
    action: 'acknowledged'
  }), /ALERT_STATE_INVALID/);
  assert.throws(() => transitionAlert(fixture.store, fixture.adminContext, {
    alertId: alert.id,
    action: 'closed'
  }), /ALERT_STATE_INVALID/);
  const another = evaluateOperationalAlerts(fixture.store, fixture.adminContext, {
    recentLog: 'authorization=Bearer another-fictional-leak'
  })[0];
  assert.throws(() => transitionAlert(fixture.store, fixture.adminContext, {
    alertId: another.id,
    action: 'closed'
  }), /ALERT_COMMENT_REQUIRED/);
});

test('structured logs redact credentials and leak detector catches unsafe logs', () => {
  let line = '';
  structuredLog('test', {
    requestId: 'request-1',
    errorSummary: 'Bearer super-secret-value'
  }, (value) => { line = value; });
  assert.match(line, /Bearer \[redacted\]/);
  assert.equal(line.includes('super-secret-value'), false);
  assert.equal(containsCredentialLeak('authorization=Bearer raw-secret'), true);
  assert.equal(containsCredentialLeak('authorization="[redacted]"'), false);
  incrementMetric('request_total', 2);
  incrementMetric('database_error_total');
  const metrics = getRuntimeMetrics({ businessExecutionAttempts: [], approvals: [] });
  assert.ok(metrics.requestTotal >= 2);
  assert.ok(metrics.databaseErrorTotal >= 1);
});

test('internal failure logs retain trace diagnostics while redacting secrets', () => {
  let line = '';
  structuredLog('request_failed', {
    traceId: 'trace-failure-1',
    errorCode: 'DATABASE_QUERY_FAILED',
    errorSummary: 'query failed token=unsafe-secret',
    errorStack: 'Error: query failed\n    at repository.js:12:3'
  }, (value) => { line = value; });
  const payload = JSON.parse(line);
  assert.equal(payload.traceId, 'trace-failure-1');
  assert.equal(payload.errorCode, 'DATABASE_QUERY_FAILED');
  assert.match(payload.errorStack, /repository\.js:12:3/);
  assert.equal(line.includes('unsafe-secret'), false);
});

test('runtime metrics expose production alert signals', () => {
  for (const name of [
    'api_timeout_total',
    'database_pool_exhaustion_total',
    'database_error_total',
    'ai_error_total'
  ]) incrementMetric(name);
  const metrics = getRuntimeMetrics({
    businessExecutionAttempts: [],
    approvals: [{ currentState: 'pending_review' }],
    taskQueueJobs: [{ status: 'pending' }, { status: 'pending' }]
  });
  assert.ok(metrics.apiTimeoutTotal >= 1);
  assert.ok(metrics.databasePoolExhaustionTotal >= 1);
  assert.ok(metrics.databaseErrorTotal >= 1);
  assert.ok(metrics.aiErrorTotal >= 1);
  assert.equal(Number.isFinite(metrics.eventLoopDelay.p95Ms), true);
  assert.equal(Number.isFinite(metrics.eventLoopDelay.maxMs), true);
  assert.equal(metrics.queueBacklog, 3);
  assert.ok(Array.isArray(metrics.activeAlerts));
  assert.ok(metrics.activeAlerts.some((alert) => alert.code === 'DATABASE_ERROR_RATE_HIGH'));
  assert.equal(metrics.activeAlerts.some((alert) => alert.code === 'DISK_SPACE_LOW'), false);
});

test('runtime metrics expose bounded admission, resource and readiness signals', () => {
  const now = Date.now();
  updateAdmissionSnapshot({
    active: { total: 10, standard: 8, critical: 2 },
    queued: { total: 3, standard: 2, critical: 1 }
  });
  recordAdmissionCompletion({
    lane: 'standard', routeTemplate: '/api/bootstrap/*', waitMs: 10, durationMs: 100, now
  });
  recordAdmissionRejection({
    lane: 'standard', routeTemplate: '/api/bootstrap/*', reason: 'queue_full', waitMs: 20, now
  });
  recordAdmissionRejection({
    lane: 'critical', routeTemplate: '/api/metrics', reason: 'queue_timeout', waitMs: 30, now
  });
  updateResourceSnapshot({
    processCpuPercent: 24,
    hostCpuPercent: 80,
    rssBytes: 350 * 1024 * 1024,
    availableMemoryBytes: 512 * 1024 * 1024,
    diskAvailableBytes: 10 * 1024 * 1024 * 1024
  }, now);
  updateReadinessStatus('not_ready');

  const metrics = getRuntimeMetrics({ businessExecutionAttempts: [], approvals: [] });
  assert.deepEqual(metrics.admission.active, { total: 10, standard: 8, critical: 2 });
  assert.deepEqual(metrics.admission.queued, { total: 3, standard: 2, critical: 1 });
  assert.ok(metrics.admission.rejectionTotal >= 2);
  assert.ok(metrics.admission.criticalRejectionTotal >= 1);
  assert.equal(Number.isFinite(metrics.admission.waitP95Ms), true);
  assert.equal(Number.isFinite(metrics.admission.durationP95Ms), true);
  assert.equal(metrics.resources.availableMemoryBytes, 512 * 1024 * 1024);
  assert.equal(metrics.resources.diskAvailableBytes, 10 * 1024 * 1024 * 1024);
  assert.equal(metrics.readiness.status, 'not_ready');
  for (const code of [
    'STANDARD_ADMISSION_REJECTION_RATE_HIGH',
    'CRITICAL_ADMISSION_REJECTED',
    'HOST_MEMORY_LOW',
    'DISK_SPACE_LOW'
  ]) assert.ok(metrics.activeAlerts.some((alert) => alert.code === code), code);
});

test('runtime metrics alert only after host CPU stays above 90 percent for five minutes', () => {
  const now = Date.now();
  const highCpu = {
    processCpuPercent: 30,
    hostCpuPercent: 91,
    rssBytes: 300 * 1024 * 1024,
    availableMemoryBytes: 2 * 1024 * 1024 * 1024,
    diskAvailableBytes: 20 * 1024 * 1024 * 1024
  };
  updateResourceSnapshot(highCpu, now - (5 * 60 * 1000) - 1);
  updateResourceSnapshot(highCpu, now);
  const metrics = getRuntimeMetrics({ businessExecutionAttempts: [], approvals: [] });
  assert.ok(metrics.activeAlerts.some((alert) => alert.code === 'HOST_CPU_SUSTAINED_HIGH'));
});

test('capacity structured logs retain only low-cardinality admission fields', () => {
  let line = '';
  structuredLog('request_admission_rejected', {
    lane: 'critical',
    routeTemplate: '/api/metrics',
    reason: 'queue_timeout',
    waitMs: 25,
    query: 'customerId=secret-customer',
    body: { taxpayerId: 'secret-taxpayer' },
    cookie: 'secret-cookie',
    authorization: 'Bearer secret-token',
    organizationId: 'tenant-secret'
  }, (value) => { line = value; });
  const payload = JSON.parse(line);
  assert.equal(payload.lane, 'critical');
  assert.equal(payload.routeTemplate, '/api/metrics');
  assert.equal(payload.reason, 'queue_timeout');
  assert.equal(payload.waitMs, 25);
  assert.equal(line.includes('secret-customer'), false);
  assert.equal(line.includes('secret-taxpayer'), false);
  assert.equal(line.includes('secret-cookie'), false);
  assert.equal(line.includes('secret-token'), false);
  assert.equal(line.includes('tenant-secret'), false);
});

test('HTTP entry keeps health and Origin checks before admission without client priority input', async () => {
  const source = await fs.readFile(new URL('./index.js', import.meta.url), 'utf8');
  const live = source.indexOf('url.pathname === "/health/live"');
  const ready = source.indexOf('url.pathname === "/health/ready"');
  const csrf = source.indexOf('validateCookieMutationOrigin(req, process.env)', live);
  const admission = source.indexOf('await requestAdmission.run(', csrf);
  const apiDispatch = source.indexOf('await handleApi(req, res, url)', admission);
  const apiHandler = source.indexOf('async function handleApi(req, res, url)');
  const body = source.indexOf('const body = await readBody(req)', apiHandler);
  assert.ok(live > -1 && ready > live);
  assert.ok(csrf > ready);
  assert.ok(admission > csrf);
  assert.ok(apiDispatch > admission);
  assert.ok(body > apiHandler);
  assert.equal(/x-(?:priority|admission-lane)/i.test(source), false);
});

test('runtime alerts are sent as bounded credential-free webhook events', async () => {
  let request = null;
  const result = await dispatchRuntimeAlerts({
    activeAlerts: [{
      code: 'AI_ERROR_RATE_HIGH',
      severity: 'critical',
      value: 4,
      threshold: 3
    }]
  }, {
    ALERT_WEBHOOK_URL: 'https://monitor.example/hooks/private-routing-token',
    ZHANGLING_DEPLOYMENT_TARGET: 'test',
    ALERT_DISPATCH_COOLDOWN_MS: '30000'
  }, async (url, options) => {
    request = { url: String(url), options };
    return { ok: true, status: 202 };
  });
  assert.deepEqual(result, { sent: true, count: 1 });
  assert.equal(request.url, 'https://monitor.example/hooks/private-routing-token');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.body.includes('private-routing-token'), false);
  assert.deepEqual(JSON.parse(request.options.body).alerts, [{
    code: 'AI_ERROR_RATE_HIGH',
    severity: 'critical',
    value: 4,
    threshold: 3,
    requestId: '',
    traceId: '',
    taskId: '',
    auditId: '',
    organizationId: '',
    enterpriseId: '',
    actorUserId: '',
    responsibleUserId: '',
    owner: 'platform_operations',
    sla: {
      acknowledgeWithinMinutes: 15,
      resolveWithinMinutes: 60
    },
    runbook: 'runtime-alerts/ai_error_rate_high'
  }]);
});

test('P3 execution events and alerts persist and reload from structured storage', async () => {
  const fixture = createFixture();
  const attempt = createExecutionAttempt(
    fixture.store,
    fixture.serviceContext,
    executionInput('persist-p3')
  );
  transitionExecution(fixture.store, fixture.serviceContext, attempt, 'approved');
  evaluateOperationalAlerts(fixture.store, fixture.adminContext, {
    recentLog: 'authorization=Bearer unsafe-test-value'
  });
  const alert = listAlerts(fixture.store, fixture.adminContext)[0];
  transitionAlert(fixture.store, fixture.adminContext, {
    alertId: alert.id,
    action: 'claimed'
  });
  transitionAlert(fixture.store, fixture.adminContext, {
    alertId: alert.id,
    action: 'closed',
    comment: '完成隔离存储持久化验证。'
  });
  transitionAlert(fixture.store, fixture.adminContext, {
    alertId: alert.id,
    action: 'reopened',
    comment: '重新打开以验证事件持久化。'
  });
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'p3-storage-'));
  try {
    const storage = createStoreStorage({
      dataDir: tempDir,
      databaseFile: path.join(tempDir, 'p3.sqlite')
    });
    await storage.write(fixture.store);
    const loaded = await storage.read();
    assert.equal(loaded.executionAttemptEvents.length, 2);
    assert.equal(loaded.alerts[0].ruleCode, 'CREDENTIAL_LEAK_SUSPECTED');
    assert.equal(loaded.alertEvents[0].action, 'acknowledged');
    assert.equal(loaded.alertEvents[0].details.workflowAction, 'reopened');
    storage.close();
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

function adapterFor(overrides = {}) {
  return new InvoiceProviderAdapter({
    settings: overrides.settings || providerSettings('invoice', vendorConfig()),
    env: {
      INVOICE_SANDBOX_API_URL: 'https://sandbox.vendor.example/invoice',
      P4_GATE_A_VERIFIED: 'true',
      P4_VENDOR_ADMISSION_APPROVAL_ID: 'fictional-approval',
      P4_APPROVED_VENDOR_NAME: 'fictional-vendor'
    },
    lookup: overrides.lookup || publicLookup,
    credentialResolver: overrides.credentialResolver || (async () => 'test-only-secret'),
    fetchImpl: overrides.fetchImpl || (async () => jsonResponse(200, { success: true })),
    ...overrides
  });
}

function vendorConfig() {
  return {
    mode: 'vendor_sandbox',
    enabled: true,
    admissionApproved: true,
    sandboxNoLegalEffectConfirmed: true,
    killSwitchActive: false,
    credentialExpiresAt: '2099-12-31T00:00:00.000Z',
    approvedHostnames: ['sandbox.vendor.example'],
    credentialRef: 'vault:sandbox/invoice'
  };
}

function providerSettings(domain, config) {
  return normalizeProviderSettings({ [domain]: config });
}

function publicLookup() {
  return Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function execute(adapter) {
  return adapter.execute({
    operation: 'test',
    payload: { amountCents: 1000 },
    idempotencyKey: 'test-idempotency-key',
    requestId: 'request-1',
    traceId: 'trace-1'
  });
}

function createFixture() {
  const store = createInitialStore();
  const service = store.users.find((user) => user.role === 'service');
  const admin = store.users.find((user) => user.role === 'admin');
  delete service.permissions;
  delete admin.permissions;
  return {
    store,
    serviceContext: buildTrustedAccessContext(store, service),
    adminContext: buildTrustedAccessContext(store, admin)
  };
}

function executionInput(idempotencyKey) {
  return {
    enterpriseId: 'enterprise_demo',
    approvalId: null,
    businessType: 'declaration',
    businessId: `business-${idempotencyKey}`,
    attemptNumber: 1,
    operation: 'vat.submit',
    inputSummary: {},
    idempotencyKey
  };
}
