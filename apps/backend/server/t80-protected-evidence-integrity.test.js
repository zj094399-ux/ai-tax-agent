import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STANDARD_WORKFLOW_DEFINITIONS_V1,
  createT80WorkflowExecution,
  initializeT80TenantConfiguration,
  transitionT80WorkflowExecution as transitionT80WorkflowExecutionImpl
} from './t80/standard-configuration.js';

const TEST_EXECUTION_STORES = new WeakMap();

test('T80 external authorization is first-write immutable and exact replays are side-effect free', (t) => {
  freezeProtectedClock(t);
  const { execution } = approvedExecution('invoice_application_review', 'authorization');
  const authorizer = human('authorizer_a', 'organization_admin');
  transitionT80WorkflowExecution(execution, {
    action: 'authorize_external',
    actor: authorizer,
    reason: '首次外部授权',
    authorizationId: 'authorization_first',
    now: '2026-07-30T03:00:00.000Z'
  });
  const firstWrite = structuredClone(execution);

  transitionT80WorkflowExecution(execution, {
    action: 'authorize_external',
    actor: authorizer,
    reason: '相同授权幂等重放',
    authorizationId: 'authorization_first',
    now: '2026-07-30T04:00:00.000Z'
  });
  assert.deepEqual(execution, firstWrite);

  assert.throws(() => transitionT80WorkflowExecution(execution, {
    action: 'authorize_external',
    actor: authorizer,
    reason: '试图替换授权编号',
    authorizationId: 'authorization_replacement',
    now: '2026-07-30T05:00:00.000Z'
  }), /T80_EXTERNAL_AUTHORIZATION_CONFLICT/);
  assert.throws(() => transitionT80WorkflowExecution(execution, {
    action: 'authorize_external',
    actor: human('authorizer_b', 'organization_admin'),
    reason: '试图替换授权人',
    authorizationId: 'authorization_first',
    now: '2026-07-30T06:00:00.000Z'
  }), /T80_EXTERNAL_AUTHORIZATION_CONFLICT/);
  assert.deepEqual(execution, firstWrite);
});

test('T80 receipt and receipt reviewer are first-write immutable and exact replays are side-effect free', (t) => {
  freezeProtectedClock(t);
  const { execution, owner } = approvedExecution('invoice_application_review', 'receipt');
  transitionT80WorkflowExecution(execution, {
    action: 'authorize_external',
    actor: human('authorizer_a', 'organization_admin'),
    reason: '外部授权',
    authorizationId: 'authorization_receipt'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'record_receipt',
    actor: owner,
    reason: '首次回执',
    receiptId: 'receipt_first',
    now: '2026-07-30T05:00:00.000Z'
  });
  const firstReceipt = structuredClone(execution);

  transitionT80WorkflowExecution(execution, {
    action: 'record_receipt',
    actor: owner,
    reason: '相同回执幂等重放',
    receiptId: 'receipt_first',
    now: '2026-07-30T06:00:00.000Z'
  });
  assert.deepEqual(execution, firstReceipt);
  assert.throws(() => transitionT80WorkflowExecution(execution, {
    action: 'record_receipt',
    actor: owner,
    reason: '试图替换回执编号',
    receiptId: 'receipt_replacement'
  }), /T80_RECEIPT_CONFLICT/);
  assert.throws(() => transitionT80WorkflowExecution(execution, {
    action: 'record_receipt',
    actor: human('operator_b', owner.role),
    reason: '试图替换回执经办人',
    receiptId: 'receipt_first'
  }), /T80_RECEIPT_CONFLICT/);
  assert.deepEqual(execution, firstReceipt);

  const receiptReviewer = human('receipt_reviewer_a', 'reviewer');
  transitionT80WorkflowExecution(execution, {
    action: 'review_receipt',
    actor: receiptReviewer,
    reason: '首次回执复核',
    now: '2026-07-30T07:00:00.000Z'
  });
  const firstReview = structuredClone(execution);
  transitionT80WorkflowExecution(execution, {
    action: 'review_receipt',
    actor: receiptReviewer,
    reason: '相同复核幂等重放',
    now: '2026-07-30T08:00:00.000Z'
  });
  assert.deepEqual(execution, firstReview);
  assert.throws(() => transitionT80WorkflowExecution(execution, {
    action: 'review_receipt',
    actor: human('receipt_reviewer_b', 'reviewer'),
    reason: '试图替换回执复核人'
  }), /T80_RECEIPT_REVIEW_CONFLICT/);
  assert.deepEqual(execution, firstReview);
});

