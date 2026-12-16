import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore, handleChatMessage } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { upsertPlatformTenant } from './platform/admin.js';
import { registerEntryBusinessCase } from './entry-gateway/index.js';
import {
  handleOnboardingMessage
} from './onboarding/state-machine.js';
import { publishAgentWorkflow } from './agents/workflow-studio.js';
import { orchestrateTaxAIMessage } from './ai/tax-ai-orchestrator.js';
import { transitionT80TaxTaskWorkflow } from './t80/standard-configuration.js';

const NO_RELEASED_KNOWLEDGE = 'no_published_version_manual_handoff_required';

test('T80 tenant defaults are inherited once when platform provisions an organization without a plan', () => {
  const store = createInitialStore();
  const platformContext = contextFor(store, 'user_platform_admin');
  const organizationId = 'org_t80_provisioned';

  const created = upsertPlatformTenant(store, platformContext, {
    organizationId,
    name: 'T80 新机构'
  });
  assert.equal(created.ok, true);
  assert.equal(created.tenant.id, organizationId);
  assert.equal((store.tenantPlanBindings || []).some(
    (item) => item.organizationId === organizationId
  ), false);

  const inherited = store.settings.t80.tenants[organizationId];
  assert.equal(inherited.status, 'inherited');
  assert.equal(inherited.version, 1);
  assert.equal(inherited.initializedBy, platformContext.actorUserId);

  const updated = upsertPlatformTenant(store, platformContext, {
    organizationId,
    name: 'T80 新机构（更新）'
  });
  assert.equal(updated.ok, true);
  assert.equal(store.settings.t80.tenants[organizationId], inherited);
  assert.equal(store.auditLogs.filter((item) => {
    return item.action === 't80:tenant_configuration:inherited'
      && item.organizationId === organizationId;
  }).length, 1);
});

test('T80 entry gateway snapshots use trusted scope and preserve existing task type mappings', () => {
  const cases = [
    {
      businessType: 'invoice',
      text: '我要开票',
      taskType: 'invoice',
      workflowId: 'invoice_application_review',
      agentId: 'invoice-agent'
    },
    {
      businessType: 'tax_filing',
      text: '本月增值税申报',
      taskType: 'tax',
      workflowId: 'filing_authorization_receipt',
      agentId: 'tax-filing-agent'
    },
    {
      businessType: 'bookkeeping',
      text: '请处理银行流水做账',
      taskType: 'tax',
      workflowId: 'bookkeeping_review_posting',
      agentId: 'bookkeeping-agent'
    },
    {
      businessType: 'invoice_verification',
      text: '请查验这张发票',
      taskType: 'invoice_verification',
      workflowId: 'invoice_application_review',
      agentId: 'invoice-agent'
    },
    {
      businessType: 'risk',
      text: '请复核风险',
      taskType: 'risk',
      workflowId: 'exception_resolution_recheck',
      agentId: 'risk-agent'
    }
  ];

  for (const [index, fixture] of cases.entries()) {
    const store = createInitialStore();
    store.knowledgeBase = [];
    const context = contextFor(store, 'user_customer_yunfan');
    const result = registerEntryBusinessCase(store, {
      source: 'enterprise_portal',
      platform: 'enterprise_portal',
      senderId: 'forged-client-actor',
      businessType: fixture.businessType,
      text: fixture.text,
      idempotencyKey: `t80-entry-${index}`
    }, context);

    assert.equal(result.task.organizationId, context.organizationId);
    assert.equal(result.task.enterpriseId, context.enterpriseId);
    assert.equal(result.task.createdBy, context.actorUserId);
    assert.equal(result.task.type, fixture.taskType);
    assert.equal(result.task.configurationSnapshot.workflowId, fixture.workflowId);
    assert.equal(result.task.configurationSnapshot.agentId, fixture.agentId);
    assert.equal(result.task.t80Execution.taxTaskId, result.task.id);
    assert.equal(result.task.t80Execution.workflowId, fixture.workflowId);
    assert.equal(result.task.t80Execution.agentId, fixture.agentId);
    assert.equal(result.task.t80Execution.idempotencyKey, result.task.idempotencyKey);
    assert.match(result.task.t80Execution.idempotencyFingerprint, /^[a-f0-9]{64}$/);
    assert.deepEqual(result.task.configurationSnapshot.knowledgeVersionIds, []);
    assert.equal(
      result.task.configurationSnapshot.knowledgeResolution,
      NO_RELEASED_KNOWLEDGE
    );

    const duplicate = registerEntryBusinessCase(store, {
      source: 'enterprise_portal',
      platform: 'enterprise_portal',
      businessType: fixture.businessType,
      text: fixture.text,
      idempotencyKey: `t80-entry-${index}`
    }, context);
    assert.equal(duplicate.task.id, result.task.id);
    assert.equal(store.taxTasks.length, 1);
  }
});

