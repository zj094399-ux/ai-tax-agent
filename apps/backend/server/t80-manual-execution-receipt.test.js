import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createInitialStore } from './logic.js';
import {
  attachT80TaskWorkflowExecution,
  initializeT80TenantConfiguration,
  transitionT80TaxTaskWorkflow
} from './t80/standard-configuration.js';
import {
  reviewManualExecutionReceipt,
  uploadManualExecutionReceipt
} from './manual-executions/workflow.js';
import {
  confirmBusinessCaseByCustomer,
  createOrSyncBusinessObject,
  disputeBusinessCaseByCustomer
} from './business-objects/service.js';

const ORGANIZATION_ID = 'org_t80_receipt';
const ENTERPRISE_ID = 'enterprise_t80_receipt';
const BASE_TIME = '2026-08-01T01:00:00.000Z';

const RECEIPT_WORKFLOWS = Object.freeze([
  {
    workflowId: 'customer_acceptance_handover',
    agentId: 'customer-agent',
    taskType: 'consultation',
    ownerRole: 'client_service',
    businessType: 'customer_handover',
    summary: {
      handover_record_ref: 'handover-record-001',
      confirmed_parties: '客户与代账机构'
    }
  },
  {
    workflowId: 'invoice_application_review',
    agentId: 'invoice-agent',
    taskType: 'invoice',
    ownerRole: 'invoice_operator',
    businessType: 'invoice',
    externalAuthorization: true,
    summary: {
      invoice_number: 'INV-T80-001',
      invoice_date: '2026-08-01',
      buyer_name: '云帆科技',
      amount_cents: 10000,
      tax_cents: 600
    }
  },
  {
    workflowId: 'bookkeeping_review_posting',
    agentId: 'bookkeeping-agent',
    taskType: 'tax',
    ownerRole: 'accounting_operator',
    businessType: 'bookkeeping',
    accountingServiceWrite: true,
    summary: {
      period: '2026-08',
      voucher_count: 8,
      ledger_balanced: true,
      closing_record_ref: 'closing-record-001'
    }
  },
  {
    workflowId: 'filing_authorization_receipt',
    agentId: 'tax-filing-agent',
    taskType: 'tax',
    ownerRole: 'accounting_operator',
    businessType: 'tax_filing',
    externalAuthorization: true,
    summary: {
      declaration_type: '增值税申报',
      period: '2026-08',
      acceptance_number: 'ACCEPT-T80-001',
      declared_amount_cents: 10000,
      payment_status: 'not_required'
    }
  },
  {
    workflowId: 'employee_departure_transfer',
    agentId: 'service-coordination-agent',
    taskType: 'responsibility_transfer',
    ownerRole: 'organization_admin',
    businessType: 'responsibility_transfer',
    summary: {
      responsibility_inventory_ref: 'inventory-001',
      outgoing_owner: '原责任人',
      incoming_owner: '接任责任人',
      handover_record_ref: 'handover-001'
    }
  },
  {
    workflowId: 'customer_pause_termination_archive',
    agentId: 'service-coordination-agent',
    taskType: 'customer_termination',
    ownerRole: 'client_service',
    businessType: 'service_archive',
    summary: {
      service_decision_ref: 'decision-001',
      effective_date: '2026-08-01',
      open_items_ref: 'open-items-001',
      archive_record_ref: 'archive-001'
    }
  }
]);

const RECEIPT_OPTIONAL_WORKFLOWS = Object.freeze([
  {
    workflowId: 'monthly_service_materials',
    agentId: 'material-handover-agent',
    taskType: 'consultation',
    ownerRole: 'client_service'
  },
  {
    workflowId: 'exception_resolution_recheck',
    agentId: 'risk-agent',
    taskType: 'risk',
    ownerRole: 'client_service'
  }
]);

test('T80 manual receipt API records trusted evidence for all six receipt-required workflows', () => {
  for (const [index, definition] of RECEIPT_WORKFLOWS.entries()) {
    const fixture = readyReceiptFixture(definition, index);
    const beforeEvidence = fixture.store.executionEvidenceRecords.length;
    const result = uploadManualExecutionReceipt(
      fixture.store,
      fixture.ownerContext,
      receiptPayload(fixture, {
        businessId: 'forged-business-id',
        businessType: definition.workflowId === 'bookkeeping_review_posting'
          ? 'tax_filing'
          : 'forged_business_type',
        receiptSummary: {
          ...definition.summary,
          authorizationId: 'forged-authorization'
        }
      }),
      { trustedNow: plusMinutes(8) }
    );

    assert.equal(result.ok, true, definition.workflowId);
    assert.equal(result.evidence.businessType, definition.businessType);
    assert.equal(result.evidence.businessId, fixture.task.id);
    assert.equal(result.evidence.legalEffect, true);
    assert.equal(result.evidence.manualAttested, true);
    assert.equal(result.evidence.operatorUserId, fixture.ownerContext.actorUserId);
    assert.deepEqual(result.evidence.receiptFileRefs, [fixture.attachment.id]);
    assert.equal(
      fixture.task.t80Execution.state.receiptId,
      result.evidence.id,
      definition.workflowId
    );
    assert.equal(fixture.store.executionEvidenceRecords.length, beforeEvidence + 1);
    if (definition.externalAuthorization) {
      assert.equal(
        result.evidence.receiptSummary.authorizationId,
        fixture.task.t80Execution.state.externalAuthorizationId
      );
      assert.notEqual(result.evidence.receiptSummary.authorizationId, 'forged-authorization');
    } else {
      assert.equal(result.evidence.receiptSummary.authorizationId, undefined);
    }
  }
});

