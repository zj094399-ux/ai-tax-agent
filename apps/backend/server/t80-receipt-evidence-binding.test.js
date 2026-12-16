import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachT80TaskWorkflowExecution,
  transitionT80TaxTaskWorkflow
} from './t80/standard-configuration.js';

test('T80 rejects a raw receipt id that is not backed by scoped execution evidence', () => {
  const fixture = approvedInvoiceFixture('raw-receipt');
  const before = structuredClone(fixture.task);

  assert.throws(() => recordReceipt(fixture, 'execution_evidence_missing'), {
    message: 'T80_RECEIPT_EVIDENCE_NOT_FOUND'
  });
  assert.deepEqual(fixture.task, before);
});

test('T80 rejects receipt evidence owned by another task in the same enterprise', () => {
  const fixture = approvedInvoiceFixture('cross-task');
  fixture.store.executionEvidenceRecords.push(invoiceEvidence(fixture, {
    id: 'execution_evidence_cross_task',
    taskId: 'task_other'
  }));

  assert.throws(() => recordReceipt(fixture, 'execution_evidence_cross_task'), {
    message: 'T80_RECEIPT_EVIDENCE_NOT_FOUND'
  });
  assert.equal(fixture.task.t80Execution.state.receiptId, null);
});

test('T80 rejects receipt evidence that is not bound to the active authorization', () => {
  const fixture = approvedInvoiceFixture('authorization-mismatch');
  fixture.store.executionEvidenceRecords.push(invoiceEvidence(fixture, {
    id: 'execution_evidence_wrong_authorization',
    authorizationId: 'authorization_other'
  }));

  assert.throws(() => recordReceipt(
    fixture,
    'execution_evidence_wrong_authorization'
  ), {
    message: 'T80_RECEIPT_AUTHORIZATION_MISMATCH'
  });
  assert.equal(fixture.task.t80Execution.state.receiptId, null);
});

test('T80 rejects authorized receipt evidence whose execution time is still in the future', () => {
  const fixture = approvedInvoiceFixture('future-authorized-receipt');
  const evidence = invoiceEvidence(fixture, {
    id: 'execution_evidence_future_authorized'
  });
  evidence.executedAt = '2026-07-30T08:30:00.000Z';
  evidence.createdAt = '2026-07-30T08:30:00.000Z';
  evidence.updatedAt = '2026-07-30T08:30:00.000Z';
  fixture.store.executionEvidenceRecords.push(evidence);

  assert.throws(() => recordReceipt(fixture, evidence.id), {
    message: 'T80_RECEIPT_EVIDENCE_TIME_INVALID'
  });
  assert.equal(fixture.task.t80Execution.state.receiptId, null);
});

test('T80 rejects non-authorized service receipt evidence created after the transition', () => {
  const fixture = approvedCustomerHandoverFixture('future-service-receipt');
  const evidence = customerHandoverEvidence(fixture, {
    id: 'execution_evidence_future_service',
    executedAt: '2026-07-30T08:06:00.000Z',
    createdAt: '2026-07-30T08:30:00.000Z',
    updatedAt: '2026-07-30T08:30:00.000Z'
  });
  fixture.store.executionEvidenceRecords.push(evidence);

  assert.throws(() => transition(fixture.store, fixture.operator, fixture.task, {
    action: 'record_receipt',
    actorRole: 'client_service',
    receiptId: evidence.id,
    reason: '不得绑定未来才创建的交接回执'
  }, '2026-07-30T08:07:00.000Z'), {
    message: 'T80_RECEIPT_EVIDENCE_TIME_INVALID'
  });
  assert.equal(fixture.task.t80Execution.state.receiptId, null);
});

test('T80 binds a valid receipt, records independent review on the real evidence, and replays without side effects', () => {
  const fixture = approvedInvoiceFixture('valid-receipt');
  const evidence = invoiceEvidence(fixture, {
    id: 'execution_evidence_valid'
  });
  fixture.store.executionEvidenceRecords.push(evidence);

  const recorded = recordReceipt(fixture, evidence.id);
  assert.equal(recorded.replayed, false);
  assert.equal(fixture.task.t80Execution.state.receiptId, evidence.id);
  assert.equal(evidence.reviewStatus, 'uploaded');
  assert.equal(evidence.reviewerUserId, null);

  const reviewed = transition(fixture.store, fixture.reviewer, fixture.task, {
    action: 'review_receipt',
    actorRole: 'reviewer',
    reason: '独立复核真实回执证据'
  }, '2026-07-30T08:08:00.000Z');
  assert.equal(reviewed.replayed, false);
  assert.equal(evidence.reviewStatus, 'approved');
  assert.equal(evidence.reviewerUserId, fixture.reviewer.actorUserId);
  assert.equal(evidence.reviewedAt, '2026-07-30T08:08:00.000Z');
  assert.equal(evidence.version, 2);
  assert.equal(
    fixture.task.t80Execution.state.execution.receiptReviewedBy.userId,
    fixture.reviewer.actorUserId
  );

  const beforeReplay = structuredClone({ task: fixture.task, evidence });
  const replay = transition(fixture.store, fixture.reviewer, fixture.task, {
    action: 'review_receipt',
    actorRole: 'reviewer',
    reason: '同一复核幂等重放'
  }, '2026-07-30T08:09:00.000Z');
  assert.equal(replay.replayed, true);
  assert.deepEqual({ task: fixture.task, evidence }, beforeReplay);
});