test('T80 entry gateway rejects the same idempotency key when the trusted business payload changes', () => {
  const store = createInitialStore();
  store.knowledgeBase = [];
  const context = contextFor(store, 'user_customer_yunfan');
  const first = registerEntryBusinessCase(store, {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    businessType: 'invoice',
    text: '申请开具 100 元服务发票',
    idempotencyKey: 't80-entry-payload-conflict'
  }, context);

  assert.throws(() => registerEntryBusinessCase(store, {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    businessType: 'invoice',
    text: '申请开具 999999 元服务发票',
    idempotencyKey: 't80-entry-payload-conflict'
  }, context), /T80_IDEMPOTENCY_KEY_REUSE_CONFLICT/);
  assert.equal(store.taxTasks.length, 1);
  assert.equal(store.taxTasks[0].id, first.task.id);
  assert.equal(store.taxTasks[0].sourceMessage, '申请开具 100 元服务发票');
});

test('T80 entry gateway replays a historical task when the canonical payload still matches', () => {
  const store = createInitialStore();
  store.knowledgeBase = [];
  const context = contextFor(store, 'user_customer_yunfan');
  const input = {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    businessType: 'invoice',
    text: '申请开具 100 元服务发票',
    idempotencyKey: 't80-entry-historical-replay'
  };
  const first = registerEntryBusinessCase(store, input, context);
  delete first.task.payload.entryPayloadFingerprint;
  delete first.task.t80Execution.state.entryPayloadFingerprint;

  const replay = registerEntryBusinessCase(store, input, context);

  assert.equal(replay.task.id, first.task.id);
  assert.equal(replay.businessCase.id, first.businessCase.id);
  assert.equal(store.taxTasks.length, 1);
});

test('T80 entry gateway keeps historical task replay fail-closed when the payload changes', () => {
  const store = createInitialStore();
  store.knowledgeBase = [];
  const context = contextFor(store, 'user_customer_yunfan');
  const first = registerEntryBusinessCase(store, {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    businessType: 'invoice',
    text: '申请开具 100 元服务发票',
    idempotencyKey: 't80-entry-historical-conflict'
  }, context);
  delete first.task.payload.entryPayloadFingerprint;
  delete first.task.t80Execution.state.entryPayloadFingerprint;

  assert.throws(() => registerEntryBusinessCase(store, {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    businessType: 'invoice',
    text: '申请开具 999999 元服务发票',
    idempotencyKey: 't80-entry-historical-conflict'
  }, context), /T80_IDEMPOTENCY_KEY_REUSE_CONFLICT/);
  assert.equal(store.taxTasks.length, 1);
  assert.equal(store.taxTasks[0].id, first.task.id);
});

