import test from 'node:test';
import assert from 'node:assert/strict';
import { buildManualHandoffAuditDetails } from './manual-handoff/audit.js';
import { appendAuthorizationAudit } from './security/access-context.js';

test('manual handoff audit records the required bounded evidence fields', () => {
  const details = buildManualHandoffAuditDetails({
    operatorId: 'user_service',
    reasonCode: 'OCR_PROVIDER_NOT_CONFIGURED',
    reason: '外部 OCR 未配置，需要人工识别',
    requestType: 'ocr',
    requestId: 'request-1',
    resourceId: 'document-1',
    summary: '处理已上传票据的 OCR 请求',
    occurredAt: '2026-07-14T00:00:00.000Z',
    finalStatus: 'pending_manual'
  });

  assert.deepEqual(details, {
    manualHandoff: {
      operatorId: 'user_service',
      reasonCode: 'OCR_PROVIDER_NOT_CONFIGURED',
      reason: '外部 OCR 未配置，需要人工识别',
      originalRequest: {
        requestType: 'ocr',
        requestId: 'request-1',
        resourceId: 'document-1',
        summary: '处理已上传票据的 OCR 请求'
      },
      occurredAt: '2026-07-14T00:00:00.000Z',
      finalStatus: 'pending_manual'
    }
  });
});

test('manual handoff audit redacts secrets and ignores non-contract payload fields', () => {
  const secret = 'fictional-secret-token-value-1234567890';
  const serialized = JSON.stringify(buildManualHandoffAuditDetails({
    operatorId: 'user_service',
    reasonCode: 'PROVIDER_FAILED',
    reason: `Bearer ${secret}`,
    requestType: 'provider_call',
    requestId: 'request-2',
    resourceId: 'resource-2',
    summary: `联系 finance@example.com，authorization=${secret}，标识 91330100FICTION01`,
    occurredAt: 'not-a-time',
    finalStatus: 'unknown_status',
    contentBase64: secret,
    apiKey: secret,
    rawProviderResponse: secret
  }));

  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('finance@example.com'), false);
  assert.equal(serialized.includes('91330100FICTION01'), false);
  assert.equal(serialized.includes('contentBase64'), false);
  assert.equal(serialized.includes('rawProviderResponse'), false);
  const parsed = JSON.parse(serialized);
  assert.match(parsed.manualHandoff.occurredAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(parsed.manualHandoff.finalStatus, 'pending_manual');
});

test('manual handoff audit clamps untrusted references and text lengths', () => {
  const details = buildManualHandoffAuditDetails({
    operatorId: `operator-${'x'.repeat(300)}`,
    reasonCode: `REASON_${'Y'.repeat(300)}`,
    reason: '原'.repeat(500),
    requestType: `request-${'z'.repeat(300)}`,
    requestId: `request-${'a'.repeat(300)}`,
    resourceId: `resource-${'b'.repeat(300)}`,
    summary: '摘'.repeat(500),
    occurredAt: '2026-07-14T01:02:03.000Z',
    finalStatus: 'resolved'
  }).manualHandoff;

  assert.ok(details.operatorId.length <= 160);
  assert.ok(details.reasonCode.length <= 120);
  assert.ok(details.reason.length <= 300);
  assert.ok(details.originalRequest.requestType.length <= 120);
  assert.ok(details.originalRequest.requestId.length <= 160);
  assert.ok(details.originalRequest.resourceId.length <= 160);
  assert.ok(details.originalRequest.summary.length <= 300);
  assert.equal(details.finalStatus, 'resolved');
});

test('authorization audit keeps bounded manual handoff details as valid JSON', () => {
  const store = { organizations: [{ id: 'tenant_a' }], auditLogs: [] };
  appendAuthorizationAudit(store, {
    context: {
      organizationId: 'tenant_a',
      enterpriseId: 'enterprise_a',
      actorUserId: 'operator_a',
      requestId: 'request-a'
    },
    enterpriseId: 'enterprise_a',
    action: 'manual_handoff:test',
    resourceType: 'test',
    resourceId: 'resource-a',
    details: {
      provider: 'disabled',
      extra: 'x'.repeat(700),
      ...buildManualHandoffAuditDetails({
        operatorId: 'operator_a',
        reasonCode: 'PROVIDER_NOT_CONFIGURED',
        reason: '需要人工处理',
        requestType: 'test',
        requestId: 'request-a',
        resourceId: 'resource-a',
        summary: '原请求摘要',
        occurredAt: '2026-07-14T00:00:00.000Z',
        finalStatus: 'pending_manual'
      })
    }
  });

  assert.doesNotThrow(() => JSON.parse(store.auditLogs[0].detail));
  assert.ok(store.auditLogs[0].detail.length <= 1000);
  const persisted = JSON.parse(store.auditLogs[0].detail);
  assert.equal(persisted.manualHandoff.operatorId, 'operator_a');
  assert.equal(persisted.manualHandoff.reasonCode, 'PROVIDER_NOT_CONFIGURED');
  assert.equal(persisted.manualHandoff.originalRequest.resourceId, 'resource-a');
  assert.equal(persisted.manualHandoff.finalStatus, 'pending_manual');
});