test('T80 manual receipt API approves external and non-authorization evidence with independent review and exact replay', () => {
  for (const definition of [RECEIPT_WORKFLOWS[0], RECEIPT_WORKFLOWS[1]]) {
    const fixture = readyReceiptFixture(definition, definition.externalAuthorization ? 20 : 21);
    const uploaded = uploadManualExecutionReceipt(
      fixture.store,
      fixture.ownerContext,
      receiptPayload(fixture),
      { trustedNow: plusMinutes(8) }
    );
    const reviewVersion = fixture.task.version;
    const reviewPayload = {
      taskId: fixture.task.id,
      version: reviewVersion,
      evidenceId: uploaded.evidence.id,
      decision: 'approve',
      comment: '独立复核回执及附件一致',
      idempotencyKey: `t80-review:${fixture.task.id}`
    };

    const reviewed = reviewManualExecutionReceipt(
      fixture.store,
      fixture.reviewerContext,
      reviewPayload,
      { trustedNow: plusMinutes(9) }
    );
    assert.equal(reviewed.evidence.reviewStatus, 'approved');
    assert.equal(fixture.task.t80Execution.state.mainStatus, 'completed');
    assert.equal(
      fixture.task.t80Execution.state.execution.receiptReviewedBy.userId,
      fixture.reviewerContext.actorUserId
    );
    const businessObject = createOrSyncBusinessObject(
      fixture.store,
      fixture.task,
      fixture.reviewerContext
    );
    assert.equal(businessObject.status, 'customer_confirming');
    assert.equal(businessObject.payload.customerConfirmationStatus, 'pending');
    const customerResult = confirmBusinessCaseByCustomer(
      fixture.store,
      {
        ...fixture.reviewerContext,
        actorUserId: `customer_${definition.workflowId}`,
        roles: ['enterprise_user']
      },
      { businessObjectId: businessObject.id, comment: '已核对有效回执' }
    );
    assert.equal(customerResult.status, 'customer_confirmed');
    const evidenceVersion = reviewed.evidence.version;
    const taskVersion = fixture.task.version;

    const replay = reviewManualExecutionReceipt(
      fixture.store,
      fixture.reviewerContext,
      reviewPayload,
      { trustedNow: plusMinutes(10) }
    );
    assert.equal(replay.duplicate, true);
    assert.equal(replay.evidence.version, evidenceVersion);
    assert.equal(fixture.task.version, taskVersion);
  }
});

test('T80 receipt approval requires a successful exact attachment download by the current reviewer', () => {
  const fixture = readyReceiptFixture(RECEIPT_WORKFLOWS[0], 22);
  const uploaded = uploadManualExecutionReceipt(
    fixture.store,
    fixture.ownerContext,
    receiptPayload(fixture),
    { trustedNow: plusMinutes(8) }
  );
  fixture.store.auditLogs = fixture.store.auditLogs.filter(
    (item) => item.action !== 'attachment:content_downloaded'
  );
  fixture.store.auditLogs.push({
    id: 'audit_forged_receipt_inspection',
    organizationId: ORGANIZATION_ID,
    enterpriseId: ENTERPRISE_ID,
    actorUserId: fixture.reviewerContext.actorUserId,
    sessionId: 'auth_session_reviewer',
    action: 'attachment:content_downloaded',
    resourceType: 'attachment',
    resourceId: fixture.attachment.id,
    result: 'denied',
    details: {
      purpose: 'execution_receipt',
      taskId: fixture.task.id,
      conversationId: fixture.attachment.conversationId
    },
    createdAt: plusMinutes(8.5)
  });
  const taskBefore = structuredClone(fixture.task);
  const evidenceBefore = structuredClone(uploaded.evidence);

  assert.throws(() => reviewManualExecutionReceipt(
    fixture.store,
    fixture.reviewerContext,
    {
      taskId: fixture.task.id,
      version: fixture.task.version,
      evidenceId: uploaded.evidence.id,
      decision: 'approve',
      comment: '尚未真实下载附件',
      idempotencyKey: `t80-review:${fixture.task.id}:missing-inspection`
    },
    { trustedNow: plusMinutes(9) }
  ), (error) => error.code === 'T80_RECEIPT_ATTACHMENT_INSPECTION_REQUIRED');
  assert.deepEqual(fixture.task, taskBefore);
  assert.deepEqual(uploaded.evidence, evidenceBefore);
});

