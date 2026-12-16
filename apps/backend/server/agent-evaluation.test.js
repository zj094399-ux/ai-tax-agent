import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAgentEvaluationMetrics,
  buildAgentPilotReview,
  createAgentRunEvaluation,
  getAgentRunEvaluationForContext,
  listAgentRunEvaluationsForContext
} from './agent-evaluation/service.js';
import { ROLE_PERMISSION_GRANTS } from './db/statuses.js';

test('Agent Evaluation records bookkeeping run value without becoming business fact source', () => {
  const { store, accountant, admin } = fixture();
  const { proposal } = postedBookkeepingRun(store);
  const beforeAccountingFacts = factCounts(store);
  const created = createAgentRunEvaluation(store, admin, {
    workflowProposalId: proposal.workflowProposalId,
    idempotencyKey: 'idem_agent_eval_run_001',
    humanReview: {
      decision: 'adopted',
      reviewerIds: ['user_reviewer'],
      manualEditCount: 0,
      comment: 'AI凭证草稿直接采纳'
    },
    startedAt: '2026-07-07T08:00:00.000Z',
    completedAt: '2026-07-07T08:05:00.000Z'
  });
  const duplicate = createAgentRunEvaluation(store, admin, {
    workflowProposalId: proposal.workflowProposalId,
    idempotencyKey: 'idem_agent_eval_run_001',
    humanReview: { decision: 'modified', manualEditCount: 2 }
  });
  const metrics = buildAgentEvaluationMetrics(store, accountant, {
    enterpriseId: 'enterprise_a',
    agentType: 'bookkeeping',
    period: '2026-07'
  });

  assert.equal(created.duplicate, false);
  assert.equal(created.run.agentType, 'bookkeeping');
  assert.equal(created.run.taskType, 'bookkeeping');
  assert.equal(created.run.outcome, 'adopted');
  assert.equal(created.run.metrics.toolCallCount, 2);
  assert.equal(created.run.metrics.voucherDraftCount, 1);
  assert.equal(created.run.metrics.postedVoucherCount, 1);
  assert.equal(created.run.metrics.ledgerEntryCount, 2);
  assert.equal(created.run.metrics.statementCount, 3);
  assert.equal(created.run.metrics.durationMs, 300000);
  assert.equal(created.run.aiArtifactIds.length >= 2, true);
  assert.equal(created.run.businessCommandId, proposal.postingBusinessCommandId);
  assert.equal(created.run.approvalRequestId, proposal.postingApprovalRequestId);
  assert.equal(created.run.executionRecordId, proposal.postingExecutionRecordId);
  assert.equal(created.run.voucherEntryIds[0], proposal.postedVoucherEntryId);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.run.agentRunId, created.run.agentRunId);
  assert.deepEqual(factCounts(store), beforeAccountingFacts);
  assert.equal(metrics.totals.totalRuns, 1);
  assert.equal(metrics.totals.postedVoucherCount, 1);
  assert.equal(metrics.rates.adoptionRateBasisPoints, 10000);
  assert.equal(metrics.rates.postingSuccessRateBasisPoints, 10000);
  assert.equal(metrics.averages.averageDurationMs, 300000);
  assert.equal(metrics.byAgentType.bookkeeping, 1);
  assert.equal(store.auditLogs.some((log) => log.action === 'agent_evaluation:run_recorded'), true);
});

test('Agent Pilot Review summarizes whether bookkeeping Agent can expand safely', () => {
  const { store, accountant, admin } = fixture();
  const { proposal } = postedBookkeepingRun(store);
  createAgentRunEvaluation(store, admin, {
    workflowProposalId: proposal.workflowProposalId,
    idempotencyKey: 'idem_agent_pilot_review_ready',
    humanReview: {
      decision: 'modified',
      reviewerIds: ['user_reviewer'],
      manualEditCount: 1
    },
    startedAt: '2026-07-07T08:00:00.000Z',
    completedAt: '2026-07-07T08:20:00.000Z'
  });
  const readyReview = buildAgentPilotReview(store, accountant, {
    filters: {
      enterpriseId: 'enterprise_a',
      agentType: 'bookkeeping',
      period: '2026-07'
    },
    thresholds: {
      minimumRunCount: 1,
      minimumAdoptionRateBasisPoints: 8000,
      maximumRejectionRateBasisPoints: 1000,
      maximumHandoffRateBasisPoints: 1000,
      minimumPostingSuccessRateBasisPoints: 9000,
      maximumAverageDurationMs: 30 * 60 * 1000
    }
  });
  const insufficientReview = buildAgentPilotReview(store, accountant, {
    filters: {
      enterpriseId: 'enterprise_a',
      agentType: 'bookkeeping',
      period: '2026-07'
    },
    thresholds: {
      minimumRunCount: 2
    }
  });

  assert.equal(readyReview.decision, 'ready_for_limited_expansion');
  assert.equal(readyReview.criteria.every((item) => item.passed), true);
  assert.equal(readyReview.metrics.rates.adoptionRateBasisPoints, 10000);
  assert.equal(readyReview.metrics.rates.postingSuccessRateBasisPoints, 10000);
  assert.equal(readyReview.metrics.averages.averageManualEditCount, 1);
  assert.match(readyReview.recommendation, /有限范围扩大试点/);
  assert.equal(insufficientReview.decision, 'insufficient_data');
  assert.equal(insufficientReview.failedCriteria.includes('minimum_run_count'), true);
  assert.match(insufficientReview.recommendation, /样本不足/);
});

