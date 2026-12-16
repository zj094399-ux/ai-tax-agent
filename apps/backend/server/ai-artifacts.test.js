import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAIArtifact,
  createAIArtifactFromAction,
  getAIArtifactForContext,
  linkAIArtifactToCommand,
  listAIArtifactsForContext,
  reviewAIArtifact
} from './ai-artifacts/store.js';
import {
  createAIAction,
  createBusinessCommand
} from './execution-control/layer.js';

test('AIArtifact records customer answer as L1 suggestion with traceable audit', () => {
  const { store, accountant } = fixture();
  const artifact = createAIArtifact(store, accountant, {
    enterpriseId: 'enterprise_a',
    agentType: 'customer_service',
    outputType: 'customer_answer',
    summary: '客户询问开票资料要求',
    outputPayload: { answer: '请提供购买方名称、税号、金额和开票项目。' },
    confidenceBasisPoints: 9300,
    modelProvider: 'deepseek',
    modelVersion: 'v3',
    promptVersion: 'customer-service-v1'
  });

  assert.equal(artifact.status, 'suggestion');
  assert.equal(artifact.reviewStatus, 'not_required');
  assert.equal(artifact.riskLevel, 'L1');
  assert.equal(artifact.resultLayer.layerType, 'ai_suggestion');
  assert.equal(artifact.resultLayer.isFormalResult, false);
  assert.equal(artifact.resultLayer.provenance.taskId, artifact.taskId);
  assert.equal(store.aiArtifactEvents.length, 1);
  assert.equal(store.auditLogs.some((log) => log.action === 'ai_artifact:created'), true);
});

test('voucher draft artifact is L2 pending confirmation and supports a single-person agency', () => {
  const { store, accountant, reviewer } = fixture();
  const artifact = createAIArtifact(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    agentType: 'bookkeeping',
    outputType: 'voucher_draft',
    title: '7月银行流水凭证草稿',
    sourceRefs: [{ resourceType: 'accounting_document', resourceId: 'document_bank_001' }],
    outputPayload: {
      voucherDraftId: 'voucher_draft_001',
      lines: [
        { accountCode: '1002', debitCents: 100000 },
        { accountCode: '6001', creditCents: 100000 }
      ]
    },
    confidenceBasisPoints: 8600
  });

  assert.equal(artifact.status, 'draft');
  assert.equal(artifact.reviewStatus, 'pending_review');
  assert.equal(artifact.riskLevel, 'L2');
  assert.throws(() => reviewAIArtifact(store, reviewer, {
    artifactId: artifact.artifactId,
    decision: 'approve',
    modifiedOutputPayload: {
      ...artifact.outputPayload,
      reviewerNote: '缺少修改原因'
    }
  }), /REQUIRED_AI_ARTIFACT_MODIFICATION_REASON/);
  assert.equal(artifact.status, 'draft');

  const approved = reviewAIArtifact(store, accountant, {
    artifactId: artifact.artifactId,
    decision: 'approve',
    comment: '凭证草稿可进入人工制证',
    modificationReason: '修正摘要后通过',
    modifiedOutputPayload: {
      ...artifact.outputPayload,
      reviewerNote: '摘要已核对'
    }
  });

  assert.equal(approved.status, 'approved');
  assert.equal(approved.reviewStatus, 'approved');
  assert.equal(approved.reviewerId, 'user_accountant');
  assert.equal(approved.outputPayload.reviewerNote, undefined);
  assert.equal(approved.humanReviewedPayload.reviewerNote, '摘要已核对');
  assert.deepEqual(approved.humanRevision.changedFields, ['reviewerNote']);
  assert.equal(approved.resultLayer.layerType, 'human_review_result');
  assert.equal(approved.resultLayers.at(-1).layerType, 'human_review_result');
});