test('T80 customer confirmation and dispute reject a stale completed object after the source task is reopened', () => {
  const definition = RECEIPT_WORKFLOWS[0];
  const fixture = readyReceiptFixture(definition, 60);
  const uploaded = uploadManualExecutionReceipt(
    fixture.store,
    fixture.ownerContext,
    receiptPayload(fixture),
    { trustedNow: plusMinutes(8) }
  );
  reviewManualExecutionReceipt(
    fixture.store,
    fixture.reviewerContext,
    {
      taskId: fixture.task.id,
      version: fixture.task.version,
      evidenceId: uploaded.evidence.id,
      decision: 'approve',
      comment: '第一周期独立复核通过',
      idempotencyKey: `t80-review:${fixture.task.id}:cycle-1`
    },
    { trustedNow: plusMinutes(9) }
  );
  const businessObject = createOrSyncBusinessObject(
    fixture.store,
    fixture.task,
    fixture.reviewerContext
  );
  assert.equal(businessObject.status, 'customer_confirming');

  drive(
    fixture.task,
    fixture.store,
    fixture.ownerContext,
    'reopen',
    definition.ownerRole,
    10
  );
  assert.equal(fixture.task.t80Execution.state.mainStatus, 'processing');
  assert.equal(fixture.task.t80Execution.state.receiptId, null);
  assert.equal(businessObject.status, 'customer_confirming');

  const customerContext = {
    ...fixture.reviewerContext,
    actorUserId: 'customer_reopened_cycle',
    roles: ['enterprise_user']
  };
  const before = customerControlSnapshot(fixture.store, businessObject);
  for (const operation of [
    () => confirmBusinessCaseByCustomer(
      fixture.store,
      customerContext,
      { businessObjectId: businessObject.id, comment: '尝试确认旧周期' }
    ),
    () => disputeBusinessCaseByCustomer(
      fixture.store,
      customerContext,
      { businessObjectId: businessObject.id, reason: '尝试对旧周期提出异议' }
    )
  ]) {
    assert.throws(operation, (error) => {
      assert.equal(error.code, 'BUSINESS_CASE_CONFIRMATION_STATE_INVALID');
      return true;
    });
    assert.deepEqual(customerControlSnapshot(fixture.store, businessObject), before);
  }
});

test('T80 customer control requires the current receipt id to identify one approved scoped evidence record', () => {
  const fixture = readyReceiptFixture(RECEIPT_WORKFLOWS[0], 61);
  const uploaded = uploadManualExecutionReceipt(
    fixture.store,
    fixture.ownerContext,
    receiptPayload(fixture),
    { trustedNow: plusMinutes(8) }
  );
  reviewManualExecutionReceipt(
    fixture.store,
    fixture.reviewerContext,
    {
      taskId: fixture.task.id,
      version: fixture.task.version,
      evidenceId: uploaded.evidence.id,
      decision: 'approve',
      comment: '真实当前回执复核通过',
      idempotencyKey: `t80-review:${fixture.task.id}:exact-current`
    },
    { trustedNow: plusMinutes(9) }
  );
  const businessObject = createOrSyncBusinessObject(
    fixture.store,
    fixture.task,
    fixture.reviewerContext
  );
  const staleApprovedEvidence = uploaded.evidence;
  const currentUnapprovedEvidence = {
    ...structuredClone(staleApprovedEvidence),
    id: `${staleApprovedEvidence.id}_current_unapproved`,
    reviewStatus: 'uploaded',
    reviewerUserId: null,
    reviewedAt: null
  };
  fixture.store.executionEvidenceRecords.push(currentUnapprovedEvidence);
  fixture.task.t80Execution.state.receiptId = currentUnapprovedEvidence.id;

  const customerContext = {
    ...fixture.reviewerContext,
    actorUserId: 'customer_exact_current_receipt',
    roles: ['enterprise_user']
  };
  const before = customerControlSnapshot(fixture.store, businessObject);
  for (const operation of [
    () => confirmBusinessCaseByCustomer(
      fixture.store,
      customerContext,
      { businessObjectId: businessObject.id, comment: '旧回执虽已通过但非当前回执' }
    ),
    () => disputeBusinessCaseByCustomer(
      fixture.store,
      customerContext,
      { businessObjectId: businessObject.id, reason: '当前回执尚未复核' }
    )
  ]) {
    assert.throws(operation, (error) => {
      assert.equal(error.code, 'BUSINESS_CASE_RECEIPT_NOT_APPROVED');
      return true;
    });
    assert.deepEqual(customerControlSnapshot(fixture.store, businessObject), before);
  }
});

