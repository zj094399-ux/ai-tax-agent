import test from 'node:test';
import assert from 'node:assert/strict';
import {
  accountingPermissionForRoute,
  approveAccountingVoucherDraft,
  archiveFilingReceipt,
  createAccountingVoucherDraft,
  decideBookkeepingVoucherSuggestion,
  exportAccountingReport,
  generateAccountingFinancialStatements,
  generateAccountingTrialBalance,
  getAccountingAccountBookOverview,
  getAccountingLedger,
  handleAccountingServiceRoute,
  isAccountingServiceRoute,
  listAccountingAccountBooks,
  listAccountingPostingRequests,
  listAccountingVouchers,
  postAccountingVoucher,
  reviewAccountingPostingRequest,
  reviewAccountingVoucherDraft,
  requestAccountingVoucherPosting,
  runFilingPreparationCheck,
  seedAccountingDocument,
  submitAccountingVoucherForReview,
  updateAccountingVoucherDraft
} from './accounting/service.js';
import {
  createBusinessCommand,
  decideApprovalRequest
} from './execution-control/layer.js';
import { PERMISSIONS, ROLE_PERMISSION_GRANTS } from './db/statuses.js';
import {
  attachT80TaskWorkflowExecution,
  transitionT80TaxTaskWorkflow
} from './t80/standard-configuration.js';

test('Accounting Service API exposes business actions instead of frontend fact writes', () => {
  const { store, accountant, reviewer } = fixture();
  const listed = listAccountingAccountBooks(store, accountant);
  const accountBook = listed.accountBooks[0];
  seedAccountingDocument(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: accountBook.accountBookId,
    documentId: 'document_bank_001',
    documentType: 'bank_statement',
    period: '2026-07',
    fileName: '7月银行流水.pdf'
  });
  const created = createAccountingVoucherDraft(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: accountBook.accountBookId,
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: '确认咨询服务收入',
    sourceDocumentIds: ['document_bank_001'],
    idempotencyKey: 'idem_create_draft_001',
    lines: [
      debit('1002', '银行存款', 100000),
      credit('6001', '主营业务收入', 100000)
    ]
  });
  const duplicate = createAccountingVoucherDraft(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: accountBook.accountBookId,
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: '确认咨询服务收入',
    sourceDocumentIds: ['document_bank_001'],
    idempotencyKey: 'idem_create_draft_001',
    lines: [
      debit('1002', '银行存款', 100000),
      credit('6001', '主营业务收入', 100000)
    ]
  });
  const updated = updateAccountingVoucherDraft(store, accountant, {
    voucherDraftId: created.voucherDraft.voucherDraftId,
    version: created.voucherDraft.version,
    summary: '确认7月咨询服务收入',
    lines: created.voucherDraft.lines
  });
  const submitted = submitAccountingVoucherForReview(store, accountant, {
    voucherDraftId: updated.voucherDraft.voucherDraftId,
    version: updated.voucherDraft.version
  });
  const approved = approveAccountingVoucherDraft(store, reviewer, {
    voucherDraftId: submitted.voucherDraft.voucherDraftId,
    version: submitted.voucherDraft.version,
    comment: '复核通过'
  });
  const vouchers = listAccountingVouchers(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: accountBook.accountBookId,
    period: '2026-07'
  });

  assert.equal(accountBook.accountBookId, 'book_enterprise_a');
  assert.equal(duplicate.duplicate, true);
  assert.equal(approved.voucherDraft.status, 'approved');
  assert.equal(vouchers.voucherDrafts.length, 1);
  assert.equal(vouchers.voucherEntries.length, 0);
  assert.equal(store.accountingServiceEvents.some((event) => event.action === 'accounting:voucher_draft_approved'), true);
  assert.equal(store.auditLogs.some((log) => log.action === 'accounting:voucher_draft_approved'), true);
});

test('voucher list projects immutable history and actor-specific allowed actions', () => {
  const { store, accountant, reviewer } = fixture();
  const created = createAccountingVoucherDraft(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_enterprise_a',
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: '待主管复核的服务收入',
    lines: [
      debit('1002', '银行存款', 100000),
      credit('6001', '主营业务收入', 100000)
    ]
  });
  const submitted = submitAccountingVoucherForReview(store, accountant, {
    voucherDraftId: created.voucherDraft.voucherDraftId,
    version: created.voucherDraft.version
  });

  const makerView = listAccountingVouchers(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_enterprise_a',
    period: '2026-07'
  });
  const reviewerView = listAccountingVouchers(store, reviewer, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_enterprise_a',
    period: '2026-07'
  });

  assert.deepEqual(makerView.voucherDrafts[0].allowedActions, []);
  assert.deepEqual(reviewerView.voucherDrafts[0].allowedActions, ['review']);
  assert.equal(makerView.events.some((event) => {
    return event.resourceId === submitted.voucherDraft.voucherDraftId
      && event.action === 'accounting:voucher_submitted_for_review';
  }), true);
});

test('closed accounting period blocks voucher submission without changing the draft', () => {
  const { store, accountant } = fixture();
  const created = createAccountingVoucherDraft(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_enterprise_a',
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: '关闭期间内的服务收入',
    lines: [
      debit('1002', '银行存款', 100000),
      credit('6001', '主营业务收入', 100000)
    ]
  });
  store.accountingPeriods.push({
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_enterprise_a',
    period: '2026-07',
    status: 'closed'
  });

  assert.throws(() => submitAccountingVoucherForReview(store, accountant, {
    voucherDraftId: created.voucherDraft.voucherDraftId,
    version: created.voucherDraft.version
  }), /ACCOUNTING_PERIOD_CLOSED/);
  assert.equal(store.accountingVoucherDrafts[0].status, 'draft');
  assert.equal(store.accountingVoucherDrafts[0].version, 1);
});