test('T80 entry gateway treats WeCom platform aliases as one canonical idempotency identity', () => {
  const store = createInitialStore();
  store.knowledgeBase = [];
  const context = contextFor(store, 'user_customer_yunfan');
  const first = registerEntryBusinessCase(store, {
    source: 'wechat_work',
    platform: 'wechat_work',
    groupId: 'wecom-group-canonical',
    businessType: 'invoice',
    text: '申请开具 100 元服务发票',
    idempotencyKey: 't80-entry-wecom-alias'
  }, context);
  const replay = registerEntryBusinessCase(store, {
    source: 'wecom',
    platform: 'wecom',
    groupId: 'wecom-group-canonical',
    businessType: 'invoice',
    text: '申请开具 100 元服务发票',
    idempotencyKey: 't80-entry-wecom-alias'
  }, context);

  assert.equal(replay.task.id, first.task.id);
  assert.equal(replay.businessCase.id, first.businessCase.id);
  assert.equal(store.taxTasks.length, 1);
});

test('T80 entry gateway replay preserves the first business-case receipt snapshot', () => {
  const store = createInitialStore();
  store.knowledgeBase = [];
  const context = contextFor(store, 'user_customer_yunfan');
  const input = {
    source: 'enterprise_portal',
    platform: 'enterprise_portal',
    senderId: 'first-external-sender',
    businessType: 'invoice',
    text: '申请开具 100 元服务发票',
    idempotencyKey: 't80-entry-first-receipt',
    receivedAt: '2026-07-30T01:00:00.000Z'
  };
  const first = registerEntryBusinessCase(store, input, context);
  const firstBusinessCase = structuredClone(first.businessCase);
  const firstBusinessCaseEvents = structuredClone(store.businessCaseEvents);

  const replay = registerEntryBusinessCase(store, {
    ...input,
    senderId: 'later-external-sender',
    receivedAt: '2026-07-30T02:00:00.000Z'
  }, context);

  assert.equal(replay.task.id, first.task.id);
  assert.equal(replay.businessCase.id, first.businessCase.id);
  assert.deepEqual(replay.businessCase, firstBusinessCase);
  assert.deepEqual(store.businessCaseEvents, firstBusinessCaseEvents);
  assert.equal(
    replay.businessCase.payload.entryProtocol.receivedAt,
    '2026-07-30T01:00:00.000Z'
  );
  assert.equal(
    replay.businessCase.payload.entryProtocol.senderId,
    'first-external-sender'
  );
});

test('T80 onboarding initial tasks pin configuration snapshots without treating legacy knowledge as released', () => {
  const store = createInitialStore();
  const context = contextFor(store, 'user_customer_yunfan');

  handleOnboardingMessage(store, context, '杭州云帆科技有限公司');
  handleOnboardingMessage(store, context, '小规模，主要业务是服务，目前已有代账公司');

  const expectations = {
    invoice: ['invoice_application_review', 'invoice-agent'],
    tax: ['filing_authorization_receipt', 'tax-filing-agent'],
    risk: ['exception_resolution_recheck', 'risk-agent']
  };
  assert.equal(store.taxTasks.length, 3);
  for (const task of store.taxTasks) {
    const [workflowId, agentId] = expectations[task.type];
    assert.equal(task.configurationSnapshot.workflowId, workflowId);
    assert.equal(task.configurationSnapshot.agentId, agentId);
    assert.equal(task.t80Execution.taxTaskId, task.id);
    assert.equal(task.t80Execution.workflowId, workflowId);
    assert.equal(task.t80Execution.agentId, agentId);
    assert.deepEqual(task.configurationSnapshot.knowledgeVersionIds, []);
    assert.equal(task.configurationSnapshot.knowledgeResolution, NO_RELEASED_KNOWLEDGE);
  }
});