test('T80 receipt-optional workflows allow customer confirm and dispute after current completion without receipt evidence', () => {
  for (const [workflowIndex, definition] of RECEIPT_OPTIONAL_WORKFLOWS.entries()) {
    for (const [operationIndex, operation] of ['confirm', 'dispute'].entries()) {
      const fixture = readyReceiptFixture(
        definition,
        70 + workflowIndex * 10 + operationIndex
      );
      const customerContext = {
        ...fixture.reviewerContext,
        actorUserId: `customer_${definition.workflowId}_${operation}`,
        roles: ['enterprise_user']
      };
      const prematureBusinessObject = createOrSyncBusinessObject(
        fixture.store,
        fixture.task,
        fixture.reviewerContext
      );
      assert.equal(fixture.task.t80Execution.state.mainStatus, 'processing');
      assert.throws(
        () => operation === 'confirm'
          ? confirmBusinessCaseByCustomer(
              fixture.store,
              customerContext,
              {
                businessObjectId: prematureBusinessObject.id,
                comment: '尚未完成即尝试确认'
              }
            )
          : disputeBusinessCaseByCustomer(
              fixture.store,
              customerContext,
              {
                businessObjectId: prematureBusinessObject.id,
                reason: '尚未完成即尝试异议'
              }
            ),
        (error) => error.code === 'BUSINESS_CASE_CONFIRMATION_STATE_INVALID'
      );
      drive(
        fixture.task,
        fixture.store,
        fixture.reviewerContext,
        'complete',
        'reviewer',
        5
      );
      assert.equal(fixture.task.t80Execution.state.mainStatus, 'completed');
      assert.equal(fixture.task.t80Execution.state.receiptId, null);
      assert.deepEqual(fixture.store.executionEvidenceRecords, []);
      const businessObject = createOrSyncBusinessObject(
        fixture.store,
        fixture.task,
        fixture.reviewerContext
      );
      assert.equal(businessObject.status, 'customer_confirming');

      const result = operation === 'confirm'
        ? confirmBusinessCaseByCustomer(
            fixture.store,
            customerContext,
            {
              businessObjectId: businessObject.id,
              comment: '已确认当前免回执工作流结果'
            }
          )
        : disputeBusinessCaseByCustomer(
            fixture.store,
            customerContext,
            {
              businessObjectId: businessObject.id,
              reason: '对当前免回执工作流结果提出异议'
            }
          );
      assert.equal(
        result.status,
        operation === 'confirm' ? 'customer_confirmed' : 'customer_disputed',
        `${definition.workflowId}:${operation}`
      );
    }
  }
});

test('T80 receipt-required workflow still rejects customer control when completed state has no current receipt', () => {
  for (const operation of ['confirm', 'dispute']) {
    const fixture = readyReceiptFixture(RECEIPT_WORKFLOWS[1], operation === 'confirm' ? 90 : 91);
    fixture.task.t80Execution.state.mainStatus = 'completed';
    fixture.task.t80Execution.state.receiptId = null;
    const businessObject = createOrSyncBusinessObject(
      fixture.store,
      fixture.task,
      fixture.reviewerContext
    );
    const customerContext = {
      ...fixture.reviewerContext,
      actorUserId: `customer_required_no_receipt_${operation}`,
      roles: ['enterprise_user']
    };
    assert.throws(
      () => operation === 'confirm'
        ? confirmBusinessCaseByCustomer(
            fixture.store,
            customerContext,
            { businessObjectId: businessObject.id, comment: '无回执确认' }
          )
        : disputeBusinessCaseByCustomer(
            fixture.store,
            customerContext,
            { businessObjectId: businessObject.id, reason: '无回执异议' }
          ),
      (error) => error.code === 'BUSINESS_CASE_RECEIPT_NOT_APPROVED'
    );
  }
});

test('T80 review idempotency key cannot approve a receipt from a later protected evidence cycle', () => {
  const definition = RECEIPT_WORKFLOWS[0];
  const fixture = readyReceiptFixture(definition, 22);
  const firstReceipt = uploadManualExecutionReceipt(
    fixture.store,
    fixture.ownerContext,
    receiptPayload(fixture),
    { trustedNow: plusMinutes(8) }
  );
  const oldReviewKey = `t80-review:${fixture.task.id}:protected-cycle`;
  reviewManualExecutionReceipt(
    fixture.store,
    fixture.reviewerContext,
    {
      taskId: fixture.task.id,
      version: fixture.task.version,
      evidenceId: firstReceipt.evidence.id,
      decision: 'approve',
      comment: '第一周期独立复核',
      idempotencyKey: oldReviewKey
    },
    { trustedNow: plusMinutes(9) }
  );
  drive(
    fixture.task,
    fixture.store,
    fixture.ownerContext,
    'reopen',
    definition.ownerRole,
    10
  );
  drive(
    fixture.task,
    fixture.store,
    fixture.ownerContext,
    'submit_review',
    definition.ownerRole,
    11
  );
  drive(
    fixture.task,
    fixture.store,
    fixture.reviewerContext,
    'approve_review',
    'reviewer',
    12
  );
  const nextAttachment = {
    ...fixture.attachment,
    id: `${fixture.attachment.id}_cycle_2`,
    createdAt: plusMinutes(13),
    updatedAt: plusMinutes(13)
  };
  fixture.store.chatAttachments.push(nextAttachment);
  const secondReceipt = uploadManualExecutionReceipt(
    fixture.store,
    fixture.ownerContext,
    receiptPayload(fixture, {
      receiptFileRefs: [nextAttachment.id],
      idempotencyKey: `t80-receipt:${fixture.task.id}:cycle-2`,
      executedAt: plusMinutes(13)
    }),
    { trustedNow: plusMinutes(14) }
  );
  const beforeState = structuredClone(fixture.task.t80Execution.state);
  const beforeVersion = fixture.task.version;
  const beforeEvidence = structuredClone(secondReceipt.evidence);

  assert.throws(() => reviewManualExecutionReceipt(
    fixture.store,
    fixture.reviewerContext,
    {
      taskId: fixture.task.id,
      version: fixture.task.version,
      evidenceId: secondReceipt.evidence.id,
      decision: 'approve',
      comment: '第一周期独立复核',
      idempotencyKey: oldReviewKey
    },
    { trustedNow: plusMinutes(15) }
  ), /MANUAL_EXECUTION_IDEMPOTENCY_CONFLICT/);
  assert.deepEqual(fixture.task.t80Execution.state, beforeState);
  assert.equal(fixture.task.version, beforeVersion);
  assert.deepEqual(secondReceipt.evidence, beforeEvidence);
});