test('bookkeeping suggestion adoption atomically creates a pending Accounting review draft', () => {
  const { store, accountant } = fixture();
  const legacy = seedLegacyBookkeepingSuggestion(store);

  const result = decideBookkeepingVoucherSuggestion(store, accountant, {
    voucherDraftId: legacy.id,
    version: legacy.version,
    decision: 'modify',
    comment: '按原始回单调整科目后提交主管复核',
    accountBookId: 'book_enterprise_a',
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: '按原始回单确认咨询服务收入',
    idempotencyKey: 'bookkeeping_review_001',
    patch: {
      summary: '按原始回单确认咨询服务收入',
      debitAccount: '银行存款',
      creditAccount: '主营业务收入',
      amountCents: 98000,
      taxAmountCents: 0,
      occurredAt: '2026-07-06'
    },
    lines: [
      debit('1002', '银行存款', 98000),
      credit('6001', '主营业务收入', 98000)
    ]
  });

  assert.equal(result.reviewDecision, 'modify');
  assert.equal(result.bookkeepingVoucherDraft.status, 'approved');
  assert.equal(result.bookkeepingVoucherDraft.amountCents, 98000);
  assert.equal(result.accountingVoucherDraft.status, 'pending_review');
  assert.equal(result.accountingVoucherDraft.reviewStatus, 'pending_review');
  assert.equal(result.accountingVoucherDraft.summary, '按原始回单确认咨询服务收入');
  assert.equal(store.accountingVoucherEntries.length, 0);
  assert.equal(store.voucherDraftEvents.some((event) => event.action === 'voucher:approved'), true);
  assert.equal(store.accountingServiceEvents.some((event) => event.action === 'accounting:voucher_submitted_for_review'), true);
});

test('bookkeeping suggestion rejection is recorded without creating an Accounting draft', () => {
  const { store, accountant } = fixture();
  const legacy = seedLegacyBookkeepingSuggestion(store);

  const result = decideBookkeepingVoucherSuggestion(store, accountant, {
    voucherDraftId: legacy.id,
    version: legacy.version,
    decision: 'reject',
    comment: '原始资料无法支持该分录'
  });

  assert.equal(result.reviewDecision, 'reject');
  assert.equal(result.bookkeepingVoucherDraft.status, 'rejected');
  assert.equal(result.accountingVoucherDraft, null);
  assert.equal(store.accountingVoucherDrafts.length, 0);
  assert.equal(store.voucherDraftEvents.some((event) => event.action === 'voucher:rejected'), true);
});

test('invalid Accounting lines roll back the bookkeeping review decision', () => {
  const { store, accountant } = fixture();
  const legacy = seedLegacyBookkeepingSuggestion(store);

  assert.throws(() => decideBookkeepingVoucherSuggestion(store, accountant, {
    voucherDraftId: legacy.id,
    version: legacy.version,
    decision: 'adopt',
    comment: '采纳并提交主管复核',
    accountBookId: 'book_enterprise_a',
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: legacy.summary,
    idempotencyKey: 'bookkeeping_review_unbalanced',
    lines: [
      debit('1002', '银行存款', 100000),
      credit('6001', '主营业务收入', 90000)
    ]
  }), /VOUCHER_DRAFT_NOT_BALANCED/);

  assert.equal(store.voucherDrafts[0].status, 'pending_review');
  assert.equal(store.voucherDrafts[0].version, 1);
  assert.equal(store.accountingVoucherDrafts.length, 0);
  assert.equal(store.voucherDraftEvents.length, 0);
});

test('formal voucher posting is blocked until Execution Control approves L3 command', () => {
  const { store, accountant, reviewer, admin } = fixture();
  const accountBookId = 'book_enterprise_a';
  const approved = approvedDraft(store, accountant, reviewer, accountBookId);
  const requested = requestAccountingVoucherPosting(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    idempotencyKey: 'idem_posting_request_001'
  });

  assert.equal(requested.businessCommand.riskLevel, 'L3');
  assert.equal(requested.businessCommand.status, 'pending_approval');
  assert.throws(() => postAccountingVoucher(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    businessCommandId: requested.businessCommand.businessCommandId
  }), /COMMAND_NOT_APPROVED/);

  decideApprovalRequest(store, admin, {
    approvalRequestId: requested.businessCommand.approvalRequestId,
    decision: 'approve',
    reason: '同意正式入账'
  });
  const posted = postAccountingVoucher(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    businessCommandId: requested.businessCommand.businessCommandId
  });

  assert.equal(posted.voucherEntry.status, 'posted');
  assert.equal(posted.ledgerEntries.length, 2);
  assert.equal(posted.executionRecord.writesAccountingFact, true);
  assert.equal(posted.authorizedInstructionLayer.layerType, 'authorized_instruction');
  assert.equal(posted.resultLayer.layerType, 'final_result');
  assert.equal(posted.resultLayer.sourceType, 'accounting_service');
  assert.equal(posted.resultLayer.isFormalResult, true);
  assert.equal(posted.voucherEntry.resultLayers.length, 2);
  assert.equal(store.businessCommands[0].status, 'succeeded');
  assert.throws(() => postAccountingVoucher(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    businessCommandId: requested.businessCommand.businessCommandId,
    actorType: 'agent'
  }), /AGENT_ACCOUNTING_FACT_WRITE_FORBIDDEN/);
});