test('Agent Evaluation is tenant scoped and cannot be used by customers', () => {
  const { store, accountant, admin, customer, otherTenantAccountant } = fixture();
  const { proposal } = postedBookkeepingRun(store);
  const created = createAgentRunEvaluation(store, admin, {
    workflowProposalId: proposal.workflowProposalId,
    idempotencyKey: 'idem_agent_eval_scope',
    humanReview: { decision: 'modified', manualEditCount: 1 }
  });

  assert.equal(listAgentRunEvaluationsForContext(store, accountant, { enterpriseId: 'enterprise_a' }).length, 1);
  assert.equal(getAgentRunEvaluationForContext(store, accountant, created.run.agentRunId).agentRunId, created.run.agentRunId);
  assert.equal(buildAgentEvaluationMetrics(store, otherTenantAccountant).totals.totalRuns, 0);
  assert.throws(() => getAgentRunEvaluationForContext(store, otherTenantAccountant, created.run.agentRunId), /AGENT_RUN_EVALUATION_NOT_FOUND/);
  assert.throws(() => buildAgentEvaluationMetrics(store, customer), /PERMISSION_DENIED/);
  assert.throws(() => createAgentRunEvaluation(store, customer, {
    workflowProposalId: proposal.workflowProposalId,
    idempotencyKey: 'idem_agent_eval_customer_forbidden'
  }), /PERMISSION_DENIED/);
});

function postedBookkeepingRun(store) {
  const proposal = {
    workflowProposalId: 'workflow_proposal_agent_evaluation',
    workflowWorkItemId: 'workflow_item_agent_evaluation',
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    period: '2026-07',
    agentType: 'bookkeeping',
    workflowType: 'bookkeeping',
    status: 'posted',
    artifactId: 'artifact_workflow_summary',
    voucherDraftArtifactId: 'artifact_voucher_draft',
    postingBusinessCommandId: 'business_command_agent_evaluation',
    postingApprovalRequestId: 'approval_request_agent_evaluation',
    postingExecutionRecordId: 'execution_record_agent_evaluation',
    postedVoucherEntryId: 'voucher_entry_agent_evaluation',
    sourceRefs: [
      { resourceType: 'accounting_document', resourceId: 'document_invoice_001' },
      { resourceType: 'invoice_extract', resourceId: 'extract_invoice_001' }
    ],
    createdAt: '2026-07-07T08:00:00.000Z'
  };
  store.agentWorkflowProposals = [proposal];
  store.aiArtifacts = [
    artifact('artifact_workflow_summary', 'workflow_summary', proposal.workflowProposalId),
    artifact('artifact_voucher_draft', 'voucher_draft', proposal.workflowProposalId)
  ];
  store.agentToolCalls = [
    toolCall('tool_call_prepare', 'artifact_workflow_summary'),
    toolCall('tool_call_voucher', 'artifact_voucher_draft')
  ];
  store.businessCommands = [{
    businessCommandId: proposal.postingBusinessCommandId,
    approvalRequestId: proposal.postingApprovalRequestId,
    resourceId: proposal.voucherDraftArtifactId
  }];
  store.approvalRequests = [{ approvalRequestId: proposal.postingApprovalRequestId }];
  store.executionRecords = [{
    executionRecordId: proposal.postingExecutionRecordId,
    businessCommandId: proposal.postingBusinessCommandId,
    status: 'succeeded',
    completedAt: '2026-07-07T08:05:00.000Z'
  }];
  store.accountingVoucherEntries = [{
    voucherEntryId: proposal.postedVoucherEntryId,
    organizationId: proposal.organizationId,
    enterpriseId: proposal.enterpriseId,
    accountBookId: proposal.accountBookId,
    workflowProposalId: proposal.workflowProposalId,
    aiArtifactId: proposal.voucherDraftArtifactId,
    businessCommandId: proposal.postingBusinessCommandId
  }];
  store.accountingLedgerEntries = [
    { ledgerEntryId: 'ledger_debit', voucherEntryId: proposal.postedVoucherEntryId },
    { ledgerEntryId: 'ledger_credit', voucherEntryId: proposal.postedVoucherEntryId }
  ];
  store.accountingFinancialStatements = ['balance_sheet', 'income_statement', 'cash_flow_statement'].map((statementType) => ({
    statementType,
    organizationId: proposal.organizationId,
    enterpriseId: proposal.enterpriseId,
    accountBookId: proposal.accountBookId,
    period: proposal.period
  }));
  return { proposal };
}

function artifact(artifactId, outputType, workflowProposalId) {
  return {
    artifactId,
    outputType,
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    reviewerId: 'user_reviewer',
    outputPayload: { workflowProposalId }
  };
}

function toolCall(toolCallId, artifactId) {
  return {
    toolCallId,
    artifactId,
    organizationId: 'tenant_a',
    enterpriseId: 'enterprise_a',
    payload: { periodId: '2026-07' }
  };
}

function factCounts(store) {
  return {
    voucherEntries: store.accountingVoucherEntries?.length || 0,
    ledgerEntries: store.accountingLedgerEntries?.length || 0,
    trialBalances: store.accountingTrialBalances?.length || 0,
    financialStatements: store.accountingFinancialStatements?.length || 0
  };
}

function fixture() {
  const store = {
    organizations: [
      { id: 'tenant_a', status: 'active' },
      { id: 'tenant_b', status: 'active' }
    ],
    enterprises: [
      { id: 'enterprise_a', organizationId: 'tenant_a', status: 'active' },
      { id: 'enterprise_b', organizationId: 'tenant_b', status: 'active' }
    ],
    accountBooks: [
      {
        tenantId: 'tenant_a',
        organizationId: 'tenant_a',
        enterpriseId: 'enterprise_a',
        accountBookId: 'book_a',
        name: '云帆科技账套',
        accountingStandard: 'small_business_accounting_standard',
        baseCurrency: 'CNY',
        status: 'active',
        currentPeriod: '2026-07'
      }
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