test('T80 Tax AI task snapshots follow the recognized intent while legacy task types stay unchanged', async () => {
  const cases = [
    ['帮我开票', 'invoice', 'invoice_application_review', 'invoice-agent'],
    ['请处理银行流水做账', 'tax', 'bookkeeping_review_posting', 'bookkeeping-agent'],
    ['本月增值税申报', 'tax', 'filing_authorization_receipt', 'tax-filing-agent'],
    ['检查合规异常', 'risk', 'exception_resolution_recheck', 'risk-agent']
  ];

  for (const [message, taskType, workflowId, agentId] of cases) {
    const store = createConfirmedStore();
    store.knowledgeBase = [];
    const context = contextFor(store, 'user_customer_yunfan');
    const result = await orchestrateTaxAIMessage(
      store,
      context,
      message,
      () => handleChatMessage(store, {
        actorId: context.actorUserId,
        sessionId: context.sessionId,
        message
      }),
      { env: {} }
    );

    assert.equal(result.task.type, taskType);
    assert.equal(result.task.configurationSnapshot.workflowId, workflowId);
    assert.equal(result.task.configurationSnapshot.agentId, agentId);
    assert.equal(result.task.t80Execution.taxTaskId, result.task.id);
    assert.equal(result.task.t80Execution.workflowId, workflowId);
    assert.equal(result.task.t80Execution.agentId, agentId);
    assert.deepEqual(result.task.configurationSnapshot.knowledgeVersionIds, []);
    assert.equal(result.task.configurationSnapshot.knowledgeResolution, NO_RELEASED_KNOWLEDGE);
  }
});

test('T80 Tax AI replays the canonical completed task instead of attaching its execution to a new task', async () => {
  const store = createConfirmedStore();
  store.knowledgeBase = [];
  const context = contextFor(store, 'user_customer_yunfan');
  const message = '请处理银行流水做账';
  const first = await orchestrateTaxAIMessage(
    store,
    context,
    message,
    () => handleChatMessage(store, {
      actorId: context.actorUserId,
      sessionId: context.sessionId,
      message
    }),
    { env: {} }
  );
  const taskCount = store.taxTasks.length;
  first.task.status = 'done';
  const versionBeforeReplay = first.task.version;
  const updatedAtBeforeReplay = first.task.updatedAt;

  const replay = await orchestrateTaxAIMessage(
    store,
    context,
    message,
    () => handleChatMessage(store, {
      actorId: context.actorUserId,
      sessionId: context.sessionId,
      message
    }),
    { env: {} }
  );

  assert.equal(replay.task.id, first.task.id);
  assert.equal(replay.task.t80Execution.taxTaskId, first.task.id);
  assert.equal(replay.task.version, versionBeforeReplay);
  assert.equal(replay.task.updatedAt, updatedAtBeforeReplay);
  assert.equal(store.taxTasks.length, taskCount);
});

test('T80 Tax AI upgrades one legacy replay in place exactly once', async () => {
  const store = createConfirmedStore();
  store.knowledgeBase = [];
  const context = contextFor(store, 'user_customer_yunfan');
  const message = '请处理银行流水做账';
  const first = await orchestrateTaxAIMessage(
    store,
    context,
    message,
    () => handleChatMessage(store, {
      actorId: context.actorUserId,
      sessionId: context.sessionId,
      message
    }),
    { env: {} }
  );
  const legacyTask = first.task;
  delete legacyTask.configurationSnapshot;
  delete legacyTask.t80Execution;
  store.t80WorkflowExecutions = [];
  legacyTask.version = 7;
  legacyTask.updatedAt = '2026-07-29T08:00:00.000Z';

  const upgraded = await orchestrateTaxAIMessage(
    store,
    context,
    message,
    () => handleChatMessage(store, {
      actorId: context.actorUserId,
      sessionId: context.sessionId,
      message
    }),
    { env: {} }
  );

  assert.equal(upgraded.task.id, legacyTask.id);
  assert.equal(upgraded.task.version, 8);
  assert.notEqual(upgraded.task.updatedAt, '2026-07-29T08:00:00.000Z');
  assert.equal(upgraded.task.t80Execution.updatedAt, upgraded.task.updatedAt);
  assert.equal(upgraded.task.t80Execution.taxTaskId, legacyTask.id);
  assert.ok(upgraded.task.configurationSnapshot.workflowVersionId);

  const versionAfterUpgrade = upgraded.task.version;
  const updatedAtAfterUpgrade = upgraded.task.updatedAt;
  const replay = await orchestrateTaxAIMessage(
    store,
    context,
    message,
    () => handleChatMessage(store, {
      actorId: context.actorUserId,
      sessionId: context.sessionId,
      message
    }),
    { env: {} }
  );
  assert.equal(replay.task.id, legacyTask.id);
  assert.equal(replay.task.version, versionAfterUpgrade);
  assert.equal(replay.task.updatedAt, updatedAtAfterUpgrade);
});