function approvedInvoiceFixture(suffix) {
  const store = {
    organizations: [{ id: 'org_t80_receipt', status: 'active' }],
    enterprises: [{
      id: 'enterprise_t80_receipt',
      organizationId: 'org_t80_receipt',
      status: 'active'
    }],
    settings: {},
    knowledgeBase: [],
    auditLogs: [],
    taxTasks: [],
    taxTaskEvents: [],
    t80WorkflowExecutions: [],
    executionEvidenceRecords: []
  };
  const operator = context('operator_receipt', ['finance_operator']);
  const reviewer = context('reviewer_receipt', ['reviewer']);
  const authorizer = context('authorizer_receipt', ['organization_admin']);
  const task = {
    id: `task_t80_receipt_${suffix}`,
    organizationId: operator.organizationId,
    enterpriseId: operator.allowedEnterpriseIds[0],
    type: 'invoice',
    title: '开票申请与资料审核',
    summary: 'T80 真实回执绑定测试',
    status: 'created',
    statusLabel: '已登记',
    source: 't80_receipt_test',
    sourceMessage: '',
    createdBy: operator.actorUserId,
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey: `t80:receipt:${suffix}`,
    version: 1,
    createdAt: '2026-07-30T08:00:00.000Z',
    updatedAt: '2026-07-30T08:00:00.000Z'
  };
  attachT80TaskWorkflowExecution(store, operator, task, {
    workflowId: 'invoice_application_review',
    agentId: 'invoice-agent',
    businessPeriod: '2026-07',
    now: task.createdAt
  });
  store.taxTasks.push(task);

  transition(store, operator, task, {
    action: 'assign',
    actorRole: 'invoice_operator',
    reason: '分配开票经办人'
  }, '2026-07-30T08:01:00.000Z');
  transition(store, operator, task, {
    action: 'start',
    actorRole: 'invoice_operator',
    reason: '开始核验开票资料'
  }, '2026-07-30T08:02:00.000Z');
  transition(store, operator, task, {
    action: 'submit_review',
    actorRole: 'invoice_operator',
    reason: '提交开票草稿审核'
  }, '2026-07-30T08:03:00.000Z');
  transition(store, reviewer, task, {
    action: 'approve_review',
    actorRole: 'reviewer',
    reason: '独立审核开票草稿'
  }, '2026-07-30T08:04:00.000Z');
  transition(store, authorizer, task, {
    action: 'authorize_external',
    actorRole: 'organization_admin',
    authorizationId: `authorization_${suffix}`,
    reason: '授权人工外部开票办理'
  }, '2026-07-30T08:05:00.000Z');

  return { store, task, operator, reviewer, authorizer };
}