test('T80 manual receipt API fails closed on false legal effect and cross-task attachment reuse', () => {
  const falseAttestation = readyReceiptFixture(RECEIPT_WORKFLOWS[1], 30);
  const beforeFalseState = structuredClone(falseAttestation.task.t80Execution.state);
  assert.throws(() => uploadManualExecutionReceipt(
    falseAttestation.store,
    falseAttestation.ownerContext,
    receiptPayload(falseAttestation, { legalEffect: false }),
    { trustedNow: plusMinutes(8) }
  ), /T80_RECEIPT_LEGAL_EFFECT_ATTESTATION_REQUIRED/);
  assert.deepEqual(falseAttestation.task.t80Execution.state, beforeFalseState);
  assert.equal(falseAttestation.store.executionEvidenceRecords.length, 0);

  const crossTask = readyReceiptFixture(RECEIPT_WORKFLOWS[0], 31);
  crossTask.attachment.taskId = 'another_task';
  assert.throws(() => uploadManualExecutionReceipt(
    crossTask.store,
    crossTask.ownerContext,
    receiptPayload(crossTask),
    { trustedNow: plusMinutes(8) }
  ), /T80_RECEIPT_ATTACHMENT_NOT_FOUND/);
  assert.equal(crossTask.task.t80Execution.state.receiptId, null);
  assert.equal(crossTask.store.executionEvidenceRecords.length, 0);
});

test('T80 manual receipt API requires external result identity without side effects', () => {
  for (const [index, missingField] of [
    [32, 'externalSystem'],
    [33, 'externalTaskId']
  ]) {
    const fixture = readyReceiptFixture(RECEIPT_WORKFLOWS[0], index);
    const taskBefore = structuredClone(fixture.task);
    const executionsBefore = structuredClone(fixture.store.t80WorkflowExecutions);
    const eventsBefore = structuredClone(fixture.store.taxTaskEvents);
    const auditsBefore = structuredClone(fixture.store.auditLogs);

    assert.throws(() => uploadManualExecutionReceipt(
      fixture.store,
      fixture.ownerContext,
      receiptPayload(fixture, { [missingField]: '   ' }),
      { trustedNow: plusMinutes(8) }
    ), (error) => {
      assert.equal(error.code, 'EXECUTION_EVIDENCE_RECEIPT_INCOMPLETE');
      assert.deepEqual(error.details.map((item) => item.field), [
        missingField === 'externalSystem' ? 'external_system' : 'external_task_id'
      ]);
      return true;
    });
    assert.deepEqual(fixture.task, taskBefore);
    assert.deepEqual(fixture.store.t80WorkflowExecutions, executionsBefore);
    assert.deepEqual(fixture.store.taxTaskEvents, eventsBefore);
    assert.deepEqual(fixture.store.auditLogs, auditsBefore);
    assert.deepEqual(fixture.store.executionEvidenceRecords, []);
    assert.deepEqual(fixture.store.idempotencyRecords, []);
  }
});

test('T80 manual receipt review fails closed when persisted external result identity is lost', () => {
  const fixture = readyReceiptFixture(RECEIPT_WORKFLOWS[0], 34);
  const uploaded = uploadManualExecutionReceipt(
    fixture.store,
    fixture.ownerContext,
    receiptPayload(fixture),
    { trustedNow: plusMinutes(8) }
  );
  uploaded.evidence.externalTaskId = '';
  const taskBefore = structuredClone(fixture.task);
  const evidenceBefore = structuredClone(uploaded.evidence);
  const eventsBefore = structuredClone(fixture.store.taxTaskEvents);
  const auditsBefore = structuredClone(fixture.store.auditLogs);

  assert.throws(() => reviewManualExecutionReceipt(
    fixture.store,
    fixture.reviewerContext,
    {
      taskId: fixture.task.id,
      version: fixture.task.version,
      evidenceId: uploaded.evidence.id,
      decision: 'approve',
      comment: '独立复核外部结果身份',
      idempotencyKey: `t80-review:${fixture.task.id}:external-identity`
    },
    { trustedNow: plusMinutes(9) }
  ), (error) => {
    assert.equal(error.code, 'EXECUTION_EVIDENCE_RECEIPT_INCOMPLETE');
    assert.deepEqual(error.details.map((item) => item.field), ['external_task_id']);
    return true;
  });
  assert.deepEqual(fixture.task, taskBefore);
  assert.deepEqual(uploaded.evidence, evidenceBefore);
  assert.deepEqual(fixture.store.taxTaskEvents, eventsBefore);
  assert.deepEqual(fixture.store.auditLogs, auditsBefore);
});