test('formal voucher posting atomically records the real Accounting Service execution on an approved T80 bookkeeping task', () => {
  const { store, accountant, reviewer, admin } = fixture();
  const linkedTask = approvedT80BookkeepingTask(store, accountant, reviewer);
  const approved = approvedDraft(store, accountant, reviewer, 'book_enterprise_a');
  const requested = requestAccountingVoucherPosting(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    idempotencyKey: 'idem_posting_t80_linked',
    t80TaskId: linkedTask.id,
    t80ExpectedVersion: linkedTask.version
  });
  assert.equal(
    requested.businessCommand.authorizationContext.t80AccountingProvenance.taskId,
    linkedTask.id
  );
  assert.equal(
    requested.businessCommand.authorizationContext.t80AccountingProvenance.workflowExecutionId,
    linkedTask.t80Execution.id
  );
  assert.equal(
    requested.businessCommand.authorizationContext.t80AccountingProvenance.voucherDraftId,
    approved.voucherDraft.voucherDraftId
  );
  assert.equal(
    requested.businessCommand.authorizationContext.t80AccountingProvenance.accountBookId,
    'book_enterprise_a'
  );
  assert.equal(
    requested.businessCommand.authorizationContext.t80AccountingProvenance.businessPeriod,
    '2026-07'
  );
  decideApprovalRequest(store, admin, {
    approvalRequestId: requested.businessCommand.approvalRequestId,
    decision: 'approve',
    reason: '同意正式入账'
  });

  const posted = postAccountingVoucher(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    businessCommandId: requested.businessCommand.businessCommandId,
    serviceIdentity: 'forged-by-request-body'
  });

  assert.equal(
    linkedTask.t80Execution.state.accountingServiceWriteId,
    posted.executionRecord.executionRecordId
  );
  assert.equal(posted.t80Execution.id, linkedTask.t80Execution.id);
  assert.equal(posted.t80Execution.state.businessStage, 'formal_posting');
  assert.equal(store.taxTaskEvents[0].actorUserId, reviewer.actorUserId);
  assert.equal(store.taxTaskEvents[0].action, 'updated');
  assert.equal(
    store.taxTaskEvents[0].before.t80Action,
    'record_accounting_service_write'
  );
  assert.deepEqual(store.taxTaskEvents[0].before.serviceActor, {
    actorType: 'service',
    serviceIdentity: 'accounting-service',
    userId: 'accounting-service',
    role: 'accounting_service'
  });
  assert.deepEqual(
    store.taxTaskEvents[0].after.serviceActor,
    store.taxTaskEvents[0].before.serviceActor
  );
  const workflowAudit = store.auditLogs.find(
    (log) => log.action === 't80:workflow_execution:transitioned'
  );
  assert.equal(workflowAudit.actorUserId, 'accounting-service');
  assert.equal(workflowAudit.details.serviceIdentity, 'accounting-service');
  assert.equal(workflowAudit.details.initiatedByUserId, reviewer.actorUserId);
});

test('successful posting replay rejects tampered command or approval authorization context before duplicate return', () => {
  for (const tamperTarget of ['command_context', 'approval_fingerprint']) {
    const { store, accountant, reviewer, admin } = fixture();
    const linkedTask = approvedT80BookkeepingTask(store, accountant, reviewer);
    const approved = approvedDraft(store, accountant, reviewer, 'book_enterprise_a');
    const requested = requestAccountingVoucherPosting(store, reviewer, {
      voucherDraftId: approved.voucherDraft.voucherDraftId,
      idempotencyKey: `idem_posting_t80_tampered_replay_${tamperTarget}`,
      t80TaskId: linkedTask.id,
      t80ExpectedVersion: linkedTask.version
    });
    decideApprovalRequest(store, admin, {
      approvalRequestId: requested.businessCommand.approvalRequestId,
      decision: 'approve',
      reason: '同意正式入账'
    });
    const posted = postAccountingVoucher(store, reviewer, {
      voucherDraftId: approved.voucherDraft.voucherDraftId,
      businessCommandId: requested.businessCommand.businessCommandId
    });
    assert.equal(posted.duplicate, false);
    const cleanReplay = postAccountingVoucher(store, reviewer, {
      voucherDraftId: approved.voucherDraft.voucherDraftId,
      businessCommandId: requested.businessCommand.businessCommandId
    });
    assert.equal(cleanReplay.duplicate, true);

    const command = store.businessCommands.find(
      (item) => item.businessCommandId === requested.businessCommand.businessCommandId
    );
    const approval = store.approvalRequests.find(
      (item) => item.approvalRequestId === requested.businessCommand.approvalRequestId
    );
    if (tamperTarget === 'command_context') {
      command.authorizationContext.t80AccountingProvenance.taskId = 'task_tampered_after_posting';
    } else {
      approval.authorizationContextFingerprint = '0'.repeat(64);
    }
    const beforeReplay = accountingMutationCounts(store);

    assert.throws(() => postAccountingVoucher(store, reviewer, {
      voucherDraftId: approved.voucherDraft.voucherDraftId,
      businessCommandId: requested.businessCommand.businessCommandId
    }), /COMMAND_AUTHORIZATION_CONTEXT_INTEGRITY_INVALID/);
    assert.deepEqual(accountingMutationCounts(store), beforeReplay);
  }
});

