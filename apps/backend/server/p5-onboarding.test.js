import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openFoundationDatabase } from './db/connection.js';
import { createInitialStore, normalizeStore } from './logic.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import {
  getEnterpriseOnboarding,
  handleOnboardingMessage,
  ONBOARDING_STATES,
  reviewOnboardingTask,
  transitionOnboardingTask
} from './onboarding/state-machine.js';
import { PERMISSIONS } from './security/access-context.js';
import {
  detectTaxIntent,
  orchestrateTaxAIMessage
} from './ai/tax-ai-orchestrator.js';

test('first enterprise login completes AI modeling and creates three operator tasks', () => {
  const store = createInitialStore();
  const customerContext = contextFor(store, 'user_customer_yunfan');
  assert.equal(getEnterpriseOnboarding(store, customerContext).state, ONBOARDING_STATES.INIT);

  const company = handleOnboardingMessage(store, customerContext, '杭州云帆科技有限公司');
  assert.equal(company.onboarding.state, ONBOARDING_STATES.ASK_PROFILE);
  assert.match(company.response, /企业类型/);
  assert.equal(store.users.find((item) => item.id === 'user_customer_yunfan').company, '杭州云帆科技有限公司');
  assert.equal(store.sessions[0].customer.company, '杭州云帆科技有限公司');

  const profile = handleOnboardingMessage(
    store,
    customerContext,
    '小规模，主要业务是服务，目前已有代账公司'
  );
  assert.equal(profile.onboarding.state, ONBOARDING_STATES.WAIT_OPERATOR);
  assert.equal(store.taxTasks.length, 3);
  assert.deepEqual(new Set(store.taxTasks.map((item) => item.type)), new Set(['invoice', 'tax', 'risk']));
  assert.equal(store.domainEvents.filter((item) => item.type === 'NEW_ENTERPRISE_CREATED_EVENT').length, 1);
  assert.equal(store.enterprises[0].enterpriseType, '小规模纳税人');
  assert.equal(store.enterprises[0].industry, '服务');
  assert.equal(store.enterprises[0].hasAgent, true);
  assert.equal(store.businessExecutionAttempts.length, 0);
});

test('onboarding task generation is idempotent and waits for operator confirmation', () => {
  const store = createInitialStore();
  const context = contextFor(store, 'user_customer_yunfan');
  handleOnboardingMessage(store, context, '杭州云帆科技有限公司');
  handleOnboardingMessage(store, context, '一般纳税人，主要从事贸易，没有代账公司');
  const response = handleOnboardingMessage(store, context, '请重新生成');
  assert.equal(response.onboarding.state, ONBOARDING_STATES.WAIT_OPERATOR);
  assert.equal(store.taxTasks.length, 3);
  assert.equal(store.enterprises[0].onboardingStatus, ONBOARDING_STATES.WAIT_OPERATOR);
});

test('operator can edit and confirm tasks before enterprise becomes confirmed', () => {
  const store = createLegacyInitializedStore();
  const operatorContext = contextFor(store, 'user_service');
  const first = store.taxTasks[0];
  const saved = reviewOnboardingTask(store, operatorContext, {
    taskId: first.id,
    action: 'save',
    title: '修订后的初始化任务',
    summary: '由运营人员核对后保存'
  });
  assert.equal(saved.task.status, 'processing');
  assert.equal(saved.task.title, '修订后的初始化任务');

  for (const task of store.taxTasks) {
    reviewOnboardingTask(store, operatorContext, {
      taskId: task.id,
      action: 'confirm',
      title: task.title,
      summary: task.summary
    });
  }
  assert.equal(store.enterprises[0].onboardingStatus, ONBOARDING_STATES.CONFIRMED);
  assert.ok(store.taxTasks.every((item) => item.status === 'done'));
  assert.match(store.sessions[0].messages.at(-1).content, /初始化完成/);
});

