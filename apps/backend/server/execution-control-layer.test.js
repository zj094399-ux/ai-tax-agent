import test from 'node:test';
import assert from 'node:assert/strict';
import {
  completeExecutionRecord,
  confirmBusinessCommand,
  createAIAction,
  createBusinessCommand,
  createExecutionRecord,
  decideApprovalRequest,
  inferRiskLevel
} from './execution-control/layer.js';

test('L1 AI customer answer can be recorded and executed without approval', () => {
  const { store, accountant } = fixture();
  const aiAction = createAIAction(store, accountant, {
    enterpriseId: 'enterprise_a',
    agentType: 'customer_service',
    actionType: 'customer.answer',
    outputType: 'customer_answer',
    proposedOperation: 'customer.answer',
    confidenceBasisPoints: 9100
  });
  const { command } = createBusinessCommand(store, accountant, {
    enterpriseId: 'enterprise_a',
    operation: 'customer.answer',
    resourceType: 'conversation_message',
    resourceId: 'message_001',
    sourceType: 'ai',
    aiActionId: aiAction.aiActionId,
    idempotencyKey: 'idem_l1_customer_answer'
  });
  const created = createExecutionRecord(store, accountant, {
    businessCommandId: command.businessCommandId,
    actorType: 'agent',
    inputSummary: { answerType: 'faq' }
  });

  assert.equal(aiAction.riskLevel, 'L1');
  assert.equal(command.status, 'executing');
  assert.equal(created.executionRecord.riskLevel, 'L1');
  assert.equal(created.executionRecord.externalApiCalled, false);
  assert.equal(store.approvalRequests.length, 0);
  assert.equal(store.auditLogs.some((log) => log.action === 'execution_control:execution_record_created'), true);
});

test('L2 voucher draft requires human confirmation before execution record', () => {
  const { store, accountant } = fixture();
  const aiAction = createAIAction(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    agentType: 'bookkeeping',
    actionType: 'voucher_draft.generate',
    outputType: 'voucher_draft',
    proposedOperation: 'accounting.voucher_draft.create',
    sourceRefs: [{ resourceType: 'accounting_document', resourceId: 'document_001' }],
    confidenceBasisPoints: 8800
  });
  const { command } = createBusinessCommand(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    operation: 'accounting.voucher_draft.create',
    resourceType: 'voucher_draft',
    resourceId: 'voucher_draft_001',
    sourceType: 'ai',
    aiActionId: aiAction.aiActionId,
    idempotencyKey: 'idem_l2_voucher_draft'
  });

  assert.equal(command.riskLevel, 'L2');
  assert.equal(command.status, 'waiting_confirmation');
  assert.throws(() => createExecutionRecord(store, accountant, {
    businessCommandId: command.businessCommandId,
    inputSummary: {}
  }), /COMMAND_NOT_CONFIRMED/);

  confirmBusinessCommand(store, accountant, { businessCommandId: command.businessCommandId });
  const created = createExecutionRecord(store, accountant, {
    businessCommandId: command.businessCommandId,
    inputSummary: { target: 'voucher draft only' }
  });

  assert.equal(created.executionRecord.writesAccountingFact, false);
  assert.equal(store.approvalRequests.length, 0);
});

test('L3 accounting fact write requires an authorized confirmation before execution and supports one-person agencies', () => {
  const { store, accountant } = fixture();
  const { command } = createBusinessCommand(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    operation: 'accounting.voucher_entry.post',
    resourceType: 'voucher_entry',
    resourceId: 'voucher_entry_001',
    sourceType: 'human',
    idempotencyKey: 'idem_l3_voucher_post'
  });

  assert.equal(command.riskLevel, 'L3');
  assert.equal(command.status, 'pending_approval');
  assert.equal(store.approvalRequests.length, 1);
  assert.throws(() => createExecutionRecord(store, accountant, {
    businessCommandId: command.businessCommandId,
    writesAccountingFact: true,
    inputSummary: {}
  }), /COMMAND_NOT_APPROVED/);
  const decided = decideApprovalRequest(store, accountant, {
    approvalRequestId: command.approvalRequestId,
    decision: 'approve',
    reason: '当前负责人已核对影响范围并确认执行'
  });
  const created = createExecutionRecord(store, accountant, {
    businessCommandId: command.businessCommandId,
    writesAccountingFact: true,
    inputSummary: { voucherEntryId: 'voucher_entry_001' }
  });

  assert.equal(decided.command.status, 'executing');
  assert.equal(created.executionRecord.riskLevel, 'L3');
  assert.equal(created.executionRecord.writesAccountingFact, true);
});

test('L3 approval freezes its authorization context before an authorized confirmer decides', () => {
  const { store, accountant, reviewer } = fixture();
  const { command } = createBusinessCommand(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    operation: 'accounting.voucher_entry.post',
    resourceType: 'voucher_entry',
    resourceId: 'voucher_entry_frozen_context',
    sourceType: 'human',
    idempotencyKey: 'idem_l3_frozen_authorization_context',
    authorizationContext: {
      protectedBinding: {
        taskId: 'task_a',
        executionId: 'execution_a',
        resourceId: 'voucher_draft_a'
      }
    }
  });
  const approval = store.approvalRequests[0];

  assert.equal(command.authorizationContextFingerprint.length, 64);
  assert.equal(
    approval.authorizationContextFingerprint,
    command.authorizationContextFingerprint
  );
  command.authorizationContext.protectedBinding.taskId = 'task_b';

  assert.throws(() => decideApprovalRequest(store, reviewer, {
    approvalRequestId: approval.approvalRequestId,
    decision: 'approve'
  }), /COMMAND_AUTHORIZATION_CONTEXT_INTEGRITY_INVALID/);
  assert.equal(approval.status, 'pending');
  assert.equal(command.status, 'pending_approval');
});