test('T80 bookkeeping receipt cannot precede the immutable Accounting Service write', (t) => {
  freezeProtectedClock(t);
  const { execution, owner } = approvedExecution(
    'bookkeeping_review_posting',
    'receipt-before-accounting-write'
  );
  const approved = structuredClone(execution);

  assert.throws(() => transitionT80WorkflowExecution(execution, {
    action: 'record_receipt',
    actor: owner,
    reason: '试图在正式写账前锁定回执',
    receiptId: 'receipt_before_accounting_write'
  }), /T80_ACCOUNTING_SERVICE_WRITE_REQUIRED/);
  assert.deepEqual(execution, approved);

  transitionT80WorkflowExecution(execution, {
    action: 'record_accounting_service_write',
    actor: accountingService(),
    reason: 'Accounting Service 完成正式写账',
    accountingServiceWriteId: 'accounting_write_before_receipt'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'record_receipt',
    actor: owner,
    reason: '正式写账后记录回执',
    receiptId: 'receipt_after_accounting_write'
  });
  assert.equal(execution.state.receiptId, 'receipt_after_accounting_write');
  assert.equal(
    execution.state.execution.accountingServiceWriteId,
    'accounting_write_before_receipt'
  );
});

test('T80 reopen archives prior protected evidence and requires a fresh review cycle', (t) => {
  freezeProtectedClock(t);
  const { execution, owner } = approvedExecution(
    'invoice_application_review',
    'reopen-cycle'
  );
  transitionT80WorkflowExecution(execution, {
    action: 'authorize_external',
    actor: human('authorizer_a', 'organization_admin'),
    reason: '首周期授权',
    authorizationId: 'authorization_cycle_1'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'record_receipt',
    actor: owner,
    reason: '首周期回执',
    receiptId: 'receipt_cycle_1'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'review_receipt',
    actor: human('receipt_reviewer_a', 'reviewer'),
    reason: '首周期回执复核'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'complete',
    actor: human('reviewer_a', 'reviewer'),
    reason: '首周期完成'
  });
  const firstCycleFacts = {
    review: structuredClone(execution.state.review),
    authorization: structuredClone(execution.state.authorization),
    execution: structuredClone(execution.state.execution),
    externalAuthorizationId: execution.state.externalAuthorizationId,
    receiptId: execution.state.receiptId,
    accountingServiceWriteId: execution.state.accountingServiceWriteId
  };

  transitionT80WorkflowExecution(execution, {
    action: 'reopen',
    actor: human('reviewer_reopen', 'reviewer'),
    reason: '发现新证据，开启第二周期'
  });

  assert.equal(execution.state.mainStatus, 'processing');
  assert.equal(execution.state.reviewStatus, 'not_started');
  assert.equal(execution.state.review, null);
  assert.equal(execution.state.authorizationStatus, 'pending');
  assert.equal(execution.state.authorization, null);
  assert.equal(execution.state.execution, null);
  assert.equal(execution.state.externalAuthorizationId, null);
  assert.equal(execution.state.receiptId, null);
  assert.equal(execution.state.accountingServiceWriteId, null);
  assert.equal(execution.state.protectedEvidenceCycles.length, 1);
  assert.deepEqual(
    {
      review: execution.state.protectedEvidenceCycles[0].review,
      authorization: execution.state.protectedEvidenceCycles[0].authorization,
      execution: execution.state.protectedEvidenceCycles[0].execution,
      externalAuthorizationId:
        execution.state.protectedEvidenceCycles[0].externalAuthorizationId,
      receiptId: execution.state.protectedEvidenceCycles[0].receiptId,
      accountingServiceWriteId:
        execution.state.protectedEvidenceCycles[0].accountingServiceWriteId
    },
    firstCycleFacts
  );
  const reopened = structuredClone(execution);
  assert.throws(() => transitionT80WorkflowExecution(execution, {
    action: 'complete',
    actor: human('reviewer_a', 'reviewer'),
    reason: '试图沿用首周期事实立即再次完成'
  }), /T80_REVIEW_REQUIRED/);
  assert.deepEqual(execution, reopened);

  transitionT80WorkflowExecution(execution, {
    action: 'submit_review',
    actor: owner,
    reason: '第二周期提交独立审核'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'approve_review',
    actor: human('reviewer_b', 'reviewer'),
    reason: '第二周期独立审核通过'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'authorize_external',
    actor: human('authorizer_b', 'organization_admin'),
    reason: '第二周期授权',
    authorizationId: 'authorization_cycle_2'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'record_receipt',
    actor: owner,
    reason: '第二周期回执',
    receiptId: 'receipt_cycle_2'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'review_receipt',
    actor: human('receipt_reviewer_b', 'reviewer'),
    reason: '第二周期回执复核'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'complete',
    actor: human('reviewer_b', 'reviewer'),
    reason: '第二周期完成'
  });

  assert.equal(execution.state.mainStatus, 'completed');
  assert.equal(execution.state.externalAuthorizationId, 'authorization_cycle_2');
  assert.equal(execution.state.receiptId, 'receipt_cycle_2');
  assert.equal(execution.state.protectedEvidenceCycles.length, 1);
  assert.equal(
    execution.state.protectedEvidenceCycles[0].externalAuthorizationId,
    'authorization_cycle_1'
  );
  assert.equal(execution.state.protectedEvidenceCycles[0].receiptId, 'receipt_cycle_1');
});

