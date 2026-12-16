import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore, normalizeStore, publicStoreForUser } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { handleOnboardingMessage, reviewOnboardingTask } from './onboarding/state-machine.js';
import { orchestrateTaxAIMessage } from './ai/tax-ai-orchestrator.js';
import { createOrSyncBusinessObject, synchronizeBusinessObjectsForTasks } from './business-objects/service.js';
import {
  BusinessInsightEngine,
  buildEnterpriseInsightMetrics,
  listInsightsForContext
} from './insights/business-insight-engine.js';
import {
  AlertEngine,
  listBusinessAlertsForContext,
  transitionBusinessAlert
} from './insights/alert-engine.js';
import { openFoundationDatabase } from './db/connection.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';

test('every business object receives at least one deterministic insight', () => {
  const store = createOnboardedStore();
  const context = contextFor(store, 'user_customer_yunfan');
  const engine = new BusinessInsightEngine();
  const objects = synchronizeBusinessObjectsForTasks(store, context);
  for (const businessObject of objects) engine.analyze(store, context, { businessObject });
  assert.equal(objects.every((object) => store.businessInsights.some((insight) => {
    return insight.relatedBusinessObjects.includes(object.id);
  })), true);
  assert.equal(listInsightsForContext(store, context).length >= 4, true);
  assert.equal(store.businessInsights.every((item) => item.explanation.length > 0), true);
});

test('AlertEngine triggers invoice decline, filing delay, high risk and operator backlog', () => {
  const store = createOnboardedStore();
  const context = contextFor(store, 'user_customer_yunfan');
  synchronizeBusinessObjectsForTasks(store, context);
  const referenceDate = new Date('2026-06-15T12:00:00.000Z');
  seedInvoiceTrend(store, context, referenceDate);
  const taxObject = store.businessObjects.find((item) => item.type === 'tax_filing');
  taxObject.createdAt = '2026-06-10T00:00:00.000Z';
  taxObject.status = 'generated';
  const riskObject = store.businessObjects.find((item) => item.type === 'risk');
  riskObject.payload.riskLevel = 'high';
  store.taxTasks[0].createdAt = '2026-06-13T00:00:00.000Z';
  store.taxTasks[0].status = 'pending';
  const alerts = new AlertEngine().evaluate(store, context, { referenceDate });
  assert.deepEqual(new Set(alerts.map((item) => item.ruleCode)), new Set([
    'INVOICE_MONTH_OVER_MONTH_DROP',
    'TAX_FILING_DELAYED',
    'HIGH_RISK_REVIEW_REQUIRED',
    'OPERATOR_TASK_BACKLOG'
  ]));
  assert.equal(new AlertEngine().evaluate(store, context, { referenceDate }).length, 4);
  assert.equal(store.businessAlerts.length, 4);
});

test('risk orchestration returns BusinessObject, Insight and critical Alert', async () => {
  const store = createConfirmedStore();
  const context = contextFor(store, 'user_customer_yunfan');
  const result = await orchestrateTaxAIMessage(store, context, '检查高风险税务异常', () => {
    throw new Error('fallback should not run');
  });
  assert.equal(result.businessObject.type, 'risk');
  assert.equal(result.businessObject.payload.riskLevel, 'high');
  assert.equal(result.businessInsight.relatedBusinessObjects.includes(result.businessObject.id), true);
  assert.equal(result.alert.level, 'critical');
  assert.equal(result.alert.relatedId, result.businessObject.id);
});

test('business insights and alerts are enterprise scoped and alerts can be handled by ops', () => {
  const store = createConfirmedStore();
  const customerContext = contextFor(store, 'user_customer_yunfan');
  const object = store.businessObjects[0];
  new BusinessInsightEngine().analyze(store, customerContext, { businessObject: object });
  object.type = 'risk';
  object.payload.riskLevel = 'high';
  const alert = new AlertEngine().evaluate(store, customerContext, { businessObject: object })[0];
  store.businessInsights.push({
    ...store.businessInsights[0],
    id: 'insight_other',
    organizationId: 'org_other',
    enterpriseId: 'enterprise_other'
  });
  store.businessAlerts.push({
    ...alert,
    id: 'alert_other',
    organizationId: 'org_other',
    enterpriseId: 'enterprise_other'
  });
  assert.equal(listInsightsForContext(store, customerContext).some((item) => item.id === 'insight_other'), false);
  assert.equal(listBusinessAlertsForContext(store, customerContext).some((item) => item.id === 'alert_other'), false);
  const operatorContext = contextFor(store, 'user_service');
  const handled = transitionBusinessAlert(store, operatorContext, {
    alertId: alert.id,
    action: 'acknowledged'
  });
  assert.equal(handled.alert.status, 'acknowledged');
  assert.equal(publicStoreForUser(store, 'user_customer_yunfan').businessAlerts.length, 0);
});

test('insight metrics expose counts, rates, changes and daily trend series', () => {
  const store = createConfirmedStore();
  const context = contextFor(store, 'user_customer_yunfan');
  const metrics = buildEnterpriseInsightMetrics(store, context, new Date());
  assert.equal(typeof metrics.monthInvoiceCount, 'number');
  assert.equal(typeof metrics.monthTaxCompletionRate, 'number');
  assert.equal(metrics.trends.invoice.length >= 28, true);
  assert.equal(['low', 'medium', 'high'].includes(metrics.riskLevel), true);
});

test('P7 insights and alerts persist through structured SQLite reload', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'p7-store-'));
  const database = openFoundationDatabase(path.join(directory, 'p7.sqlite'));
  try {
    const repository = new StructuredStoreRepository(database);
    const store = createConfirmedStore();
    const context = contextFor(store, 'user_customer_yunfan');
    const object = store.businessObjects.find((item) => item.type === 'risk');
    object.payload.riskLevel = 'high';
    new BusinessInsightEngine().analyze(store, context, { businessObject: object });
    new AlertEngine().evaluate(store, context, { businessObject: object });
    repository.saveStore(store, { expectedRevision: 0 });
    const reloaded = normalizeStore(repository.loadStore());
    assert.equal(reloaded.businessInsights.length > 0, true);
    assert.equal(reloaded.businessAlerts.length, 1);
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
  const store = createOnboardedStore();
  makeTasksLegacy(store);
  const context = contextFor(store, 'user_service');
  for (const task of store.taxTasks) {
    reviewOnboardingTask(store, context, {
      taskId: task.id,
      action: 'confirm',
      title: task.title,
      summary: task.summary
    });
  }
  synchronizeBusinessObjectsForTasks(store, context);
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

function seedInvoiceTrend(store, context, referenceDate) {
  const previousMonth = new Date(Date.UTC(referenceDate.getUTCFullYear(), referenceDate.getUTCMonth() - 1, 10));
  for (let index = 0; index < 5; index += 1) {
    const task = {
      ...store.taxTasks[0],
      id: `previous_invoice_task_${index}`,
      type: 'invoice',
      title: '历史开票任务',
      source: 'test_fixture',
      idempotencyKey: `previous:${index}`,
      createdAt: previousMonth.toISOString(),
      updatedAt: previousMonth.toISOString()
    };
    delete task.configurationSnapshot;
    delete task.t80Execution;
    store.taxTasks.push(task);
    const object = createOrSyncBusinessObject(store, task, context, 'invoice');
    object.createdAt = previousMonth.toISOString();
    store.taxTasks.pop();
  }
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