test('T80 receipt binding and review require matching clean attachment scan evidence when policy is enabled', () => {
  for (const [index, securityScan] of [
    [50, null],
    [51, {
      provider: 'test-scanner',
      verdict: 'clean',
      contentSha256: '0'.repeat(64),
      scannedBytes: 128,
      engineVersion: 'engine-1',
      signatureVersion: 'signature-1',
      attemptCount: 1,
      scannedAt: plusMinutes(7.5)
    }],
    [52, {
      provider: 'test-scanner',
      verdict: 'clean',
      scannedBytes: 128,
      engineVersion: 'engine-1',
      signatureVersion: 'signature-1',
      attemptCount: 1,
      scannedAt: plusMinutes(9)
    }]
  ]) {
    const fixture = readyReceiptFixture(RECEIPT_WORKFLOWS[0], index);
    fixture.attachment.securityScan = securityScan
      ? {
          ...securityScan,
          contentSha256: securityScan.contentSha256 || fixture.attachment.contentSha256
        }
      : null;
    assert.throws(() => uploadManualExecutionReceipt(
      fixture.store,
      fixture.ownerContext,
      receiptPayload(fixture),
      {
        trustedNow: plusMinutes(8),
        requireCleanAttachmentSecurityScan: true
      }
    ), /T80_RECEIPT_ATTACHMENT_SECURITY_SCAN_REQUIRED/);
    assert.equal(fixture.task.t80Execution.state.receiptId, null);
    assert.equal(fixture.store.executionEvidenceRecords.length, 0);
  }

  const reviewFixture = readyReceiptFixture(RECEIPT_WORKFLOWS[0], 53);
  reviewFixture.attachment.securityScan = cleanAttachmentSecurityScan(
    reviewFixture.attachment,
    plusMinutes(7.5)
  );
  const uploaded = uploadManualExecutionReceipt(
    reviewFixture.store,
    reviewFixture.ownerContext,
    receiptPayload(reviewFixture),
    {
      trustedNow: plusMinutes(8),
      requireCleanAttachmentSecurityScan: true
    }
  );
  reviewFixture.attachment.securityScan = null;
  const beforeState = structuredClone(reviewFixture.task.t80Execution.state);
  const beforeEvidence = structuredClone(uploaded.evidence);
  assert.throws(() => reviewManualExecutionReceipt(
    reviewFixture.store,
    reviewFixture.reviewerContext,
    {
      taskId: reviewFixture.task.id,
      version: reviewFixture.task.version,
      evidenceId: uploaded.evidence.id,
      decision: 'approve',
      comment: '安全检查证据已丢失',
      idempotencyKey: `t80-review:${reviewFixture.task.id}:scan-required`
    },
    {
      trustedNow: plusMinutes(9),
      requireCleanAttachmentSecurityScan: true
    }
  ), /T80_RECEIPT_ATTACHMENT_SECURITY_SCAN_REQUIRED/);
  assert.deepEqual(reviewFixture.task.t80Execution.state, beforeState);
  assert.deepEqual(uploaded.evidence, beforeEvidence);
});

test('T80 manual receipt supports same-person confirmation and rejects unsupported rejection', () => {
  const fixture = readyReceiptFixture(RECEIPT_WORKFLOWS[1], 40);
  const uploaded = uploadManualExecutionReceipt(
    fixture.store,
    fixture.ownerContext,
    receiptPayload(fixture),
    { trustedNow: plusMinutes(8) }
  );
  const evidenceBefore = structuredClone(uploaded.evidence);
  const stateBefore = structuredClone(fixture.task.t80Execution.state);

  assert.throws(() => reviewManualExecutionReceipt(
    fixture.store,
    fixture.reviewerContext,
    {
      taskId: fixture.task.id,
      version: fixture.task.version,
      evidenceId: uploaded.evidence.id,
      decision: 'reject',
      comment: '回执有误',
      idempotencyKey: `reject-review:${fixture.task.id}`
    },
    { trustedNow: plusMinutes(9) }
  ), /T80_RECEIPT_REVIEW_REJECTION_UNSUPPORTED/);
  assert.deepEqual(uploaded.evidence, evidenceBefore);
  assert.deepEqual(fixture.task.t80Execution.state, stateBefore);

  fixture.store.auditLogs.push({
    ...fixture.store.auditLogs.find((item) => item.action === 'attachment:content_downloaded'),
    id: `audit_receipt_inspected_by_owner_${fixture.task.id}`,
    actorUserId: fixture.ownerContext.actorUserId,
    sessionId: `auth_session_${fixture.ownerContext.actorUserId}`
  });
  const singlePersonContext = {
    ...fixture.ownerContext,
    roles: [...fixture.ownerContext.roles, 'organization_admin']
  };
  const reviewed = reviewManualExecutionReceipt(
    fixture.store,
    singlePersonContext,
    {
      taskId: fixture.task.id,
      version: fixture.task.version,
      evidenceId: uploaded.evidence.id,
      decision: 'approve',
      comment: '单人机构经办人已检查回执并确认',
      idempotencyKey: `single-person-confirm:${fixture.task.id}`
    },
    { trustedNow: plusMinutes(9) }
  );
  assert.equal(reviewed.evidence.reviewStatus, 'approved');
  assert.equal(reviewed.evidence.reviewerUserId, fixture.ownerContext.actorUserId);
});

