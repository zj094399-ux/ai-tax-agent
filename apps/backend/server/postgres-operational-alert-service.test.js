import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresOperationalAlertService } from './alerts/postgres-service.js';

test('postgres operational alert list derives tenant and platform scope from the authenticated actor', async () => {
  const repository = {
    contexts: [],
    async loadListingStore(context) {
      this.contexts.push(context);
      return { alerts: [], alertEvents: [], users: [] };
    }
  };
  const actor = {
    id: 'platform_a',
    organizationId: 'platform_org',
    roles: ['system_admin'],
    permissions: []
  };
  const service = new PostgresOperationalAlertService(repository, auth(actor));

  const result = await service.list('token', { organizationId: 'forged_org' });

  assert.deepEqual(result, { ok: true, alerts: [], assignees: [] });
  assert.equal(repository.contexts[0].organizationId, 'platform_org');
  assert.equal(repository.contexts[0].platformScope, true);
});

test('postgres operational alert service rejects missing alert permission before repository access', async () => {
  const repository = {
    calls: 0,
    async loadListingStore() { this.calls += 1; }
  };
  const service = new PostgresOperationalAlertService(repository, auth({
    id: 'customer_a',
    organizationId: 'org_a',
    roles: ['enterprise_user'],
    permissions: []
  }));

  await assert.rejects(() => service.list('token'), (error) => {
    return error.code === 'PERMISSION_DENIED' && error.httpStatus === 403;
  });
  assert.equal(repository.calls, 0);
});

test('postgres operational alert evaluation and transition reuse workflow semantics and persist audit atomically', async () => {
  const actor = {
    id: 'admin_a',
    organizationId: 'org_a',
    roles: ['organization_admin'],
    permissions: ['alert.manage']
  };
  const evaluationStore = {
    businessExecutionAttempts: Array.from({ length: 3 }, (_, index) => ({
      id: `attempt_${index}`,
      organizationId: 'org_a',
      status: 'failed',
      externalApiCalled: true
    })),
    approvals: [],
    alerts: [],
    alertEvents: [],
    auditLogs: []
  };
  const repository = {
    async runEvaluation(_context, operation) {
      return operation(evaluationStore);
    },
    async runTransition(_context, alertId, operation) {
      assert.equal(alertId, evaluationStore.alerts[0].id);
      evaluationStore.users = [actor];
      evaluationStore.organizations = [{ id: 'org_a', status: 'active' }];
      return operation(evaluationStore);
    }
  };
  const service = new PostgresOperationalAlertService(repository, auth(actor));

  const evaluated = await service.evaluate('token');
  assert.equal(evaluated.alerts[0].ruleCode, 'EXTERNAL_CALL_FAILURE_BURST');

  const transitioned = await service.transition('token', {
    alertId: evaluated.alerts[0].id,
    action: 'closed',
    comment: '已完成人工核查并记录处置结论。',
    requestId: 'request_alert_1',
    traceId: 'trace_alert_1',
    ipAddress: '127.0.0.1',
    userAgent: 'synthetic-alert-test'
  });
  assert.equal(transitioned.alert.status, 'closed');
  assert.equal(evaluationStore.alertEvents[0].action, 'closed');
  assert.equal(evaluationStore.auditLogs[0].action, 'alert:closed');
  assert.equal(evaluationStore.auditLogs[0].result, 'success');
  assert.equal(evaluationStore.auditLogs[0].requestId, 'request_alert_1');
  assert.equal(evaluationStore.auditLogs[0].ipAddress, '127.0.0.1');
  assert.equal(evaluationStore.auditLogs[0].userAgent, 'synthetic-alert-test');
});

test('platform administrator can inspect but cannot transition a cross-organization alert', async () => {
  const actor = {
    id: 'platform_a',
    organizationId: 'platform_org',
    roles: ['system_admin'],
    permissions: []
  };
  const store = {
    users: [actor],
    alerts: [{
      id: 'alert_foreign',
      organizationId: 'tenant_org',
      enterpriseId: null,
      ruleCode: 'APPROVAL_BACKLOG',
      severity: 'warning',
      status: 'open',
      summary: '人工审批积压超过阈值',
      occurrenceCount: 1,
      firstSeenAt: '2026-07-29T00:00:00.000Z',
      lastSeenAt: '2026-07-29T00:00:00.000Z',
      acknowledgedBy: null,
      acknowledgedAt: null,
      closedBy: null,
      closedAt: null
    }],
    alertEvents: [],
    auditLogs: []
  };
  const repository = {
    async runTransition(context, _alertId, operation) {
      assert.equal(context.platformScope, true);
      return operation(store);
    }
  };
  const service = new PostgresOperationalAlertService(repository, auth(actor));

  await assert.rejects(() => service.transition('token', {
    alertId: 'alert_foreign',
    action: 'closed',
    comment: '平台值班人员尝试跨机构处置。'
  }), (error) => error.code === 'ALERT_ACTOR_SCOPE_DENIED');
  assert.equal(store.alerts[0].status, 'open');
  assert.deepEqual(store.alertEvents, []);
  assert.deepEqual(store.auditLogs, []);
});

test('postgres alert routes are handled before aggregate storage fallback', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const nativeAlerts = source.indexOf('await handlePostgresOperationalAlertApi(req, res, url, body)');
  const aggregateFallback = source.indexOf(
    'if (storage.driver === "postgres") {',
    source.indexOf('const body = await readBody(req)')
  );
  assert.notEqual(nativeAlerts, -1);
  assert.equal(nativeAlerts < aggregateFallback, true);
  assert.match(source, /if \(!httpStatus\) throw error;/);
  assert.match(source, /body\.requestId \|\| crypto\.randomUUID\(\)/);
});

function auth(actor) {
  return {
    async authenticate() {
      return {
        actor: { ...actor, mustChangePassword: false },
        session: { id: 'auth_a', authenticationLevel: 'full' }
      };
    }
  };
}
