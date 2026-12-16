import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskStateV2 } from '../../../packages/api-contract/src/task-state-v2.js';
import { createInitialStore } from './logic.js';
import {
  reviewManualExecutionReceipt,
  startManualExecution,
  uploadManualExecutionReceipt
} from './manual-executions/workflow.js';

const operator = Object.freeze({
  actorType: 'human',
  userId: 'user_service',
  role: 'finance_operator',
  organizationId: 'tenant_demo'
});

const reviewer = Object.freeze({
  actorType: 'human',
  userId: 'reviewer_a',
  role: 'reviewer',
  organizationId: 'tenant_demo'
});

test('V2 manual execution completes only after receipt upload and independent review', () => {
  const store = createInitialStore();
  const task = {
    id: 'task_v2_manual_invoice',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    type: 'invoice',
    title: '人工开票办理',
    summary: '等待人工办理',
    status: 'approved_pending_manual_execution',
    statusLabel: '已审批，等待人工办理',
    source: 'tax_ai_orchestrator',
    sourceMessage: '',
    createdBy: 'user_service',
    reviewedBy: 'reviewer_a',
    reviewedAt: '2026-07-20T00:00:00.000Z',
    idempotencyKey: 'task:v2:manual-invoice',
    version: 1,
    stateModelVersion: 'v2',
    stateProjectionStatus: 'v2_active',
    stateV2: createTaskStateV2({
      lifecycleType: 'periodic_service',
      businessStage: 'authorization',
      mainStatus: 'processing',
      waitingReason: 'waiting_manual_operation',
      reviewStatus: 'approved',
      authorizationStatus: 'approved',
      executionMode: 'human_operation',
      owner: operator,
      review: {
        submittedBy: operator,
        reviewedBy: reviewer,
        reviewedAt: '2026-07-20T00:00:00.000Z',
        comment: '审核通过'
      },
      authorization: {
        authorizedBy: reviewer,
        authorizedAt: '2026-07-20T00:00:00.000Z',
        validUntil: '2027-07-20T00:00:00.000Z',
        scope: ['invoice_processing']
      },
      evidence: [
        { resourceType: 'material_verification', resourceId: 'material_a', version: 1 },
        { resourceType: 'review_record', resourceId: 'review_a', version: 1 },
        { resourceType: 'authorization_record', resourceId: 'authorization_a', version: 1 }
      ]
    }),
    createdAt: '2026-07-20T00:00:00.000Z',
    updatedAt: '2026-07-20T00:00:00.000Z'
  };
  store.taxTasks.push(task);
  store.executionEvidenceRecords = [];
  store.idempotencyRecords = [];
  store.taxTaskEvents = [];
  const operatorContext = contextFor('user_service', ['finance_operator']);
  const reviewerContext = contextFor('reviewer_a', ['reviewer']);

  startManualExecution(store, operatorContext, {
    taskId: task.id,
    version: 1,
    idempotencyKey: 'start_v2_invoice'
  });
  assert.equal(task.stateV2.waitingReason, 'waiting_receipt');
  assert.equal(task.stateV2.execution.executedBy.userId, 'user_service');

  const receipt = uploadManualExecutionReceipt(store, operatorContext, {
    taskId: task.id,
    version: 2,
    idempotencyKey: 'receipt_v2_invoice',
    businessType: 'invoice',
    externalSystem: '电子税务局',
    externalTaskId: 'external_invoice_a',
    legalEffect: true,
    businessResult: 'succeeded',
    receiptSummary: {
      invoice_number: 'INV-20260720-001',
      invoice_date: '2026-07-20',
      buyer_name: '虚构测试企业',
      amount_cents: 10000,
      tax_cents: 600
    },
    receiptFileRefs: ['receipt://invoice-a.pdf']
  });
  assert.equal(task.stateV2.mainStatus, 'reviewing');
  assert.equal(task.stateV2.reviewStatus, 'pending');
  assert.equal(task.stateV2.evidence.some((item) => item.resourceType === 'manual_receipt'), true);

  reviewManualExecutionReceipt(store, reviewerContext, {
    taskId: task.id,
    version: 3,
    idempotencyKey: 'review_v2_invoice',
    evidenceId: receipt.evidence.id,
    decision: 'approve',
    comment: '回执与办理结果一致'
  });

  assert.equal(task.status, 'completed_with_evidence');
  assert.equal(task.stateV2.mainStatus, 'completed');
  assert.equal(task.stateV2.reviewStatus, 'approved');
  assert.equal(task.stateV2.execution.receiptReviewedBy.userId, 'reviewer_a');
  assert.equal(task.stateV2.isFormalResult, false);
  assert.equal(store.taxTaskEvents.some((event) => event.after.taskStateV2Event?.eventType === 'reviewed'), true);
});

function contextFor(actorUserId, roles) {
  return {
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    actorUserId,
    actorId: actorUserId,
    roles,
    allowedEnterpriseIds: ['enterprise_demo'],
    requestId: `request_${actorUserId}`
  };
}