test('T80 manual receipt API rolls back evidence and workflow state when a late side effect fails', () => {
  const fixture = readyReceiptFixture(RECEIPT_WORKFLOWS[0], 50);
  const taskBefore = structuredClone(fixture.task);
  const executionsBefore = structuredClone(fixture.store.t80WorkflowExecutions);
  const eventsBefore = structuredClone(fixture.store.taxTaskEvents);
  const auditsBefore = structuredClone(fixture.store.auditLogs);
  Object.freeze(fixture.store.auditLogs);

  assert.throws(() => uploadManualExecutionReceipt(
    fixture.store,
    fixture.ownerContext,
    receiptPayload(fixture),
    { trustedNow: plusMinutes(8) }
  ));
  assert.deepEqual(fixture.task, taskBefore);
  assert.deepEqual(fixture.store.t80WorkflowExecutions, executionsBefore);
  assert.deepEqual(fixture.store.taxTaskEvents, eventsBefore);
  assert.deepEqual(fixture.store.auditLogs, auditsBefore);
  assert.deepEqual(fixture.store.executionEvidenceRecords, []);
  assert.deepEqual(fixture.store.idempotencyRecords, []);
});

test('T80 manual receipt HTTP errors keep stable non-500 status and actionable messages', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const statusFor = sourceFunction(source, 'manualExecutionHttpStatus');
  const messageFor = sourceFunction(source, 'manualExecutionErrorMessage');
  const expectations = new Map([
    ['T80_RECEIPT_LEGAL_EFFECT_ATTESTATION_REQUIRED', 400],
    ['T80_RECEIPT_BUSINESS_RESULT_INVALID', 400],
    ['T80_RECEIPT_ATTACHMENT_REQUIRED', 400],
    ['T80_RECEIPT_ATTACHMENT_NOT_FOUND', 409],
    ['T80_RECEIPT_ATTACHMENT_INSPECTION_REQUIRED', 409],
    ['T80_RECEIPT_EVIDENCE_TIME_INVALID', 409],
    ['T80_RECEIPT_REVIEW_REJECTION_UNSUPPORTED', 409],
    ['T80_RECEIPT_SELF_REVIEW_FORBIDDEN', 403]
  ]);
  for (const [code, status] of expectations) {
    assert.equal(statusFor(code), status, code);
    assert.notEqual(messageFor(code), code, code);
    assert.doesNotMatch(messageFor(code), /系统处理失败/, code);
  }
  assert.match(source, /const isManualExecutionRequest\s*=\s*url\.pathname\.startsWith\("\/api\/manual-executions\/"\)/);
  assert.match(source, /isManualExecutionRequest[\s\S]*manualExecutionHttpStatus/);
  assert.match(source, /isManualExecutionRequest[\s\S]*manualExecutionErrorMessage/);
  assert.match(source, /function requireManualExecutionMutationPermission\(/);
  const receiptRoute = source.slice(
    source.indexOf('url.pathname === "/api/manual-executions/receipt"'),
    source.indexOf('url.pathname === "/api/manual-executions/list"')
  );
  assert.equal(
    (receiptRoute.match(/requireManualExecutionMutationPermission/g) || []).length,
    2
  );
});