test('T80 retry archives prior attempt evidence and rejects archived identifier reuse', (t) => {
  freezeProtectedClock(t);
  const { execution, owner } = approvedExecution(
    'invoice_application_review',
    'retry-cycle'
  );
  transitionT80WorkflowExecution(execution, {
    action: 'authorize_external',
    actor: human('authorizer_a', 'organization_admin'),
    reason: '首尝试授权',
    authorizationId: 'authorization_attempt_1'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'record_receipt',
    actor: owner,
    reason: '首尝试回执',
    receiptId: 'receipt_attempt_1'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'review_receipt',
    actor: human('receipt_reviewer_a', 'reviewer'),
    reason: '首尝试回执复核'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'fail',
    actor: owner,
    reason: '首尝试在关闭前发现失败'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'retry',
    actor: owner,
    reason: '开启第二次办理尝试'
  });

  assert.equal(execution.state.mainStatus, 'processing');
  assert.equal(execution.state.attempt, 2);
  assert.equal(execution.state.reviewStatus, 'not_started');
  assert.equal(execution.state.authorizationStatus, 'pending');
  assert.equal(execution.state.externalAuthorizationId, null);
  assert.equal(execution.state.receiptId, null);
  assert.equal(execution.state.protectedEvidenceCycles.length, 1);
  assert.equal(
    execution.state.protectedEvidenceCycles[0].externalAuthorizationId,
    'authorization_attempt_1'
  );
  assert.equal(
    execution.state.protectedEvidenceCycles[0].receiptId,
    'receipt_attempt_1'
  );
  const retried = structuredClone(execution);
  assert.throws(() => transitionT80WorkflowExecution(execution, {
    action: 'complete',
    actor: human('reviewer_a', 'reviewer'),
    reason: '试图沿用首尝试证据立即完成'
  }), /T80_REVIEW_REQUIRED/);
  assert.deepEqual(execution, retried);

  transitionT80WorkflowExecution(execution, {
    action: 'submit_review',
    actor: owner,
    reason: '第二尝试提交审核'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'approve_review',
    actor: human('reviewer_b', 'reviewer'),
    reason: '第二尝试独立审核通过'
  });
  assert.throws(() => transitionT80WorkflowExecution(execution, {
    action: 'authorize_external',
    actor: human('authorizer_b', 'organization_admin'),
    reason: '试图复用已归档授权编号',
    authorizationId: 'authorization_attempt_1'
  }), /T80_EXTERNAL_AUTHORIZATION_CONFLICT/);
  transitionT80WorkflowExecution(execution, {
    action: 'authorize_external',
    actor: human('authorizer_b', 'organization_admin'),
    reason: '第二尝试新授权',
    authorizationId: 'authorization_attempt_2'
  });
  assert.throws(() => transitionT80WorkflowExecution(execution, {
    action: 'record_receipt',
    actor: owner,
    reason: '试图复用已归档回执编号',
    receiptId: 'receipt_attempt_1'
  }), /T80_RECEIPT_CONFLICT/);
  transitionT80WorkflowExecution(execution, {
    action: 'record_receipt',
    actor: owner,
    reason: '第二尝试新回执',
    receiptId: 'receipt_attempt_2'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'review_receipt',
    actor: human('receipt_reviewer_b', 'reviewer'),
    reason: '第二尝试回执复核'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'complete',
    actor: human('reviewer_b', 'reviewer'),
    reason: '第二尝试完成'
  });
  assert.equal(execution.state.mainStatus, 'completed');
});