test('formal voucher posting rejects a same-enterprise T80 task substituted after approval', () => {
  const { store, accountant, reviewer, admin } = fixture();
  const intendedTask = approvedT80BookkeepingTask(store, accountant, reviewer);
  const unrelatedTask = approvedT80BookkeepingTask(store, accountant, reviewer);
  const approved = approvedDraft(store, accountant, reviewer, 'book_enterprise_a');
  intendedTask.accountingRef = {
    tenantId: reviewer.organizationId,
    organizationId: reviewer.organizationId,
    enterpriseId: intendedTask.enterpriseId,
    accountBookId: approved.voucherDraft.accountBookId,
    period: approved.voucherDraft.period,
    workflowType: 'bookkeeping',
    resourceType: 'voucher_draft',
    resourceId: approved.voucherDraft.voucherDraftId,
    source: 'accounting_posting_request'
  };
  intendedTask.payload = { ...(intendedTask.payload || {}), accountingRef: intendedTask.accountingRef };
  intendedTask.version += 1;
  const requested = requestAccountingVoucherPosting(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    idempotencyKey: 'idem_posting_t80_same_enterprise_substitution',
    t80TaskId: intendedTask.id,
    t80ExpectedVersion: intendedTask.version
  });
  decideApprovalRequest(store, admin, {
    approvalRequestId: requested.businessCommand.approvalRequestId,
    decision: 'approve',
    reason: '同意正式入账'
  });
  const before = accountingMutationCounts(store);

  assert.throws(() => postAccountingVoucher(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    businessCommandId: requested.businessCommand.businessCommandId,
    t80TaskId: unrelatedTask.id,
    t80ExpectedVersion: unrelatedTask.version
  }), /T80_ACCOUNTING_PROVENANCE_MISMATCH/);

  assert.deepEqual(accountingMutationCounts(store), before);
  assert.equal(intendedTask.t80Execution.state.accountingServiceWriteId, null);
  assert.equal(unrelatedTask.t80Execution.state.accountingServiceWriteId, null);
});

test('request body serviceIdentity cannot link or mutate a T80 task without the explicit task id and CAS version pair', () => {
  const { store, accountant, reviewer, admin } = fixture();
  const linkedTask = approvedT80BookkeepingTask(store, accountant, reviewer);
  const approved = approvedDraft(store, accountant, reviewer, 'book_enterprise_a');
  const requested = requestAccountingVoucherPosting(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    idempotencyKey: 'idem_posting_t80_identity_forgery'
  });
  decideApprovalRequest(store, admin, {
    approvalRequestId: requested.businessCommand.approvalRequestId,
    decision: 'approve',
    reason: '同意正式入账'
  });

  const posted = postAccountingVoucher(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    businessCommandId: requested.businessCommand.businessCommandId,
    serviceIdentity: 'accounting-service',
    accountingServiceWriteId: 'forged-write-id'
  });

  assert.equal(posted.t80Execution, null);
  assert.equal(linkedTask.t80Execution.state.accountingServiceWriteId, null);
  assert.equal(
    store.taxTaskEvents.some((event) => event.actorUserId === 'accounting-service'),
    false
  );
  assert.equal(
    store.auditLogs.some((log) => log.actorUserId === 'accounting-service'),
    false
  );
});

test('an approved posting command without frozen T80 provenance cannot add a task link at post time', () => {
  const { store, accountant, reviewer, admin } = fixture();
  const linkedTask = approvedT80BookkeepingTask(store, accountant, reviewer);
  const approved = approvedDraft(store, accountant, reviewer, 'book_enterprise_a');
  const requested = requestAccountingVoucherPosting(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    idempotencyKey: 'idem_posting_t80_late_link_forbidden'
  });
  decideApprovalRequest(store, admin, {
    approvalRequestId: requested.businessCommand.approvalRequestId,
    decision: 'approve',
    reason: '同意未关联 T80 的传统入账'
  });
  const before = accountingMutationCounts(store);

  assert.throws(() => postAccountingVoucher(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    businessCommandId: requested.businessCommand.businessCommandId,
    t80TaskId: linkedTask.id,
    t80ExpectedVersion: linkedTask.version
  }), /T80_ACCOUNTING_PROVENANCE_REQUIRED/);

  assert.deepEqual(accountingMutationCounts(store), before);
  assert.equal(store.businessCommands[0].status, 'approved');
  assert.equal(linkedTask.t80Execution.state.accountingServiceWriteId, null);
});

test('linked T80 task scope, review, CAS and pair failures are rejected before approval', () => {
  for (const scenario of [
    'cross_enterprise',
    'review_missing',
    'period_mismatch',
    'stale_version',
    'incomplete_link'
  ]) {
    const { store, accountant, reviewer } = fixture();
    const linkedTask = approvedT80BookkeepingTask(store, accountant, reviewer);
    const approved = approvedDraft(store, accountant, reviewer, 'book_enterprise_a');
    if (scenario === 'cross_enterprise') linkedTask.enterpriseId = 'enterprise_b';
    if (scenario === 'review_missing') linkedTask.t80Execution.state.reviewStatus = 'pending';
    if (scenario === 'period_mismatch') linkedTask.t80Execution.businessPeriod = '2026-06';
    const before = accountingMutationCounts(store);

    const linkage = scenario === 'incomplete_link'
      ? { t80TaskId: linkedTask.id }
      : {
          t80TaskId: linkedTask.id,
          t80ExpectedVersion: scenario === 'stale_version'
            ? linkedTask.version - 1
            : linkedTask.version
        };
    assert.throws(() => requestAccountingVoucherPosting(store, reviewer, {
      voucherDraftId: approved.voucherDraft.voucherDraftId,
      idempotencyKey: `idem_posting_t80_preapproval_${scenario}`,
      ...linkage,
    }), scenario === 'cross_enterprise'
      ? /T80_ACCOUNTING_TASK_SCOPE_MISMATCH/
      : scenario === 'review_missing'
        ? /T80_REVIEW_REQUIRED/
        : scenario === 'period_mismatch'
          ? /T80_ACCOUNTING_PROVENANCE_MISMATCH/
          : scenario === 'stale_version'
            ? /T80_WORKFLOW_EXECUTION_VERSION_CONFLICT/
            : /T80_ACCOUNTING_TASK_LINK_INCOMPLETE/);

    assert.deepEqual(accountingMutationCounts(store), before);
    assert.equal(store.businessCommands?.length || 0, 0);
    assert.equal(linkedTask.t80Execution.state.accountingServiceWriteId, null);
  }
});