test('T80 Tax AI fails closed before model preparation when a persisted task snapshot has an unknown version', async () => {
  const store = createConfirmedStore();
  store.knowledgeBase = [];
  const context = contextFor(store, 'user_customer_yunfan');
  const message = '请处理银行流水做账';
  const first = await orchestrateTaxAIMessage(
    store,
    context,
    message,
    () => handleChatMessage(store, {
      actorId: context.actorUserId,
      sessionId: context.sessionId,
      message
    }),
    { env: {} }
  );
  const unknownSnapshot = {
    ...structuredClone(first.task.configurationSnapshot),
    workflowVersionId: 't80-standard-workflows-v9.9.9',
    knowledgeVersionIds: ['knowledge_version_forged'],
    callQuota: 10,
    supplierBudgetCents: 1000
  };
  first.task.configurationSnapshot = unknownSnapshot;
  first.task.t80Execution.configurationSnapshot = structuredClone(unknownSnapshot);

  let providerCalls = 0;
  await assert.rejects(() => orchestrateTaxAIMessage(
    store,
    context,
    message,
    () => handleChatMessage(store, {
      actorId: context.actorUserId,
      sessionId: context.sessionId,
      message
    }),
    {
      env: {
        MODEL_PROVIDER: 'deepseek',
        DEEPSEEK_API_KEY: 't80-test-only-key',
        DEEPSEEK_BASE_URL: 'https://api.deepseek.com',
        DEEPSEEK_MODEL: 'deepseek-v4-flash'
      },
      fetchImpl: async () => {
        providerCalls += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            choices: [{
              message: {
                content: providerCalls === 1
                  ? '{"intent":"bookkeeping","entities":{}}'
                  : '{"任务类型":"做账","所需资料":[],"风险提示":[],"下一步操作":"提交审批"}'
              }
            }]
          })
        };
      }
    }
  ), /T80_WORKFLOW_VERSION_NOT_SUPPORTED/);
  assert.equal(
    providerCalls,
    0,
    '未知版本的幂等重放必须在任何中央意图或 Agent 模型外呼前失败关闭'
  );
});

test('T80 safe-disabled Agent runtime does not invoke a model without published knowledge and quota', async () => {
  const store = createConfirmedStore();
  store.knowledgeBase = [];
  const context = contextFor(store, 'user_customer_yunfan');
  let providerCalls = 0;
  const result = await orchestrateTaxAIMessage(
    store,
    context,
    '请处理银行流水做账',
    () => handleChatMessage(store, {
      actorId: context.actorUserId,
      sessionId: context.sessionId,
      message: '请处理银行流水做账'
    }),
    {
      env: {
        MODEL_PROVIDER: 'deepseek',
        DEEPSEEK_API_KEY: 't80-test-only-key',
        DEEPSEEK_BASE_URL: 'https://api.deepseek.com',
        DEEPSEEK_MODEL: 'deepseek-v4-flash'
      },
      fetchImpl: async () => {
        providerCalls += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            choices: [{
              message: {
                content: '{"intent":"bookkeeping","entities":{}}'
              }
            }]
          })
        };
      }
    }
  );

  assert.equal(
    result.task.configurationSnapshot.agentReadiness,
    'safely_disabled_pending_published_knowledge'
  );
  assert.equal(result.task.configurationSnapshot.callQuota, 0);
  assert.equal(result.task.requiresHumanReview, true);
  assert.deepEqual(result.task.allowedTools, []);
  assert.equal(
    result.task.t80AgentRuntimeStatus,
    'safely_disabled_pending_published_knowledge'
  );
  assert.equal(
    providerCalls,
    1,
    'central intent classification is a platform routing control; the safe-disabled default Agent must make no additional provider call'
  );
  assert.equal(result.modelDraft, undefined);
});