test('T80 expired authorization can be renewed without losing history and a timely receipt remains reviewable', (t) => {
  freezeProtectedClock(t);
  const renewal = approvedExecution(
    'invoice_application_review',
    'authorization-renewal'
  );
  transitionT80WorkflowExecution(renewal.execution, {
    action: 'authorize_external',
    actor: human('authorizer_a', 'organization_admin'),
    reason: '首次限时授权',
    authorizationId: 'authorization_expiring',
    now: '2026-07-30T00:00:00.000Z'
  });
  assert.throws(() => transitionT80WorkflowExecution(renewal.execution, {
    action: 'authorize_external',
    actor: human('authorizer_b', 'organization_admin'),
    reason: '有效期内不得替换授权',
    authorizationId: 'authorization_too_early',
    now: '2026-07-30T12:00:00.000Z'
  }), /T80_EXTERNAL_AUTHORIZATION_CONFLICT/);
  transitionT80WorkflowExecution(renewal.execution, {
    action: 'authorize_external',
    actor: human('authorizer_b', 'organization_admin'),
    reason: '授权到期后追加新授权',
    authorizationId: 'authorization_renewed',
    now: '2026-08-01T00:00:00.000Z'
  });
  assert.equal(renewal.execution.state.externalAuthorizationId, 'authorization_renewed');
  assert.equal(renewal.execution.state.authorizationHistory.length, 1);
  assert.equal(
    renewal.execution.state.authorizationHistory[0].externalAuthorizationId,
    'authorization_expiring'
  );
  assert.equal(
    renewal.execution.state.authorizationHistory[0].authorizationStatus,
    'expired'
  );
  assert.equal(
    renewal.execution.state.authorization.authorizedBy.userId,
    'authorizer_b'
  );
  assert.ok(
    renewal.execution.state.evidence.some(
      (item) => item.resourceId === 'authorization_expiring'
    )
  );
  assert.ok(
    renewal.execution.state.evidence.some(
      (item) => item.resourceId === 'authorization_renewed'
    )
  );

  const expiredFailure = approvedExecution(
    'invoice_application_review',
    'authorization-expired-failure'
  );
  transitionT80WorkflowExecution(expiredFailure.execution, {
    action: 'authorize_external',
    actor: human('authorizer_a', 'organization_admin'),
    reason: '将到期授权',
    authorizationId: 'authorization_before_failure',
    now: '2026-07-30T00:00:00.000Z'
  });
  transitionT80WorkflowExecution(expiredFailure.execution, {
    action: 'fail',
    actor: expiredFailure.owner,
    reason: '授权到期后进入人工失败处理',
    now: '2026-08-01T00:00:00.000Z'
  });
  assert.equal(expiredFailure.execution.state.mainStatus, 'paused');
  assert.equal(expiredFailure.execution.state.authorizationStatus, 'expired');
  assert.equal(expiredFailure.execution.state.externalAuthorizationId, null);
  assert.equal(expiredFailure.execution.state.authorizationHistory.length, 1);

  const expiredReceipt = approvedExecution(
    'invoice_application_review',
    'expired-authorization-receipt'
  );
  transitionT80WorkflowExecution(expiredReceipt.execution, {
    action: 'authorize_external',
    actor: human('authorizer_a', 'organization_admin'),
    reason: '将到期的办理授权',
    authorizationId: 'authorization_expired_before_receipt',
    now: '2026-07-30T00:00:00.000Z'
  });
  const beforeExpiredReceipt = structuredClone(expiredReceipt.execution);
  assert.throws(() => transitionT80WorkflowExecution(expiredReceipt.execution, {
    action: 'record_receipt',
    actor: expiredReceipt.owner,
    reason: '授权到期后不得补写办理回执',
    receiptId: 'receipt_after_authorization_expired',
    now: '2026-08-01T00:00:00.000Z'
  }), /T80_EXTERNAL_AUTHORIZATION_EXPIRED/);
  assert.deepEqual(expiredReceipt.execution, beforeExpiredReceipt);

  const timelyReceipt = approvedExecution(
    'invoice_application_review',
    'timely-receipt-late-review'
  );
  transitionT80WorkflowExecution(timelyReceipt.execution, {
    action: 'authorize_external',
    actor: human('authorizer_a', 'organization_admin'),
    reason: '办理授权',
    authorizationId: 'authorization_for_timely_receipt',
    now: '2026-07-30T00:00:00.000Z'
  });
  transitionT80WorkflowExecution(timelyReceipt.execution, {
    action: 'record_receipt',
    actor: timelyReceipt.owner,
    reason: '授权有效期内完成办理并记录回执',
    receiptId: 'receipt_recorded_while_authorized',
    now: '2026-07-30T12:00:00.000Z'
  });
  assert.equal(
    timelyReceipt.execution.state.receiptAuthorization.authorizationId,
    'authorization_for_timely_receipt'
  );
  transitionT80WorkflowExecution(timelyReceipt.execution, {
    action: 'review_receipt',
    actor: human('receipt_reviewer_a', 'reviewer'),
    reason: '授权到期后复核已按时办理的回执',
    now: '2026-08-02T00:00:00.000Z'
  });
  transitionT80WorkflowExecution(timelyReceipt.execution, {
    action: 'complete',
    actor: human('reviewer_a', 'reviewer'),
    reason: '授权到期后完成已按时办理的证据闭环',
    now: '2026-08-02T01:00:00.000Z'
  });
  assert.equal(timelyReceipt.execution.state.mainStatus, 'completed');
});