test('linked T80 task CAS change after approved binding rolls back every formal posting fact', () => {
  const { store, accountant, reviewer, admin } = fixture();
  const linkedTask = approvedT80BookkeepingTask(store, accountant, reviewer);
  const approved = approvedDraft(store, accountant, reviewer, 'book_enterprise_a');
  const requested = requestAccountingVoucherPosting(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    idempotencyKey: 'idem_posting_t80_frozen_cas',
    t80TaskId: linkedTask.id,
    t80ExpectedVersion: linkedTask.version
  });
  decideApprovalRequest(store, admin, {
    approvalRequestId: requested.businessCommand.approvalRequestId,
    decision: 'approve',
    reason: '同意正式入账'
  });
  linkedTask.version += 1;
  const before = accountingMutationCounts(store);

  assert.throws(() => postAccountingVoucher(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    businessCommandId: requested.businessCommand.businessCommandId
  }), /T80_WORKFLOW_EXECUTION_VERSION_CONFLICT/);

  assert.deepEqual(accountingMutationCounts(store), before);
  assert.equal(store.businessCommands[0].status, 'approved');
  assert.equal(linkedTask.t80Execution.state.accountingServiceWriteId, null);
});

test('formal voucher posting rejects rejected approvals and non-L3 commands', () => {
  const { store, accountant, reviewer, admin } = fixture();
  const accountBookId = 'book_enterprise_a';
  const rejectedDraft = approvedDraft(store, accountant, reviewer, accountBookId);
  const rejectedRequest = requestAccountingVoucherPosting(store, reviewer, {
    voucherDraftId: rejectedDraft.voucherDraft.voucherDraftId,
    idempotencyKey: 'idem_posting_rejected_request'
  });
  decideApprovalRequest(store, admin, {
    approvalRequestId: rejectedRequest.businessCommand.approvalRequestId,
    decision: 'reject',
    reason: '凭证摘要需补充'
  });

  assert.throws(() => postAccountingVoucher(store, reviewer, {
    voucherDraftId: rejectedDraft.voucherDraft.voucherDraftId,
    businessCommandId: rejectedRequest.businessCommand.businessCommandId
  }), /COMMAND_NOT_APPROVED/);

  const nonL3Draft = approvedDraft(store, accountant, reviewer, accountBookId);
  const nonL3Command = createBusinessCommand(store, reviewer, {
    enterpriseId: 'enterprise_a',
    accountBookId,
    operation: 'accounting.voucher_entry.post',
    resourceType: 'voucher_entry',
    resourceId: nonL3Draft.voucherDraft.voucherDraftId,
    riskLevel: 'L2',
    idempotencyKey: 'idem_posting_non_l3_command'
  });

  assert.throws(() => postAccountingVoucher(store, reviewer, {
    voucherDraftId: nonL3Draft.voucherDraft.voucherDraftId,
    businessCommandId: nonL3Command.command.businessCommandId
  }), /ACCOUNTING_POSTING_REQUIRES_L3/);
  assert.equal(store.accountingVoucherEntries.length, 0);
  assert.equal(store.accountingLedgerEntries.length, 0);
});

test('formal posting validates report permission before writing any accounting facts', () => {
  const { store, accountant, reviewer, admin } = fixture();
  const approved = approvedDraft(store, accountant, reviewer, 'book_enterprise_a');
  const requested = requestAccountingVoucherPosting(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    idempotencyKey: 'idem_posting_permission_preflight'
  });
  decideApprovalRequest(store, admin, {
    approvalRequestId: requested.businessCommand.approvalRequestId,
    decision: 'approve',
    reason: '同意正式入账'
  });
  const postOnlyReviewer = {
    ...reviewer,
    actorUserId: 'user_post_only_reviewer',
    permissions: [PERMISSIONS.ACCOUNTING_POST]
  };

  assert.throws(() => postAccountingVoucher(store, postOnlyReviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    businessCommandId: requested.businessCommand.businessCommandId,
    refreshReports: true
  }), /PERMISSION_DENIED/);
  assert.equal(store.accountingVoucherEntries.length, 0);
  assert.equal(store.accountingLedgerEntries.length, 0);
});

test('formal posting rolls back every accounting mutation when report refresh fails', () => {
  const { store, accountant, reviewer, admin } = fixture();
  const approved = approvedDraft(store, accountant, reviewer, 'book_enterprise_a');
  const requested = requestAccountingVoucherPosting(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    idempotencyKey: 'idem_posting_report_failure_rollback'
  });
  decideApprovalRequest(store, admin, {
    approvalRequestId: requested.businessCommand.approvalRequestId,
    decision: 'approve',
    reason: '同意正式入账'
  });
  store.accountingOpeningBalances.push({
    tenantId: 'tenant_a',
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_enterprise_a',
    period: '2026-06',
    accountCode: '1002',
    accountName: '银行存款',
    debitCents: 0.5,
    creditCents: 0
  });
  const before = accountingMutationCounts(store);

  assert.throws(() => postAccountingVoucher(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    businessCommandId: requested.businessCommand.businessCommandId,
    refreshReports: true
  }), /OPENING_DEBIT_CENTS/);
  assert.deepEqual(accountingMutationCounts(store), before);
  assert.equal(store.businessCommands[0].status, 'approved');
});