function approvedCustomerHandoverFixture(suffix) {
  const store = {
    organizations: [{ id: 'org_t80_receipt', status: 'active' }],
    enterprises: [{
      id: 'enterprise_t80_receipt',
      organizationId: 'org_t80_receipt',
      status: 'active'
    }],
    settings: {},
    knowledgeBase: [],
    auditLogs: [],
    taxTasks: [],
    taxTaskEvents: [],
    t80WorkflowExecutions: [],
    executionEvidenceRecords: []
  };
  const operator = context('operator_receipt', ['finance_operator']);
  const reviewer = context('reviewer_receipt', ['reviewer']);
  const task = {
    id: `task_t80_handover_${suffix}`,
    organizationId: operator.organizationId,
    enterpriseId: operator.allowedEnterpriseIds[0],
    type: 'consultation',
    title: '客户承接与资料交接',
    summary: 'T80 交接回执时序测试',
    status: 'created',
    statusLabel: '已登记',
    source: 't80_receipt_test',
    sourceMessage: '',
    createdBy: operator.actorUserId,
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey: `t80:handover:${suffix}`,
    version: 1,
    createdAt: '2026-07-30T08:00:00.000Z',
    updatedAt: '2026-07-30T08:00:00.000Z'
  };
  attachT80TaskWorkflowExecution(store, operator, task, {
    workflowId: 'customer_acceptance_handover',
    agentId: 'customer-agent',
    businessPeriod: '2026-07',
    now: task.createdAt
  });
  store.taxTasks.push(task);
  for (const [action, at] of [
    ['assign', '2026-07-30T08:01:00.000Z'],
    ['start', '2026-07-30T08:02:00.000Z'],
    ['submit_review', '2026-07-30T08:03:00.000Z']
  ]) {
    transition(store, operator, task, {
      action,
      actorRole: 'client_service',
      reason: `客户交接流程 ${action}`
    }, at);
  }
  transition(store, reviewer, task, {
    action: 'approve_review',
    actorRole: 'reviewer',
    reason: '独立审核客户交接资料'
  }, '2026-07-30T08:04:00.000Z');
  return { store, task, operator, reviewer };
}

function invoiceEvidence(fixture, {
  id,
  taskId = fixture.task.id,
  authorizationId = fixture.task.t80Execution.state.externalAuthorizationId
}) {
  return {
    id,
    organizationId: fixture.task.organizationId,
    enterpriseId: fixture.task.enterpriseId,
    taskId,
    businessType: 'invoice',
    businessId: fixture.task.id,
    executionMode: 'manual_external',
    externalSystem: 'local_invoice_test',
    externalTaskId: `external_${id}`,
    evidenceSource: 'manual_attestation',
    manualAttested: true,
    providerVerified: false,
    providerRequestId: '',
    providerResponseHash: '',
    providerCallbackId: '',
    businessResult: 'succeeded',
    legalEffect: true,
    receiptSummary: {
      invoice_number: `invoice_${id}`,
      invoice_date: '2026-07-30',
      buyer_name: '云帆科技',
      amount_cents: 10000,
      tax_cents: 600,
      authorizationId
    },
    receiptFileRefs: [`oss://t80-receipts/${id}.pdf`],
    operatorUserId: fixture.operator.actorUserId,
    executedAt: '2026-07-30T08:06:00.000Z',
    reviewerUserId: null,
    reviewedAt: null,
    reviewStatus: 'uploaded',
    failureReason: '',
    idempotencyKey: `idempotency_${id}`,
    version: 1,
    createdAt: '2026-07-30T08:06:30.000Z',
    updatedAt: '2026-07-30T08:06:30.000Z'
  };
}

function customerHandoverEvidence(fixture, {
  id,
  executedAt,
  createdAt,
  updatedAt
}) {
  return {
    id,
    organizationId: fixture.task.organizationId,
    enterpriseId: fixture.task.enterpriseId,
    taskId: fixture.task.id,
    businessType: 'customer_handover',
    businessId: fixture.task.id,
    executionMode: 'manual_external',
    externalSystem: 'local_handover_test',
    externalTaskId: `external_${id}`,
    evidenceSource: 'manual_attestation',
    manualAttested: true,
    providerVerified: false,
    providerRequestId: '',
    providerResponseHash: '',
    providerCallbackId: '',
    businessResult: 'succeeded',
    legalEffect: true,
    receiptSummary: {
      handover_record_ref: `handover_${id}`,
      confirmed_parties: '客户与交接负责人'
    },
    receiptFileRefs: [`oss://t80-receipts/${id}.pdf`],
    operatorUserId: fixture.operator.actorUserId,
    executedAt,
    reviewerUserId: null,
    reviewedAt: null,
    reviewStatus: 'uploaded',
    failureReason: '',
    idempotencyKey: `idempotency_${id}`,
    version: 1,
    createdAt,
    updatedAt
  };
}

function recordReceipt(fixture, receiptId) {
  return transition(fixture.store, fixture.operator, fixture.task, {
    action: 'record_receipt',
    actorRole: 'invoice_operator',
    receiptId,
    reason: '绑定真实办理回执'
  }, '2026-07-30T08:07:00.000Z');
}

function transition(store, contextValue, task, input, at) {
  return transitionT80TaxTaskWorkflow(store, contextValue, {
    taskId: task.id,
    expectedVersion: task.version,
    ...input
  }, { now: at });
}

function context(actorUserId, roles) {
  return {
    organizationId: 'org_t80_receipt',
    actorUserId,
    roles,
    permissions: [],
    allowedEnterpriseIds: ['enterprise_t80_receipt']
  };
}