test('T80 bookkeeping reopen preserves the irreversible formal write but requires fresh review and receipt', (t) => {
  freezeProtectedClock(t);
  const { execution, owner } = approvedExecution(
    'bookkeeping_review_posting',
    'bookkeeping-reopen'
  );
  transitionT80WorkflowExecution(execution, {
    action: 'record_accounting_service_write',
    actor: accountingService(),
    reason: '首周期正式写账',
    accountingServiceWriteId: 'accounting_write_irreversible'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'record_receipt',
    actor: owner,
    reason: '首周期写账回执',
    receiptId: 'accounting_receipt_cycle_1'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'review_receipt',
    actor: human('receipt_reviewer_a', 'reviewer'),
    reason: '首周期写账回执复核'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'complete',
    actor: human('reviewer_a', 'reviewer'),
    reason: '首周期完成'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'reopen',
    actor: human('reviewer_reopen', 'reviewer'),
    reason: '正式写账后发现新证据'
  });

  assert.equal(execution.state.reviewStatus, 'not_started');
  assert.equal(execution.state.accountingServiceWriteId, 'accounting_write_irreversible');
  assert.equal(
    execution.state.execution.accountingServiceWriteId,
    'accounting_write_irreversible'
  );
  assert.equal(execution.state.execution.executedBy, null);
  assert.equal(execution.state.execution.receiptReviewedBy, null);
  assert.equal(execution.state.receiptId, null);
  const reopened = structuredClone(execution);
  transitionT80WorkflowExecution(execution, {
    action: 'record_accounting_service_write',
    actor: accountingService(),
    reason: '重开后同一正式写账幂等重放',
    accountingServiceWriteId: 'accounting_write_irreversible'
  });
  assert.deepEqual(execution, reopened);
  assert.throws(() => transitionT80WorkflowExecution(execution, {
    action: 'record_accounting_service_write',
    actor: accountingService(),
    reason: '重开后不得替换正式写账事实',
    accountingServiceWriteId: 'accounting_write_replacement'
  }), /T80_ACCOUNTING_SERVICE_WRITE_CONFLICT/);
  assert.deepEqual(execution, reopened);

  transitionT80WorkflowExecution(execution, {
    action: 'submit_review',
    actor: owner,
    reason: '重开周期提交审核'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'approve_review',
    actor: human('reviewer_b', 'reviewer'),
    reason: '重开周期独立审核'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'record_receipt',
    actor: owner,
    reason: '重开周期新回执',
    receiptId: 'accounting_receipt_cycle_2'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'review_receipt',
    actor: human('receipt_reviewer_b', 'reviewer'),
    reason: '重开周期新回执复核'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'complete',
    actor: human('reviewer_b', 'reviewer'),
    reason: '重开周期完成'
  });
  assert.equal(execution.state.mainStatus, 'completed');
  assert.equal(execution.state.accountingServiceWriteId, 'accounting_write_irreversible');
  assert.equal(execution.state.protectedEvidenceCycles.length, 1);
});