test('single-person organization administrator can create and confirm a voucher draft', () => {
  const { store, admin } = fixture();
  const created = createAccountingVoucherDraft(store, admin, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_enterprise_a',
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: '管理员创建的凭证草稿',
    lines: [
      debit('1002', '银行存款', 100000),
      credit('6001', '主营业务收入', 100000)
    ]
  });
  const submitted = submitAccountingVoucherForReview(store, admin, {
    voucherDraftId: created.voucherDraft.voucherDraftId,
    version: created.voucherDraft.version
  });

  const approved = approveAccountingVoucherDraft(store, admin, {
    voucherDraftId: submitted.voucherDraft.voucherDraftId,
    version: submitted.voucherDraft.version
  });
  assert.equal(approved.voucherDraft.status, 'approved');
  assert.equal(approved.voucherDraft.reviewedBy, admin.actorUserId);
});

test('voucher draft rejection is immutable and the rejected draft can be edited and resubmitted', () => {
  const { store, accountant, reviewer } = fixture();
  const created = createAccountingVoucherDraft(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_enterprise_a',
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: 'AI 建议的服务收入凭证',
    lines: [
      debit('1002', '银行存款', 100000),
      credit('6001', '主营业务收入', 100000)
    ]
  });
  const submitted = submitAccountingVoucherForReview(store, accountant, {
    voucherDraftId: created.voucherDraft.voucherDraftId,
    version: created.voucherDraft.version
  });
  const rejected = reviewAccountingVoucherDraft(store, reviewer, {
    voucherDraftId: submitted.voucherDraft.voucherDraftId,
    version: submitted.voucherDraft.version,
    decision: 'reject',
    comment: '摘要与原始回单不一致'
  });
  assert.equal(rejected.voucherDraft.status, 'rejected');
  assert.equal(rejected.voucherDraft.reviewStatus, 'rejected');
  assert.equal(rejected.voucherDraft.reviewComment, '摘要与原始回单不一致');

  const revised = updateAccountingVoucherDraft(store, accountant, {
    voucherDraftId: rejected.voucherDraft.voucherDraftId,
    version: rejected.voucherDraft.version,
    summary: '按原始回单修订服务收入',
    lines: [
      debit('1002', '银行存款', 98000),
      credit('6001', '主营业务收入', 98000)
    ]
  });
  const resubmitted = submitAccountingVoucherForReview(store, accountant, {
    voucherDraftId: revised.voucherDraft.voucherDraftId,
    version: revised.voucherDraft.version
  });
  const approved = reviewAccountingVoucherDraft(store, reviewer, {
    voucherDraftId: resubmitted.voucherDraft.voucherDraftId,
    version: resubmitted.voucherDraft.version,
    decision: 'approve',
    comment: '修订后通过'
  });

  assert.equal(approved.voucherDraft.status, 'approved');
  assert.equal(store.accountingServiceEvents.some((event) => event.action === 'accounting:voucher_draft_rejected'), true);
  assert.equal(store.accountingServiceEvents.filter(
    (event) => event.resourceId === created.voucherDraft.voucherDraftId
  ).length >= 6, true);
});

test('posting approval list is scoped, versioned and supports an authorized single-person agency', () => {
  const { store, accountant, reviewer, admin, otherTenantAccountant } = fixture();
  const approved = approvedDraft(store, accountant, reviewer, 'book_enterprise_a');
  const requested = requestAccountingVoucherPosting(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    idempotencyKey: 'posting_review_api_001'
  });
  const listed = listAccountingPostingRequests(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_enterprise_a'
  });
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].approvalRequestId, requested.approvalRequest.approvalRequestId);
  assert.equal(listed.items[0].canPost, false);
  assert.equal(listAccountingPostingRequests(store, otherTenantAccountant, {}).items.length, 0);
  assert.throws(() => reviewAccountingPostingRequest(store, admin, {
    approvalRequestId: requested.approvalRequest.approvalRequestId,
    version: requested.approvalRequest.version + 1,
    decision: 'approve'
  }), /ACCOUNTING_VERSION_CONFLICT/);
  const reviewed = reviewAccountingPostingRequest(store, reviewer, {
    approvalRequestId: requested.approvalRequest.approvalRequestId,
    version: requested.approvalRequest.version,
    decision: 'approve',
    reason: '当前负责人已核对凭证、总账和报表影响并确认入账'
  });
  assert.equal(reviewed.approval.status, 'approved');
  assert.equal(reviewed.command.status, 'approved');
  const approvedList = listAccountingPostingRequests(store, admin, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_enterprise_a'
  });
  assert.equal(approvedList.items[0].canPost, true);
});