test('operator cannot review a tax task outside the trusted enterprise scope', () => {
  const store = createInitializedStore();
  store.organizations.push({
    id: 'org_other',
    name: '其他组织',
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  store.enterprises.push({
    id: 'enterprise_other',
    organizationId: 'org_other',
    name: '其他企业',
    taxpayerIdentifier: '91330000OTHER00001',
    status: 'active',
    onboardingStatus: 'WAIT_OPERATOR',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  const operatorContext = contextFor(store, 'user_service');
  const task = { ...store.taxTasks[0], id: 'tax_task_other', organizationId: 'org_other', enterpriseId: 'enterprise_other' };
  store.taxTasks.push(task);
  assert.throws(() => reviewOnboardingTask(store, operatorContext, {
    taskId: task.id,
    action: 'confirm'
  }), /TAX_TASK_NOT_FOUND/);
});

test('operator can run preparation actions but cannot perform review authorization', () => {
  const store = createLegacyInitializedStore();
  const operatorContext = executionOnlyContext(contextFor(store, 'user_service'));
  const task = store.taxTasks.find((item) => item.type === 'invoice');

  const assigned = transitionOnboardingTask(store, operatorContext, {
    taskId: task.id,
    action: 'assign'
  });
  assert.equal(assigned.task.status, 'assigned');
  assert.equal(assigned.task.assignedAgentId, 'invoice-agent');

  const executing = transitionOnboardingTask(store, operatorContext, {
    taskId: task.id,
    action: 'execute'
  });
  assert.equal(executing.task.status, 'processing');

  const drafted = transitionOnboardingTask(store, operatorContext, {
    taskId: task.id,
    action: 'draft'
  });
  assert.equal(drafted.task.status, 'draft');

  assert.throws(() => transitionOnboardingTask(store, operatorContext, {
    taskId: task.id,
    action: 'authorize'
  }), /PERMISSION_DENIED/);
  assert.equal(store.auditLogs.some((item) => item.action === 'onboarding:task_drafted'), true);
});

test('high-risk tax task must be authorized before sandbox submission', () => {
  const store = createLegacyInitializedStore();
  const operatorContext = executionOnlyContext(contextFor(store, 'user_service'));
  const adminContext = contextFor(store, 'user_admin');
  const task = store.taxTasks.find((item) => item.type === 'risk');

  transitionOnboardingTask(store, operatorContext, {
    taskId: task.id,
    action: 'draft'
  });
  assert.throws(() => transitionOnboardingTask(store, operatorContext, {
    taskId: task.id,
    action: 'submit'
  }), /TAX_TASK_AUTHORIZATION_REQUIRED/);

  const authorized = transitionOnboardingTask(store, adminContext, {
    taskId: task.id,
    action: 'authorize'
  });
  assert.equal(authorized.task.status, 'authorized');

  const submitted = transitionOnboardingTask(store, operatorContext, {
    taskId: task.id,
    action: 'submit'
  });
  assert.equal(submitted.task.status, 'submitted');
  assert.equal(submitted.task.statusLabel, '已提交沙箱');
});

test('TaxAIOrchestrator routes confirmed enterprise requests into operator tasks', async () => {
  const store = createLegacyInitializedStore();
  const operatorContext = contextFor(store, 'user_service');
  for (const task of store.taxTasks) {
    reviewOnboardingTask(store, operatorContext, { taskId: task.id, action: 'confirm' });
  }
  const customerContext = contextFor(store, 'user_customer_yunfan');
  const result = await orchestrateTaxAIMessage(
    store,
    customerContext,
    '帮我开票',
    () => {
      throw new Error('fallback should not run');
    }
  );
  assert.equal(result.intent, 'invoice');
  assert.equal(result.task.type, 'invoice');
  assert.equal(result.task.status, 'created');
  assert.match(result.response, /运营中心审核/);
  assert.equal(store.businessExecutionAttempts.length, 0);
  assert.equal(detectTaxIntent('本月申报情况'), 'tax');
  assert.equal(detectTaxIntent('请处理银行流水做账'), 'bookkeeping');
});

test('P5 onboarding profile and tasks persist through structured SQLite reload', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p5-store-'));
  const databaseFile = path.join(directory, 'p5.sqlite');
  const database = openFoundationDatabase(databaseFile);
  try {
    const repository = new StructuredStoreRepository(database);
    const store = createInitializedStore();
    repository.saveStore(store, { expectedRevision: 0 });
    const reloaded = normalizeStore(repository.loadStore());
    assert.equal(reloaded.enterprises[0].onboardingStatus, ONBOARDING_STATES.WAIT_OPERATOR);
    assert.equal(reloaded.enterprises[0].enterpriseType, '小规模纳税人');
    assert.equal(reloaded.taxTasks.length, 3);
    assert.equal(reloaded.onboardingEvents.length, 5);
    assert.equal(reloaded.domainEvents[0].type, 'NEW_ENTERPRISE_CREATED_EVENT');
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('legacy onboarding review fails closed for T80 tasks without state or version side effects', () => {
  const store = createInitializedStore();
  const operatorContext = contextFor(store, 'user_service');
  const task = store.taxTasks.find((item) => item.type === 'invoice');
  const before = structuredClone(store);

  assert.throws(
    () => reviewOnboardingTask(store, operatorContext, {
      taskId: task.id,
      action: 'save',
      title: '不得通过旧入口改写',
      summary: 'T80 任务必须走标准工作流状态机'
    }),
    (error) => error?.code === 'T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED'
  );
  assert.deepEqual(store, before);
});

test('legacy onboarding transition fails closed for T80 tasks without state or version side effects', () => {
  const store = createInitializedStore();
  const operatorContext = contextFor(store, 'user_service');
  const task = store.taxTasks.find((item) => item.type === 'invoice');
  const before = structuredClone(store);

  assert.throws(
    () => transitionOnboardingTask(store, operatorContext, {
      taskId: task.id,
      action: 'assign',
      agentId: 'forged-legacy-agent',
      summary: '不得通过旧入口改写'
    }),
    (error) => error?.code === 'T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED'
  );
  assert.deepEqual(store, before);
});

function createInitializedStore() {
  const store = createInitialStore();
  const context = contextFor(store, 'user_customer_yunfan');
  handleOnboardingMessage(store, context, '杭州云帆科技有限公司');
  handleOnboardingMessage(store, context, '小规模，主要业务是服务，目前已有代账公司');
  return store;
}

function createLegacyInitializedStore() {
  const store = createInitializedStore();
  const taskIds = new Set(store.taxTasks.map((task) => task.id));
  for (const task of store.taxTasks) {
    delete task.configurationSnapshot;
    delete task.t80Execution;
  }
  store.t80WorkflowExecutions = (store.t80WorkflowExecutions || [])
    .filter((execution) => !taskIds.has(execution.taxTaskId));
  return store;
}

function contextFor(store, userId) {
  const actor = store.users.find((item) => item.id === userId);
  const context = buildTrustedAccessContext(store, actor, store.sessions[0].id);
  return {
    ...context,
    enterpriseId: store.sessions[0].enterpriseId,
    requestId: `test-${userId}`,
    ipAddress: '127.0.0.1',
    userAgent: 'node-test'
  };
}

function executionOnlyContext(context) {
  const reviewPermissions = new Set([
    PERMISSIONS.INVOICE_REVIEW,
    PERMISSIONS.BOOKKEEPING_VOUCHER_REVIEW,
    PERMISSIONS.DECLARATION_REVIEW
  ]);
  return {
    ...context,
    roles: context.roles.filter((role) => role !== 'reviewer'),
    permissions: context.permissions.filter((permission) => !reviewPermissions.has(permission))
  };
}
