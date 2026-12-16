import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore, normalizeStore, publicStoreForUser } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { handleOnboardingMessage, reviewOnboardingTask } from './onboarding/state-machine.js';
import { orchestrateTaxAIMessage } from './ai/tax-ai-orchestrator.js';
import {
  createOrSyncBusinessObject,
  listBusinessObjectsForContext,
  synchronizeBusinessObjectsForTasks
} from './business-objects/service.js';
import { openFoundationDatabase } from './db/connection.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';

test('all onboarding tax tasks map to customer-visible business objects', () => {
  const store = createOnboardedStore();
  const customerContext = contextFor(store, 'user_customer_yunfan');
  const mapped = synchronizeBusinessObjectsForTasks(store, customerContext);
  assert.equal(mapped.length, 3);
  assert.equal(store.businessObjects.length, 3);
  assert.deepEqual(
    new Set(store.businessObjects.map((item) => item.type)),
    new Set(['invoice', 'tax_filing', 'risk'])
  );
  const customerStore = publicStoreForUser(store, 'user_customer_yunfan');
  assert.equal(customerStore.businessObjects.length, 3);
  assert.equal(customerStore.businessObjectEvents.length, 3);
  assert.ok(customerStore.businessObjects.every((item) => item.sourceTaskId));
  assert.ok(customerStore.businessObjects.every((item) => item.payload.reviewedBy === undefined));
  assert.ok(customerStore.businessObjects.every((item) => item.payload.internalCompletedAt === undefined));
  assert.ok(customerStore.businessObjectEvents.every((item) => item.actorUserId === undefined));
  assert.ok(customerStore.businessObjectEvents.every((item) => item.note === undefined));
  assert.deepEqual(customerStore.approvals, []);
  assert.deepEqual(customerStore.bookkeepingDocuments, []);
  assert.deepEqual(customerStore.bookkeepingOcrResults, []);
  assert.deepEqual(customerStore.voucherDrafts, []);
  assert.deepEqual(customerStore.taxTasks, []);
});

test('TaxAIOrchestrator returns business object and task link for every business intent', async () => {
  const store = createConfirmedStore();
  const customerContext = contextFor(store, 'user_customer_yunfan');
  for (const [message, expectedType] of [
    ['帮我开票', 'invoice'],
    ['查看本月申报', 'tax_filing'],
    ['处理银行流水做账', 'bookkeeping'],
    ['检查税务风险', 'risk']
  ]) {
    const result = await orchestrateTaxAIMessage(store, customerContext, message, () => {
      throw new Error('fallback should not run');
    });
    assert.equal(result.businessObject.type, expectedType);
    assert.equal(result.businessObject.sourceTaskId, result.task.id);
    assert.deepEqual(result.taskLink, {
      taskId: result.task.id,
      businessObjectId: result.businessObject.id
    });
  }
});

test('operator review updates business status and immutable timeline', () => {
  const store = createLegacyOnboardedStore();
  const operatorContext = contextFor(store, 'user_service');
  synchronizeBusinessObjectsForTasks(store, operatorContext);
  const task = store.taxTasks[0];
  reviewOnboardingTask(store, operatorContext, {
    taskId: task.id,
    action: 'save',
    title: task.title,
    summary: '运营已核对资料'
  });
  const reviewing = createOrSyncBusinessObject(store, task, operatorContext);
  assert.equal(reviewing.status, 'reviewing');
  reviewOnboardingTask(store, operatorContext, {
    taskId: task.id,
    action: 'confirm',
    title: task.title,
    summary: task.summary
  });
  const completed = createOrSyncBusinessObject(store, task, operatorContext);
  assert.equal(completed.status, 'completed');
  const timeline = store.businessObjectEvents.filter((item) => item.businessObjectId === completed.id);
  assert.deepEqual(new Set(timeline.map((item) => item.toStatus)), new Set([
    'generated',
    'reviewing',
    'completed'
  ]));
});

test('business objects remain isolated by trusted enterprise scope', () => {
  const store = createOnboardedStore();
  const customerContext = contextFor(store, 'user_customer_yunfan');
  synchronizeBusinessObjectsForTasks(store, customerContext);
  store.businessObjects.push({
    ...store.businessObjects[0],
    id: 'business_object_other',
    organizationId: 'org_other',
    enterpriseId: 'enterprise_other',
    sourceTaskId: 'tax_task_other'
  });
  assert.equal(listBusinessObjectsForContext(store, customerContext).length, 3);
  assert.equal(publicStoreForUser(store, 'user_customer_yunfan').businessObjects.length, 3);
});

test('P6 business objects and events persist through structured SQLite reload', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p6-store-'));
  const databaseFile = path.join(directory, 'p6.sqlite');
  const database = openFoundationDatabase(databaseFile);
  try {
    const repository = new StructuredStoreRepository(database);
    const store = createOnboardedStore();
    synchronizeBusinessObjectsForTasks(store, contextFor(store, 'user_customer_yunfan'));
    repository.saveStore(store, { expectedRevision: 0 });
    const reloaded = normalizeStore(repository.loadStore());
    assert.equal(reloaded.businessObjects.length, 3);
    assert.equal(reloaded.businessObjectEvents.length, 3);
    assert.equal(reloaded.businessCases.length, 3);
    assert.equal(reloaded.businessCaseEvents.length, 3);
    assert.equal(reloaded.businessObjects[0].payload.title.length > 0, true);
    assert.equal(reloaded.businessCases[0].sourceTaskId.length > 0, true);
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function createOnboardedStore() {
  const store = createInitialStore();
  const context = contextFor(store, 'user_customer_yunfan');
  handleOnboardingMessage(store, context, '杭州云帆科技有限公司');
  handleOnboardingMessage(store, context, '小规模，主要业务是服务，目前已有代账公司');
  return store;
}

function createConfirmedStore() {
  const store = createInitialStore();
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.sessions[0].workflowState = 'CONFIRMED';
  return store;
}

function createLegacyOnboardedStore() {
  const store = createOnboardedStore();
  makeTasksLegacy(store);
  return store;
}

function makeTasksLegacy(store) {
  const taskIds = new Set(store.taxTasks.map((task) => task.id));
  for (const task of store.taxTasks) {
    delete task.configurationSnapshot;
    delete task.t80Execution;
  }
  store.t80WorkflowExecutions = (store.t80WorkflowExecutions || [])
    .filter((execution) => !taskIds.has(execution.taxTaskId));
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