test('Accounting Service generates ledger, trial balance, statements, export and filing archive from server facts', () => {
  const { store, accountant, reviewer, admin } = fixture();
  const accountBookId = 'book_enterprise_a';
  const draft = approvedDraft(store, accountant, reviewer, accountBookId);
  const requested = requestAccountingVoucherPosting(store, reviewer, {
    voucherDraftId: draft.voucherDraft.voucherDraftId,
    idempotencyKey: 'idem_reporting_post_001'
  });
  decideApprovalRequest(store, admin, {
    approvalRequestId: requested.businessCommand.approvalRequestId,
    decision: 'approve'
  });
  postAccountingVoucher(store, reviewer, {
    voucherDraftId: draft.voucherDraft.voucherDraftId,
    businessCommandId: requested.businessCommand.businessCommandId
  });

  const ledger = getAccountingLedger(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId,
    period: '2026-07'
  });
  const trial = generateAccountingTrialBalance(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId,
    period: '2026-07'
  });
  const statements = generateAccountingFinancialStatements(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId,
    period: '2026-07'
  });
  const exported = exportAccountingReport(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId,
    period: '2026-07',
    format: 'json'
  });
  const filing = runFilingPreparationCheck(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId,
    period: '2026-07',
    filingType: 'vat'
  });
  const receipt = archiveFilingReceipt(store, reviewer, {
    filingPreparationId: filing.filingPreparation.filingPreparationId,
    attachmentId: 'attachment_receipt_001'
  });
  const overview = getAccountingAccountBookOverview(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId,
    period: '2026-07'
  });

  assert.equal(ledger.generalLedger.length, 2);
  assert.equal(trial.trialBalance.balanced, true);
  assert.equal(statements.statements.length, 3);
  assert.equal(exported.export.recordCount, 3);
  assert.equal(filing.ready, true);
  assert.equal(receipt.filingPreparation.status, 'receipt_archived');
  assert.equal(overview.counts.voucherEntries, 1);
  assert.equal(overview.counts.financialStatements, 3);
});

test('Accounting Service enforces tenant, accountBook and role boundaries', () => {
  const { store, accountant, customer, otherTenantAccountant } = fixture();
  const accountBookId = 'book_enterprise_a';
  assert.throws(() => listAccountingAccountBooks(store, customer), /PERMISSION_DENIED/);
  assert.throws(() => createAccountingVoucherDraft(store, accountant, {
    enterpriseId: 'enterprise_b',
    accountBookId: 'book_enterprise_b',
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: '跨租户凭证',
    lines: [
      debit('1002', '银行存款', 10000),
      credit('6001', '主营业务收入', 10000)
    ]
  }), /ENTERPRISE_NOT_FOUND/);
  assert.throws(() => getAccountingAccountBookOverview(store, otherTenantAccountant, {
    enterpriseId: 'enterprise_a',
    accountBookId,
    period: '2026-07'
  }), /ENTERPRISE_NOT_FOUND/);
  assert.throws(() => getAccountingAccountBookOverview(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_missing',
    period: '2026-07'
  }), /ACCOUNT_BOOK_NOT_FOUND/);
});

test('platform system administrator cannot read or mutate Accounting Service facts', () => {
  const { store } = fixture();
  const platformAdmin = context('tenant_a', 'user_platform_admin', ['system_admin'], ['enterprise_a']);

  assert.throws(
    () => listAccountingAccountBooks(store, platformAdmin),
    /PERMISSION_DENIED/
  );
  assert.throws(() => createAccountingVoucherDraft(store, platformAdmin, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_enterprise_a',
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: '平台管理员越权创建凭证',
    lines: [
      debit('1002', '银行存款', 10000),
      credit('6001', '主营业务收入', 10000)
    ]
  }), /PERMISSION_DENIED/);
});

test('Accounting Service route dispatcher covers API surface', () => {
  const { store, accountant } = fixture();
  const protectedRoutes = [
    '/api/accounting/operator-overview',
    '/api/accounting/account-books/list',
    '/api/accounting/account-books/overview',
    '/api/accounting/documents/list',
    '/api/accounting/vouchers/list',
    '/api/accounting/voucher-drafts/create',
    '/api/accounting/voucher-drafts/from-bookkeeping-review',
    '/api/accounting/voucher-drafts/update',
    '/api/accounting/voucher-drafts/submit-review',
    '/api/accounting/voucher-drafts/approve',
    '/api/accounting/voucher-drafts/review',
    '/api/accounting/vouchers/request-posting',
    '/api/accounting/posting-requests/list',
    '/api/accounting/posting-requests/review',
    '/api/accounting/vouchers/post',
    '/api/accounting/subjects/balances',
    '/api/accounting/ledger',
    '/api/accounting/trial-balance/generate',
    '/api/accounting/statements/generate',
    '/api/accounting/reports/export',
    '/api/accounting/filing-preparation/check',
    '/api/accounting/filing-receipts/archive'
  ];
  assert.equal(isAccountingServiceRoute('/api/accounting/account-books/list'), true);
  assert.equal(isAccountingServiceRoute('/api/accounting/operator-overview'), true);
  assert.equal(isAccountingServiceRoute('/api/accounting/vouchers/post'), true);
  assert.equal(isAccountingServiceRoute('/api/accounting/not-found'), false);
  assert.equal(protectedRoutes.every((route) => Boolean(accountingPermissionForRoute(route))), true);
  assert.equal(accountingPermissionForRoute('/api/accounting/not-found'), '');

  const result = handleAccountingServiceRoute('/api/accounting/account-books/list', store, accountant, {});
  assert.equal(result.ok, true);
  assert.equal(result.accountBooks.length, 1);
  const overview = handleAccountingServiceRoute('/api/accounting/operator-overview', store, accountant, {});
  assert.equal(overview.accountBooks.length, 1);
  assert.equal(overview.books.length, 1);
  assert.equal(overview.books[0].accountBook.accountBookId, 'book_enterprise_a');
  assert.ok(Array.isArray(overview.books[0].voucherDrafts));
  assert.ok(Array.isArray(overview.books[0].documents));
  assert.ok(Array.isArray(overview.books[0].postingRequests));
  assert.throws(() => handleAccountingServiceRoute('/api/accounting/not-found', store, accountant, {}), /ACCOUNTING_API_NOT_FOUND/);
});