test('T80 Tax AI keeps human review mandatory when a legacy workflow disables it', async () => {
  const store = createConfirmedStore();
  store.knowledgeBase = [];
  const adminContext = contextFor(store, 'user_admin');
  const published = publishAgentWorkflow(store, adminContext, {
    agentId: 'bookkeeping-agent',
    workflow: { requiresHumanReview: false }
  });
  assert.equal(published.ok, true);
  assert.equal(published.workflow.requiresHumanReview, false);

  const customerContext = contextFor(store, 'user_customer_yunfan');
  const result = await orchestrateTaxAIMessage(
    store,
    customerContext,
    '请处理银行流水做账',
    () => handleChatMessage(store, {
      actorId: customerContext.actorUserId,
      sessionId: customerContext.sessionId,
      message: '请处理银行流水做账'
    }),
    { env: {} }
  );

  assert.equal(result.task.configurationSnapshot.workflowId, 'bookkeeping_review_posting');
  assert.equal(result.task.requiresHumanReview, true);
});

test('T80 real task transition uses trusted actor identity and increments the persisted task CAS version', async () => {
  const store = createConfirmedStore();
  store.knowledgeBase = [];
  const customerContext = contextFor(store, 'user_customer_yunfan');
  const created = await orchestrateTaxAIMessage(
    store,
    customerContext,
    '请处理银行流水做账',
    () => handleChatMessage(store, {
      actorId: customerContext.actorUserId,
      sessionId: customerContext.sessionId,
      message: '请处理银行流水做账'
    }),
    { env: {} }
  );
  const operatorContext = contextFor(store, 'user_service');
  const beforeVersion = created.task.version;

  const assigned = transitionT80TaxTaskWorkflow(store, operatorContext, {
    taskId: created.task.id,
    expectedVersion: beforeVersion,
    action: 'assign',
    actorRole: 'accounting_operator',
    reason: '分配给做账经办人',
    now: '2026-07-30T09:00:00.000Z'
  });

  assert.equal(assigned.task.id, created.task.id);
  assert.equal(assigned.task.version, beforeVersion + 1);
  assert.equal(assigned.execution.state.mainStatus, 'assigned');
  assert.equal(assigned.execution.state.owner.userId, operatorContext.actorUserId);
  assert.equal(assigned.execution.state.owner.role, 'accounting_operator');
  assert.equal(
    store.t80WorkflowExecutions.find((item) => item.id === assigned.execution.id),
    assigned.execution
  );
  assert.throws(() => transitionT80TaxTaskWorkflow(store, operatorContext, {
    taskId: created.task.id,
    expectedVersion: beforeVersion,
    action: 'start',
    actorRole: 'accounting_operator',
    reason: '旧版本并发请求'
  }), /T80_WORKFLOW_EXECUTION_VERSION_CONFLICT/);
  assert.throws(() => transitionT80TaxTaskWorkflow(store, {
    ...operatorContext,
    actorUserId: 'forged-actor'
  }, {
    taskId: created.task.id,
    expectedVersion: assigned.task.version,
    action: 'start',
    actorRole: 'organization_admin',
    reason: '伪造管理员角色'
  }), /T80_WORKFLOW_ACTOR_ROLE_FORBIDDEN/);
});

function createConfirmedStore() {
  const store = createInitialStore();
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  return store;
}

function contextFor(store, userId) {
  const actor = store.users.find((item) => item.id === userId);
  const session = store.sessions[0];
  const context = buildTrustedAccessContext(store, actor, session.id);
  return {
    ...context,
    enterpriseId: session.enterpriseId,
    requestId: `t80-integration-${userId}`,
    ipAddress: '127.0.0.1',
    userAgent: 'node-test'
  };
}
