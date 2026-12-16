import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore } from '../../server/logic.js';
import { transitionBusinessCase } from '../../server/business-cases/service.js';
import { listAuditLogsForContext } from '../../server/audit/query.js';
import { buildTrustedAccessContext } from '../../server/security/access-context.js';

test('domain contract: business case state transitions append scoped audit records', () => {
  const store = createInitialStore();
  const context = adminContext(store);
  const businessCase = {
    id: 'case_audit_contract',
    organizationId: context.organizationId,
    enterpriseId: context.allowedEnterpriseIds[0],
    source: 'contract_test',
    businessType: 'invoice',
    status: 'customer_confirming',
    customerConfirmationStatus: 'pending',
    payload: {},
    createdAt: '2026-07-02T00:00:00.000Z',
    updatedAt: '2026-07-02T00:00:00.000Z'
  };
  store.businessCases.unshift(businessCase);
  store.businessCaseEvents = [];
  store.auditLogs = [];

  transitionBusinessCase(store, context, {
    businessCaseId: businessCase.id,
    toStatus: 'customer_confirmed',
    comment: '企业确认完成'
  });

  const audit = store.auditLogs[0];
  assert.equal(audit.tenantId, context.organizationId);
  assert.equal(audit.organizationId, context.organizationId);
  assert.equal(audit.enterpriseId, context.allowedEnterpriseIds[0]);
  assert.equal(audit.actorId, context.actorUserId);
  assert.equal(audit.action, 'business_case:customer_confirmed');
  assert.equal(audit.resourceType, 'business_case');
  assert.equal(audit.resourceId, businessCase.id);
  assert.equal(audit.result, 'success');
  assert.deepEqual(audit.detail, {
    beforeStatus: 'customer_confirming',
    afterStatus: 'customer_confirmed'
  });
  assert.equal(store.businessCaseEvents[0].fromStatus, 'customer_confirming');
  assert.equal(store.businessCaseEvents[0].toStatus, 'customer_confirmed');
});

test('domain contract: audit listing redacts sensitive details and hides raw details objects', () => {
  const store = createInitialStore();
  const context = adminContext(store);
  store.auditLogs = [{
    id: 'audit_sensitive',
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: context.allowedEnterpriseIds[0],
    actorId: context.actorUserId,
    actorUserId: context.actorUserId,
    action: 'security:test',
    resourceType: 'token',
    resourceId: 'resource_sensitive',
    result: 'denied',
    detail: '{"token":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","email":"owner@example.com","safe":"kept"}',
    details: { token: 'should-not-leak' },
    createdAt: '2026-07-02T00:00:00.000Z'
  }];

  const page = listAuditLogsForContext(store, context, {
    action: 'security:test',
    result: 'denied'
  });

  assert.equal(page.total, 1);
  assert.match(page.items[0].detail, /\[redacted\]/);
  assert.match(page.items[0].detail, /\[redacted-email\]/);
  assert.doesNotMatch(page.items[0].detail, /aaaaaaaa/);
  assert.equal(page.items[0].details, undefined);
});

function adminContext(store) {
  const actor = store.users.find((user) => user.id === 'user_admin');
  return {
    ...buildTrustedAccessContext(store, actor),
    requestId: 'domain-audit-contract',
    ipAddress: '127.0.0.1',
    userAgent: 'node-test'
  };
}
