import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore } from './logic.js';
import {
  startManualExecution,
  uploadManualExecutionReceipt,
  reviewManualExecutionReceipt
} from './manual-executions/workflow.js';
import { buildManualExecutionMetrics } from './observability/runtime.js';

test('manual execution observability records rejected review audit and backend metrics', () => {
  const store = createInitialStore();
  const timestamp = '2026-07-01T09:00:00.000Z';
  store.organizations.push({ id: 'org_obs', name: '观测机构', status: 'active' });
  store.enterprises.push({ id: 'ent_obs', organizationId: 'org_obs', name: '观测客户', status: 'active' });
  store.taxTasks.push({
    id: 'tax_task_obs_invoice',
    organizationId: 'org_obs',
    enterpriseId: 'ent_obs',
    type: 'invoice',
    title: '人工开票观测任务',
    summary: '用于审计与指标测试',
    status: 'approved_pending_manual_execution',
    statusLabel: '财税人员待办理',
    source: 'test',
    sourceMessage: '',
    createdBy: 'operator_obs',
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey: 'task:obs',
    version: 1,
    createdAt: timestamp,
    updatedAt: timestamp
  });
  const operatorContext = accessContext('operator_obs');
  const reviewerContext = accessContext('reviewer_obs');

  const started = startManualExecution(store, operatorContext, {
    taskId: 'tax_task_obs_invoice',
    version: 1,
    idempotencyKey: 'obs-start'
  });
  const receipt = uploadManualExecutionReceipt(store, operatorContext, {
    taskId: 'tax_task_obs_invoice',
    version: started.rawTask.version,
    idempotencyKey: 'obs-receipt',
    externalSystem: '电子税务局',
    externalTaskId: 'external-obs-001',
    businessResult: 'succeeded',
    legalEffect: true,
    executedAt: '2026-07-01T09:05:00.000Z',
    receiptSummary: {
      invoice_number: 'INV-OBS-001',
      invoice_date: '2026-07-01',
      buyer_name: '观测客户',
      amount_cents: 10000,
      tax_cents: 600
    },
    receiptFileRefs: ['oss://receipts/obs.pdf']
  });
  assert.equal(receipt.resultLayer.displayStatus, 'pending_receipt_review');
  assert.equal(receipt.resultLayer.isFormalResult, false);
  const rejected = reviewManualExecutionReceipt(store, reviewerContext, {
    taskId: 'tax_task_obs_invoice',
    evidenceId: receipt.evidence.id,
    version: receipt.rawTask.version,
    decision: 'reject',
    comment: '回执金额需复核',
    idempotencyKey: 'obs-review-reject'
  });
  assert.equal(rejected.status, 'receipt_rejected');
  assert.equal(rejected.resultLayer.displayStatus, 'review_rejected');
  assert.equal(rejected.resultLayer.isFormalResult, false);

  const actions = store.auditLogs.map((log) => log.action);
  assert.equal(actions.includes('manual_execution:started'), true);
  assert.equal(actions.includes('manual_execution:receipt_uploaded'), true);
  assert.equal(actions.includes('manual_execution:review_rejected'), true);
  const reviewAudit = store.auditLogs.find((log) => log.action === 'manual_execution:review_rejected');
  const detail = JSON.parse(reviewAudit.detail);
  assert.equal(reviewAudit.actorUserId, 'reviewer_obs');
  assert.equal(reviewAudit.enterpriseId, 'ent_obs');
  assert.equal(reviewAudit.resourceId, 'tax_task_obs_invoice');
  assert.equal(detail.beforeStatus, 'receipt_uploaded');
  assert.equal(detail.afterStatus, 'receipt_rejected');
  assert.equal(detail.failureReason, '回执金额需复核');

  const metrics = buildManualExecutionMetrics(store, accessContext('reviewer_obs'));
  assert.equal(metrics.receiptPendingReviewCount, 0);
  assert.equal(metrics.receiptRejectionRate, 1);
  assert.equal(metrics.totalManualTasks, 1);
  assert.equal(metrics.completedManualTasks, 0);
  assert.equal(metrics.completionRateByBusinessType.invoice.total, 1);
  assert.equal(metrics.completionRateByBusinessType.invoice.completed, 0);
});

function accessContext(actorUserId) {
  return {
    actorUserId,
    organizationId: 'org_obs',
    roles: ['organization_admin'],
    permissions: ['audit.read', 'execution.manage'],
    allowedEnterpriseIds: ['ent_obs'],
    requestId: `req_${actorUserId}`
  };
}