test('T80 protected first writes require processing state and completion cannot overwrite terminal evidence', (t) => {
  freezeProtectedClock(t);
  const accounting = approvedExecution('bookkeeping_review_posting', 'paused-accounting');
  transitionT80WorkflowExecution(accounting.execution, {
    action: 'fail',
    actor: accounting.owner,
    reason: '暂停等待人工处理'
  });
  const paused = structuredClone(accounting.execution);
  assert.throws(() => transitionT80WorkflowExecution(accounting.execution, {
    action: 'record_accounting_service_write',
    actor: accountingService(),
    reason: '暂停后试图首次写账',
    accountingServiceWriteId: 'accounting_write_after_pause'
  }), /T80_PROTECTED_ACTION_STATUS_CONFLICT/);
  assert.deepEqual(accounting.execution, paused);

  const authorization = approvedExecution('invoice_application_review', 'terminated-authorization');
  transitionT80WorkflowExecution(authorization.execution, {
    action: 'terminate',
    actor: human('admin_a', 'organization_admin'),
    reason: '终止任务'
  });
  const terminatedAuthorization = structuredClone(authorization.execution);
  assert.throws(() => transitionT80WorkflowExecution(authorization.execution, {
    action: 'authorize_external',
    actor: human('authorizer_a', 'organization_admin'),
    reason: '终止后试图首次授权',
    authorizationId: 'authorization_after_termination'
  }), /T80_PROTECTED_ACTION_STATUS_CONFLICT/);
  assert.deepEqual(authorization.execution, terminatedAuthorization);

  const receipt = approvedExecution('invoice_application_review', 'terminated-receipt');
  transitionT80WorkflowExecution(receipt.execution, {
    action: 'authorize_external',
    actor: human('authorizer_a', 'organization_admin'),
    reason: '终止前授权',
    authorizationId: 'authorization_before_termination'
  });
  transitionT80WorkflowExecution(receipt.execution, {
    action: 'terminate',
    actor: human('admin_a', 'organization_admin'),
    reason: '终止任务'
  });
  const terminatedReceipt = structuredClone(receipt.execution);
  assert.throws(() => transitionT80WorkflowExecution(receipt.execution, {
    action: 'record_receipt',
    actor: receipt.owner,
    reason: '终止后试图首次记录回执',
    receiptId: 'receipt_after_termination'
  }), /T80_PROTECTED_ACTION_STATUS_CONFLICT/);
  assert.deepEqual(receipt.execution, terminatedReceipt);

  const receiptReview = approvedExecution('invoice_application_review', 'terminated-receipt-review');
  transitionT80WorkflowExecution(receiptReview.execution, {
    action: 'authorize_external',
    actor: human('authorizer_a', 'organization_admin'),
    reason: '终止前授权',
    authorizationId: 'authorization_for_review'
  });
  transitionT80WorkflowExecution(receiptReview.execution, {
    action: 'record_receipt',
    actor: receiptReview.owner,
    reason: '终止前记录回执',
    receiptId: 'receipt_before_termination'
  });
  transitionT80WorkflowExecution(receiptReview.execution, {
    action: 'terminate',
    actor: human('admin_a', 'organization_admin'),
    reason: '终止任务'
  });
  const terminatedReview = structuredClone(receiptReview.execution);
  assert.throws(() => transitionT80WorkflowExecution(receiptReview.execution, {
    action: 'review_receipt',
    actor: human('receipt_reviewer_a', 'reviewer'),
    reason: '终止后试图首次复核回执'
  }), /T80_PROTECTED_ACTION_STATUS_CONFLICT/);
  assert.deepEqual(receiptReview.execution, terminatedReview);

  const completion = approvedExecution('invoice_application_review', 'completed');
  transitionT80WorkflowExecution(completion.execution, {
    action: 'authorize_external',
    actor: human('authorizer_a', 'organization_admin'),
    reason: '完成前授权',
    authorizationId: 'authorization_for_completion'
  });
  transitionT80WorkflowExecution(completion.execution, {
    action: 'record_receipt',
    actor: completion.owner,
    reason: '完成前记录回执',
    receiptId: 'receipt_for_completion'
  });
  transitionT80WorkflowExecution(completion.execution, {
    action: 'review_receipt',
    actor: human('receipt_reviewer_a', 'reviewer'),
    reason: '完成前复核回执'
  });
  transitionT80WorkflowExecution(completion.execution, {
    action: 'complete',
    actor: human('reviewer_a', 'reviewer'),
    reason: '首次完成'
  });
  const completed = structuredClone(completion.execution);
  transitionT80WorkflowExecution(completion.execution, {
    action: 'authorize_external',
    actor: human('authorizer_a', 'organization_admin'),
    reason: '完成后相同授权网络重放',
    authorizationId: 'authorization_for_completion'
  });
  transitionT80WorkflowExecution(completion.execution, {
    action: 'record_receipt',
    actor: completion.owner,
    reason: '完成后相同回执网络重放',
    receiptId: 'receipt_for_completion'
  });
  transitionT80WorkflowExecution(completion.execution, {
    action: 'review_receipt',
    actor: human('receipt_reviewer_a', 'reviewer'),
    reason: '完成后相同复核网络重放'
  });
  assert.deepEqual(completion.execution, completed);
  assert.throws(() => transitionT80WorkflowExecution(completion.execution, {
    action: 'authorize_external',
    actor: human('authorizer_a', 'organization_admin'),
    reason: '完成后试图替换授权',
    authorizationId: 'authorization_after_completion'
  }), /T80_EXTERNAL_AUTHORIZATION_CONFLICT/);
  assert.throws(() => transitionT80WorkflowExecution(completion.execution, {
    action: 'record_receipt',
    actor: completion.owner,
    reason: '完成后试图替换回执',
    receiptId: 'receipt_after_completion'
  }), /T80_RECEIPT_CONFLICT/);
  assert.throws(() => transitionT80WorkflowExecution(completion.execution, {
    action: 'review_receipt',
    actor: human('receipt_reviewer_b', 'reviewer'),
    reason: '完成后试图替换回执复核人'
  }), /T80_RECEIPT_REVIEW_CONFLICT/);
  assert.deepEqual(completion.execution, completed);
  assert.throws(() => transitionT80WorkflowExecution(completion.execution, {
    action: 'complete',
    actor: human('reviewer_a', 'reviewer'),
    reason: '试图重复完成'
  }), /T80_COMPLETION_STATUS_CONFLICT/);
  assert.deepEqual(completion.execution, completed);

  const terminalAccounting = approvedExecution(
    'bookkeeping_review_posting',
    'terminal-accounting-replay'
  );
  transitionT80WorkflowExecution(terminalAccounting.execution, {
    action: 'record_accounting_service_write',
    actor: accountingService(),
    reason: '终止前首次正式写账',
    accountingServiceWriteId: 'accounting_write_before_termination'
  });
  transitionT80WorkflowExecution(terminalAccounting.execution, {
    action: 'terminate',
    actor: human('admin_a', 'organization_admin'),
    reason: '正式写账后终止'
  });
  const terminatedAccounting = structuredClone(terminalAccounting.execution);
  transitionT80WorkflowExecution(terminalAccounting.execution, {
    action: 'record_accounting_service_write',
    actor: accountingService(),
    reason: '终态相同正式写账网络重放',
    accountingServiceWriteId: 'accounting_write_before_termination'
  });
  assert.deepEqual(terminalAccounting.execution, terminatedAccounting);
  assert.throws(() => transitionT80WorkflowExecution(terminalAccounting.execution, {
    action: 'record_accounting_service_write',
    actor: accountingService(),
    reason: '终态试图替换正式写账事实',
    accountingServiceWriteId: 'accounting_write_after_termination'
  }), /T80_ACCOUNTING_SERVICE_WRITE_CONFLICT/);
  assert.deepEqual(terminalAccounting.execution, terminatedAccounting);
});