test('execution suggestion artifact is L3 and can link to BusinessCommand', () => {
  const { store, accountant, reviewer } = fixture();
  const artifact = createAIArtifact(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    agentType: 'review_assistant',
    outputType: 'execution_suggestion',
    status: 'pending_review',
    summary: '建议提交主管复核后正式入账',
    outputPayload: { proposedOperation: 'accounting.voucher_entry.post' },
    confidenceBasisPoints: 7700
  });
  const { command } = createBusinessCommand(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    operation: 'accounting.voucher_entry.post',
    resourceType: 'voucher_entry',
    resourceId: 'voucher_entry_001',
    sourceType: 'ai',
    idempotencyKey: 'idem_artifact_l3_command'
  });
  const linked = linkAIArtifactToCommand(store, reviewer, {
    artifactId: artifact.artifactId,
    businessCommandId: command.businessCommandId,
    approvalRequestId: command.approvalRequestId
  });

  assert.equal(artifact.riskLevel, 'L3');
  assert.equal(artifact.resultLayer.layerType, 'pending_human_confirmation');
  assert.equal(artifact.resultLayer.safeFailure.code, 'EVIDENCE_REQUIRED');
  assert.equal(linked.linkedBusinessCommandId, command.businessCommandId);
  assert.equal(linked.linkedApprovalRequestId, command.approvalRequestId);
  assert.equal(store.aiArtifactEvents.some((event) => event.action === 'ai_artifact:linked_to_command'), true);
});

test('AIArtifact can be created from AIAction and keeps action provenance', () => {
  const { store, accountant } = fixture();
  const aiAction = createAIAction(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    agentType: 'bookkeeping',
    actionType: 'voucher_draft.generate',
    outputType: 'voucher_draft',
    proposedOperation: 'accounting.voucher_draft.create',
    sourceRefs: [{ resourceType: 'accounting_document', resourceId: 'document_002' }],
    confidenceBasisPoints: 8800
  });
  const artifact = createAIArtifactFromAction(store, accountant, aiAction, {
    outputPayload: { voucherDraftId: 'voucher_draft_002' }
  });

  assert.equal(artifact.agentType, 'bookkeeping');
  assert.equal(artifact.outputType, 'voucher_draft');
  assert.equal(artifact.outputPayload.voucherDraftId, 'voucher_draft_002');
  assert.equal(artifact.sourceRefs[0].resourceId, 'document_002');
});

test('AIArtifact list and get enforce tenant and enterprise scope', () => {
  const { store, accountant, otherTenantAccountant } = fixture();
  const artifact = createAIArtifact(store, accountant, {
    enterpriseId: 'enterprise_a',
    agentType: 'risk',
    outputType: 'risk_hint',
    outputPayload: { riskCode: 'invoice_amount_abnormal' },
    confidenceBasisPoints: 8100
  });

  assert.equal(listAIArtifactsForContext(store, accountant, { agentType: 'risk' }).length, 1);
  assert.equal(getAIArtifactForContext(store, accountant, artifact.artifactId).artifactId, artifact.artifactId);
  assert.throws(() => getAIArtifactForContext(store, otherTenantAccountant, artifact.artifactId), /AI_ARTIFACT_NOT_FOUND/);
});

test('AIArtifact rejects invalid status and redacts secrets in audit payload', () => {
  const { store, accountant } = fixture();
  assert.throws(() => createAIArtifact(store, accountant, {
    enterpriseId: 'enterprise_a',
    agentType: 'bookkeeping',
    outputType: 'voucher_draft',
    status: 'completed',
    outputPayload: {}
  }), /INVALID_AI_ARTIFACT_STATUS/);

  createAIArtifact(store, accountant, {
    enterpriseId: 'enterprise_a',
    agentType: 'customer_service',
    outputType: 'customer_answer',
    outputPayload: { token: 'secret-token-value', answer: '已收到' }
  });

  assert.equal(JSON.stringify(store.auditLogs).includes('secret-token-value'), false);
  assert.equal(JSON.stringify(store.aiArtifactEvents).includes('secret-token-value'), false);
});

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
    auditLogs: []
  };
  return {
    store,
    accountant: context('tenant_a', 'user_accountant', ['finance_operator'], ['enterprise_a']),
    reviewer: context('tenant_a', 'user_reviewer', ['reviewer'], ['enterprise_a']),
    otherTenantAccountant: context('tenant_b', 'user_other', ['finance_operator'], ['enterprise_b'])
  };
}

function context(organizationId, actorUserId, roles, allowedEnterpriseIds) {
  return {
    organizationId,
    actorUserId,
    roles,
    permissions: [],
    allowedEnterpriseIds,
    requestId: `${actorUserId}_request`
  };
}