test('L3 authorization-context integrity survives PostgreSQL JSON key reordering', () => {
  const { store, accountant, reviewer } = fixture();
  const { command } = createBusinessCommand(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    operation: 'accounting.voucher_entry.post',
    resourceType: 'voucher_entry',
    resourceId: 'voucher_entry_reordered_context',
    sourceType: 'human',
    idempotencyKey: 'idem_l3_reordered_authorization_context',
    authorizationContext: {
      t80AccountingProvenance: {
        taskId: 'task_a',
        workflowExecutionId: 'execution_a',
        businessPeriod: '2026-07'
      },
      sourceResourceId: 'voucher_draft_a'
    }
  });
  const approval = store.approvalRequests[0];

  command.authorizationContext = {
    sourceResourceId: 'voucher_draft_a',
    t80AccountingProvenance: {
      businessPeriod: '2026-07',
      workflowExecutionId: 'execution_a',
      taskId: 'task_a'
    }
  };

  const result = decideApprovalRequest(store, reviewer, {
    approvalRequestId: approval.approvalRequestId,
    decision: 'approve',
    reason: '模拟 JSONB 重排键顺序后复核通过'
  });
  assert.equal(result.command.status, 'approved');
  assert.equal(result.approval.status, 'approved');
});

test('AI cannot directly execute accounting fact writes or external calls', () => {
  const { store, accountant, reviewer } = fixture();
  const aiAction = createAIAction(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    agentType: 'bookkeeping',
    actionType: 'voucher_entry.suggest_post',
    outputType: 'execution_suggestion',
    proposedOperation: 'accounting.voucher_entry.post',
    confidenceBasisPoints: 7900
  });
  const { command } = createBusinessCommand(store, accountant, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    operation: 'accounting.voucher_entry.post',
    resourceType: 'voucher_entry',
    resourceId: 'voucher_entry_ai_001',
    sourceType: 'ai',
    aiActionId: aiAction.aiActionId,
    idempotencyKey: 'idem_ai_l3_voucher_post'
  });
  decideApprovalRequest(store, reviewer, {
    approvalRequestId: command.approvalRequestId,
    decision: 'approve'
  });

  assert.throws(() => createExecutionRecord(store, reviewer, {
    businessCommandId: command.businessCommandId,
    actorType: 'agent',
    writesAccountingFact: true,
    inputSummary: {}
  }), /AI_DIRECT_EXECUTION_FORBIDDEN/);
});

test('execution control is idempotent and tenant scoped', () => {
  const { store, accountant, otherTenantAccountant } = fixture();
  const first = createBusinessCommand(store, accountant, {
    enterpriseId: 'enterprise_a',
    operation: 'customer.answer',
    resourceType: 'conversation_message',
    resourceId: 'message_002',
    idempotencyKey: 'idem_duplicate_command'
  });
  const second = createBusinessCommand(store, accountant, {
    enterpriseId: 'enterprise_a',
    operation: 'customer.answer',
    resourceType: 'conversation_message',
    resourceId: 'message_002',
    idempotencyKey: 'idem_duplicate_command'
  });

  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.command.businessCommandId, first.command.businessCommandId);
  assert.throws(() => createBusinessCommand(store, otherTenantAccountant, {
    enterpriseId: 'enterprise_a',
    operation: 'customer.answer',
    resourceType: 'conversation_message',
    idempotencyKey: 'idem_cross_tenant'
  }), /ENTERPRISE_NOT_FOUND/);
});

test('risk inference keeps accounting and external execution conservative', () => {
  assert.equal(inferRiskLevel('customer.answer'), 'L1');
  assert.equal(inferRiskLevel('accounting.voucher_draft.create'), 'L2');
  assert.equal(inferRiskLevel('accounting.voucher_entry.post'), 'L3');
  assert.equal(inferRiskLevel('external.invoice.issue'), 'L3');
  assert.equal(inferRiskLevel('filing.submit'), 'L3');
});

test('execution completion updates command and records append-only audit', () => {
  const { store, accountant } = fixture();
  const { command } = createBusinessCommand(store, accountant, {
    enterpriseId: 'enterprise_a',
    operation: 'customer.answer',
    resourceType: 'conversation_message',
    resourceId: 'message_003',
    idempotencyKey: 'idem_complete_l1'
  });
  const { executionRecord } = createExecutionRecord(store, accountant, {
    businessCommandId: command.businessCommandId,
    inputSummary: { source: 'faq' }
  });
  const completed = completeExecutionRecord(store, accountant, {
    executionRecordId: executionRecord.executionRecordId,
    outcome: 'succeeded',
    outputSummary: { delivered: true, token: 'secret-token-should-redact' }
  });

  assert.equal(completed.command.status, 'succeeded');
  assert.equal(completed.executionRecord.status, 'succeeded');
  assert.equal(store.executionControlEvents.some((event) => event.action === 'execution_control:execution_succeeded'), true);
  assert.equal(JSON.stringify(store.auditLogs).includes('secret-token-should-redact'), false);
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