function approvedExecution(workflowId, suffix) {
  const store = {
    organizations: [{ id: 'org_t80_a', status: 'active' }],
    settings: {},
    knowledgeBase: [],
    auditLogs: []
  };
  const context = {
    organizationId: 'org_t80_a',
    actorUserId: 'admin_a',
    roles: ['organization_admin'],
    permissions: ['role.manage', 'audit.read'],
    allowedEnterpriseIds: ['enterprise_a']
  };
  initializeT80TenantConfiguration(store, context.organizationId, context.actorUserId);
  const workflow = STANDARD_WORKFLOW_DEFINITIONS_V1.find((item) => item.id === workflowId);
  const owner = human('operator_a', workflow.responsibilityRoles[0]);
  const execution = createT80WorkflowExecution(store, context, {
    id: `execution_${workflowId}_${suffix}`,
    workflowId,
    agentId: workflow.defaultAgentId,
    enterpriseId: 'enterprise_a',
    idempotencyKey: `${workflowId}:enterprise_a:${suffix}`,
    createdBy: human('creator_a', 'organization_admin')
  });
  TEST_EXECUTION_STORES.set(execution, store);
  transitionT80WorkflowExecution(execution, {
    action: 'assign',
    actor: owner,
    reason: '分配责任人'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'start',
    actor: owner,
    reason: '开始办理'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'submit_review',
    actor: owner,
    reason: '提交独立审核'
  });
  transitionT80WorkflowExecution(execution, {
    action: 'approve_review',
    actor: human('reviewer_a', 'reviewer'),
    reason: '独立审核通过'
  });
  return { execution, owner, store };
}