function approvedDraft(store, accountant, reviewer, accountBookId) {
  const created = createAccountingVoucherDraft(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId,
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: '确认咨询服务收入',
    lines: [
      debit('1002', '银行存款', 100000),
      credit('6001', '主营业务收入', 100000)
    ]
  });
  const submitted = submitAccountingVoucherForReview(store, accountant, {
    voucherDraftId: created.voucherDraft.voucherDraftId,
    version: created.voucherDraft.version
  });
  return approveAccountingVoucherDraft(store, reviewer, {
    voucherDraftId: submitted.voucherDraft.voucherDraftId,
    version: submitted.voucherDraft.version
  });
}

function approvedT80BookkeepingTask(store, accountant, reviewer) {
  const createdAt = '2026-07-30T08:00:00.000Z';
  const task = {
    id: `task_t80_accounting_${store.taxTasks?.length || 0}`,
    organizationId: accountant.organizationId,
    enterpriseId: 'enterprise_a',
    type: 'bookkeeping',
    title: '做账审核与正式入账',
    summary: 'T80 Accounting Service 联动测试',
    status: 'created',
    statusLabel: '已登记',
    source: 'accounting_test',
    sourceMessage: '',
    createdBy: accountant.actorUserId,
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey: `t80:accounting:${store.taxTasks?.length || 0}`,
    version: 1,
    createdAt,
    updatedAt: createdAt
  };
  attachT80TaskWorkflowExecution(store, accountant, task, {
    workflowId: 'bookkeeping_review_posting',
    agentId: 'bookkeeping-agent',
    businessPeriod: '2026-07',
    now: createdAt
  });
  store.taxTasks = Array.isArray(store.taxTasks) ? store.taxTasks : [];
  store.taxTasks.push(task);
  for (const [index, action] of ['assign', 'start', 'submit_review'].entries()) {
    transitionT80TaxTaskWorkflow(store, accountant, {
      taskId: task.id,
      expectedVersion: task.version,
      action,
      actorRole: 'accounting_operator',
      reason: `T80 做账流程 ${action}`,
      now: `2026-07-30T08:0${index + 1}:00.000Z`
    });
  }
  transitionT80TaxTaskWorkflow(store, reviewer, {
    taskId: task.id,
    expectedVersion: task.version,
    action: 'approve_review',
    actorRole: 'reviewer',
    reason: '独立审核通过',
    now: '2026-07-30T08:04:00.000Z'
  });
  return task;
}

function fixture() {
  const store = {
    organizations: [
      { id: 'tenant_a', status: 'active' },
      { id: 'tenant_b', status: 'active' }
    ],
    enterprises: [
      { id: 'enterprise_a', organizationId: 'tenant_a', status: 'active', name: '云帆科技' },
      { id: 'enterprise_b', organizationId: 'tenant_b', status: 'active', name: '其他企业' }
    ],
    auditLogs: []
  };
  return {
    store,
    accountant: context('tenant_a', 'user_accountant', ['finance_operator'], ['enterprise_a']),
    reviewer: context('tenant_a', 'user_reviewer', ['reviewer'], ['enterprise_a']),
    admin: context('tenant_a', 'user_admin', ['organization_admin'], ['enterprise_a']),
    customer: context('tenant_a', 'user_customer', ['enterprise_user'], ['enterprise_a']),
    otherTenantAccountant: context('tenant_b', 'user_other', ['finance_operator'], ['enterprise_b'])
  };
}

function seedLegacyBookkeepingSuggestion(store) {
  store.bookkeepingDocuments = [{
    id: 'bookkeeping_document_001',
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a',
    attachmentId: 'attachment_001',
    fileName: '7月银行回单.pdf',
    status: 'voucher_generated',
    createdAt: '2026-07-06T00:00:00.000Z',
    updatedAt: '2026-07-06T00:00:00.000Z'
  }];
  store.bookkeepingOcrResults = [];
  store.voucherDraftEvents = [];
  store.voucherDrafts = [{
    id: 'legacy_voucher_001',
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a',
    documentId: 'bookkeeping_document_001',
    ocrResultId: 'ocr_001',
    status: 'pending_review',
    title: '银行流水凭证草稿',
    summary: '根据银行回单确认咨询服务收入',
    debitAccount: '银行存款',
    creditAccount: '主营业务收入',
    amountCents: 100000,
    taxAmountCents: 0,
    occurredAt: '2026-07-06',
    version: 1,
    createdBy: 'bookkeeping_agent',
    createdAt: '2026-07-06T00:00:00.000Z',
    updatedAt: '2026-07-06T00:00:00.000Z'
  }];
  return store.voucherDrafts[0];
}

function context(organizationId, actorUserId, roles, allowedEnterpriseIds) {
  return {
    organizationId,
    actorUserId,
    roles,
    permissions: [...new Set(roles.flatMap((role) => ROLE_PERMISSION_GRANTS[role] || []))],
    allowedEnterpriseIds,
    requestId: `${actorUserId}_request`
  };
}

function debit(accountCode, accountName, debitCents) {
  return { accountCode, accountName, debitCents, creditCents: 0 };
}

function credit(accountCode, accountName, creditCents) {
  return { accountCode, accountName, debitCents: 0, creditCents };
}

function accountingMutationCounts(store) {
  return {
    voucherEntries: store.accountingVoucherEntries?.length || 0,
    ledgerEntries: store.accountingLedgerEntries?.length || 0,
    trialBalances: store.accountingTrialBalances?.length || 0,
    statements: store.accountingFinancialStatements?.length || 0,
    executionRecords: store.executionRecords?.length || 0,
    accountingEvents: store.accountingServiceEvents?.length || 0,
    auditLogs: store.auditLogs?.length || 0
  };
}