function readyReceiptFixture(definition, index) {
  const store = createInitialStore();
  store.organizations = [{ id: ORGANIZATION_ID, name: 'T80 测试机构', status: 'active' }];
  store.enterprises = [{
    id: ENTERPRISE_ID,
    organizationId: ORGANIZATION_ID,
    name: 'T80 测试企业',
    status: 'active'
  }];
  store.knowledgeBase = [];
  store.knowledgeSourceVersions = [];
  store.taxTasks = [];
  store.t80WorkflowExecutions = [];
  store.taxTaskEvents = [];
  store.executionEvidenceRecords = [];
  store.idempotencyRecords = [];
  store.chatAttachments = [];
  store.auditLogs = [];
  initializeT80TenantConfiguration(store, ORGANIZATION_ID, 'platform_admin', {
    now: BASE_TIME
  });

  const task = {
    id: `task_${definition.workflowId}_${index}`,
    organizationId: ORGANIZATION_ID,
    enterpriseId: ENTERPRISE_ID,
    type: definition.taskType,
    title: `${definition.workflowId} 回执测试`,
    summary: '严格测试真实回执 API 路径',
    status: 'processing',
    statusLabel: 'T80 标准工作流处理中',
    source: 't80_test',
    sourceMessage: '',
    createdBy: 'creator',
    idempotencyKey: `task-idempotency:${definition.workflowId}:${index}`,
    version: 1,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME
  };
  store.taxTasks.push(task);
  const adminContext = context('admin', ['organization_admin']);
  attachT80TaskWorkflowExecution(store, adminContext, task, {
    workflowId: definition.workflowId,
    agentId: definition.agentId,
    businessPeriod: '2026-08',
    now: BASE_TIME
  });

  const ownerContext = context(`owner_${index}`, [definition.ownerRole]);
  const reviewerContext = context(`reviewer_${index}`, ['reviewer']);
  drive(task, store, ownerContext, 'assign', definition.ownerRole, 1);
  drive(task, store, ownerContext, 'start', definition.ownerRole, 2);
  drive(task, store, ownerContext, 'submit_review', definition.ownerRole, 3);
  drive(task, store, reviewerContext, 'approve_review', 'reviewer', 4);
  if (definition.externalAuthorization) {
    drive(task, store, adminContext, 'authorize_external', 'organization_admin', 5, {
      authorizationId: `authorization_${definition.workflowId}_${index}`
    });
  }
  if (definition.accountingServiceWrite) {
    transitionT80TaxTaskWorkflow(store, {
      ...adminContext,
      actorUserId: 'accounting-service',
      serviceIdentity: 'accounting-service',
      initiatedByUserId: adminContext.actorUserId
    }, {
      taskId: task.id,
      expectedVersion: task.version,
      action: 'record_accounting_service_write',
      reason: 'Accounting Service 写入正式账务',
      accountingServiceWriteId: `accounting_write_${index}`
    }, { now: plusMinutes(6) });
  }

  const attachment = {
    id: `attachment_t80_receipt_${index}`,
    organizationId: ORGANIZATION_ID,
    enterpriseId: ENTERPRISE_ID,
    conversationId: `conversation_${index}`,
    uploadedBy: ownerContext.actorUserId,
    name: 'receipt.pdf',
    mimeType: 'application/pdf',
    size: 128,
    contentSha256: String(index).padStart(64, 'a').slice(-64),
    storageKey: `receipt/${index}.pdf`,
    processingStatus: 'processed',
    purpose: 'execution_receipt',
    taskId: task.id,
    createdAt: plusMinutes(7),
    updatedAt: plusMinutes(7)
  };
  store.chatAttachments.push(attachment);
  store.auditLogs.push({
    id: `audit_receipt_inspected_${index}`,
    organizationId: ORGANIZATION_ID,
    enterpriseId: ENTERPRISE_ID,
    actorUserId: reviewerContext.actorUserId,
    sessionId: `auth_session_reviewer_${index}`,
    action: 'attachment:content_downloaded',
    resourceType: 'attachment',
    resourceId: attachment.id,
    result: 'success',
    details: {
      purpose: 'execution_receipt',
      taskId: task.id,
      conversationId: attachment.conversationId
    },
    createdAt: plusMinutes(8.5)
  });
  return { store, task, ownerContext, reviewerContext, attachment };
}

function drive(task, store, actorContext, action, actorRole, minute, extra = {}) {
  return transitionT80TaxTaskWorkflow(store, actorContext, {
    taskId: task.id,
    expectedVersion: task.version,
    action,
    actorRole,
    reason: `${action} 测试`,
    ...extra
  }, { now: plusMinutes(minute) });
}

function receiptPayload(fixture, overrides = {}) {
  return {
    taskId: fixture.task.id,
    version: fixture.task.version,
    businessType: fixture.task.type,
    businessId: fixture.task.id,
    externalSystem: '受控外部系统',
    externalTaskId: `external_${fixture.task.id}`,
    businessResult: 'succeeded',
    legalEffect: true,
    executedAt: plusMinutes(7),
    receiptSummary: RECEIPT_WORKFLOWS.find(
      (item) => item.workflowId === fixture.task.t80Execution.workflowId
    ).summary,
    receiptFileRefs: [fixture.attachment.id],
    idempotencyKey: `t80-receipt:${fixture.task.id}`,
    ...overrides
  };
}

function cleanAttachmentSecurityScan(attachment, scannedAt) {
  return {
    provider: 'test-scanner',
    verdict: 'clean',
    contentSha256: attachment.contentSha256,
    scannedBytes: attachment.size,
    engineVersion: 'engine-1',
    signatureVersion: 'signature-1',
    attemptCount: 1,
    scannedAt
  };
}

function customerControlSnapshot(store, businessObject) {
  return {
    businessObject: structuredClone(businessObject),
    businessObjects: structuredClone(store.businessObjects || []),
    businessObjectEvents: structuredClone(store.businessObjectEvents || []),
    businessCases: structuredClone(store.businessCases || []),
    businessCaseEvents: structuredClone(store.businessCaseEvents || []),
    tickets: structuredClone(store.tickets || []),
    ticketEvents: structuredClone(store.ticketEvents || []),
    auditLogs: structuredClone(store.auditLogs || [])
  };
}

function context(actorUserId, roles) {
  return {
    actorUserId,
    organizationId: ORGANIZATION_ID,
    roles,
    permissions: ['standard_workflow.transition', 'execution.manage'],
    allowedEnterpriseIds: [ENTERPRISE_ID]
  };
}

function plusMinutes(minutes) {
  return new Date(Date.parse(BASE_TIME) + minutes * 60 * 1000).toISOString();
}

function sourceFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) {
      const functionSource = source.slice(start, index + 1);
      return Function(`return (${functionSource});`)();
    }
  }
  throw new Error(`${name} source is incomplete`);
}