function freezeProtectedClock(t) {
  t.mock.timers.enable({
    apis: ['Date'],
    now: Date.parse('2026-07-30T00:00:00.000Z')
  });
}

function transitionT80WorkflowExecution(execution, input) {
  if (input?.action === 'record_receipt') {
    seedTrustedReceiptEvidence(execution, input);
  }
  return transitionT80WorkflowExecutionImpl(execution, input);
}

function seedTrustedReceiptEvidence(execution, input) {
  const store = TEST_EXECUTION_STORES.get(execution);
  if (!store) return;
  store.executionEvidenceRecords = Array.isArray(store.executionEvidenceRecords)
    ? store.executionEvidenceRecords
    : [];
  if (store.executionEvidenceRecords.some((item) => item.id === input.receiptId)) return;
  const taskId = execution.taxTaskId || execution.id;
  const timestamp = execution.state.authorization?.authorizedAt
    || input.now
    || execution.updatedAt;
  const businessType = receiptBusinessType(execution.workflowId);
  store.executionEvidenceRecords.push({
    id: input.receiptId,
    organizationId: execution.organizationId,
    enterpriseId: execution.enterpriseId,
    taskId,
    businessType,
    businessId: taskId,
    executionMode: 'manual_external',
    externalSystem: 't80_state_machine_test',
    externalTaskId: `external_${input.receiptId}`,
    evidenceSource: 'manual_attestation',
    manualAttested: true,
    providerVerified: false,
    providerRequestId: '',
    providerResponseHash: '',
    providerCallbackId: '',
    businessResult: 'succeeded',
    legalEffect: true,
    receiptSummary: receiptSummary(execution, businessType, input.receiptId),
    receiptFileRefs: [`oss://t80-test/${input.receiptId}.pdf`],
    operatorUserId: input.actor.userId,
    executedAt: timestamp,
    reviewerUserId: null,
    reviewedAt: null,
    reviewStatus: 'uploaded',
    failureReason: '',
    idempotencyKey: `idempotency_${input.receiptId}`,
    version: 1,
    createdAt: timestamp,
    updatedAt: timestamp
  });
}

function receiptBusinessType(workflowId) {
  if (workflowId === 'invoice_application_review') return 'invoice';
  if (workflowId === 'bookkeeping_review_posting') return 'bookkeeping';
  if (workflowId === 'filing_authorization_receipt') return 'tax_filing';
  if (workflowId === 'customer_acceptance_handover') return 'customer_handover';
  if (workflowId === 'employee_departure_transfer') return 'responsibility_transfer';
  if (workflowId === 'customer_pause_termination_archive') return 'service_archive';
  return workflowId;
}

function receiptSummary(execution, businessType, receiptId) {
  const authorizationId = execution.state.externalAuthorizationId || undefined;
  if (businessType === 'invoice') {
    return {
      invoice_number: `invoice_${receiptId}`,
      invoice_date: '2026-07-30',
      buyer_name: '云帆科技',
      amount_cents: 10000,
      tax_cents: 600,
      authorizationId
    };
  }
  if (businessType === 'bookkeeping') {
    return {
      period: execution.businessPeriod,
      voucher_count: 1,
      ledger_balanced: true,
      closing_record_ref: `closing_${receiptId}`
    };
  }
  if (businessType === 'tax_filing') {
    return {
      declaration_type: '增值税',
      period: execution.businessPeriod,
      acceptance_number: `acceptance_${receiptId}`,
      declared_amount_cents: 10000,
      payment_status: 'paid',
      authorizationId
    };
  }
  if (businessType === 'customer_handover') {
    return {
      handover_record_ref: `handover_${receiptId}`,
      confirmed_parties: '客户与交接负责人'
    };
  }
  if (businessType === 'responsibility_transfer') {
    return {
      responsibility_inventory_ref: `inventory_${receiptId}`,
      outgoing_owner: 'operator_outgoing',
      incoming_owner: 'operator_incoming',
      handover_record_ref: `handover_${receiptId}`
    };
  }
  if (businessType === 'service_archive') {
    return {
      service_decision_ref: `decision_${receiptId}`,
      effective_date: '2026-07-30',
      open_items_ref: `open_items_${receiptId}`,
      archive_record_ref: `archive_${receiptId}`
    };
  }
  return { receipt_type: businessType, authorizationId };
}

function human(userId, role) {
  return { actorType: 'human', userId, role };
}

function accountingService() {
  return {
    actorType: 'service',
    userId: 'accounting-service',
    role: 'accounting_service'
  };
}
