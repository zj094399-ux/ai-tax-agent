import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openFoundationDatabase } from './db/connection.js';
import { FOUNDATION_SCHEMA_VERSION } from './db/schema.js';
import { createInitialStore, normalizeStore } from './logic.js';
import { PostgresTaskOsRepository } from './repositories/postgres-task-os-repository.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';
import { createTaskStateV2 } from '../../../packages/api-contract/src/task-state-v2.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { registerEntryBusinessCase } from './entry-gateway/index.js';
import {
  attachT80TaskWorkflowExecution,
  transitionT80TaxTaskWorkflow
} from './t80/standard-configuration.js';

const SNAPSHOT = Object.freeze({
  capturedAt: '2026-07-30T08:00:00.000Z',
  workflowId: 'invoice_application_review',
  workflowVersionId: 't80-standard-workflows-v1.0.0',
  agentId: 'invoice-agent',
  agentConfigVersionId: 't80-default-agents-v1.0.0',
  tenantConfigurationVersionId: 't80:org_demo:v1',
  knowledgeVersionIds: ['knowledge_version_demo_v1'],
  knowledgeResolution: 'published_versions_bound'
});

const EXECUTION_STATE = Object.freeze({
  ...createTaskStateV2({
    lifecycleType: 'periodic_service',
    businessStage: 'material_verification',
    mainStatus: 'created'
  }),
  exceptionTags: [],
  timeline: [],
  attempt: 1,
  reopenCount: 0,
  restoreCount: 0,
  responsibilityChain: [],
  externalAuthorizationId: null,
  receiptId: null,
  accountingServiceWriteId: null
});

const EXECUTION = Object.freeze({
  id: 't80_execution_task_t80_snapshot',
  taxTaskId: 'task_t80_snapshot',
  organizationId: 'org_demo',
  enterpriseId: 'enterprise_demo',
  workflowId: 'invoice_application_review',
  agentId: 'invoice-agent',
  businessPeriod: '2026-07',
  idempotencyKey: 't80:snapshot:sqlite',
  idempotencyFingerprint: 'f'.repeat(64),
  configurationSnapshot: SNAPSHOT,
  state: EXECUTION_STATE,
  createdAt: '2026-07-30T08:00:00.000Z',
  updatedAt: '2026-07-30T08:00:00.000Z'
});

test('T80 migration and structured repository preserve immutable identity and reload mutable execution state', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 't80-task-snapshot-'));
  const database = openFoundationDatabase(path.join(directory, 'foundation.sqlite'));
  try {
    assert.ok(FOUNDATION_SCHEMA_VERSION >= 30);
    const columns = database.prepare("PRAGMA table_info('tax_tasks')").all()
      .map((column) => column.name);
    for (const column of [
      'configuration_snapshot_json',
      't80_workflow_id',
      't80_agent_id',
      't80_business_period',
      't80_idempotency_fingerprint',
      't80_workflow_state_json'
    ]) assert.ok(columns.includes(column), column);
    const t80Index = database.prepare(`
      SELECT sql FROM sqlite_master
      WHERE type='index' AND name='idx_t80_workflow_execution_idempotency'
    `).get();
    assert.match(
      t80Index.sql,
      /organization_id,\s*enterprise_id,\s*t80_workflow_id,\s*t80_business_period,\s*idempotency_key/
    );

    const repository = new StructuredStoreRepository(database);
    const store = createInitialStore();
    const persistedExecution = {
      ...structuredClone(EXECUTION),
      organizationId: store.organizations[0].id,
      enterpriseId: store.enterprises[0].id
    };
    store.taxTasks.push({
      id: 'task_t80_snapshot',
      organizationId: store.organizations[0].id,
      enterpriseId: store.enterprises[0].id,
      type: 'invoice',
      title: '开票申请与资料审核',
      summary: 'T80 快照持久化验证',
      status: 'created',
      statusLabel: '已登记',
      source: 't80_test',
      sourceMessage: '',
      createdBy: 'user_admin',
      reviewedBy: null,
      reviewedAt: null,
      idempotencyKey: 't80:snapshot:sqlite',
      version: 1,
      configurationSnapshot: structuredClone(SNAPSHOT),
      t80Execution: persistedExecution,
      createdAt: '2026-07-30T08:00:00.000Z',
      updatedAt: '2026-07-30T08:00:00.000Z'
    });

    repository.saveStore(store, { expectedRevision: 0 });
    const reloaded = normalizeStore(repository.loadStore());
    const task = reloaded.taxTasks.find((item) => item.id === 'task_t80_snapshot');
    assert.deepEqual(task.configurationSnapshot, SNAPSHOT);
    assert.deepEqual(task.t80Execution, persistedExecution);
    assert.equal(
      reloaded.t80WorkflowExecutions.find((item) => item.taxTaskId === task.id)?.id,
      EXECUTION.id
    );

    task.status = 'processing';
    task.statusLabel = '处理中';
    task.version = 2;
    task.t80Execution.state.attempt = 2;
    task.t80Execution.state.mainStatus = 'processing';
    task.t80Execution.updatedAt = '2026-07-30T08:10:00.000Z';
    task.t80Execution.workflowId = 'bookkeeping_review_posting';
    task.t80Execution.agentId = 'bookkeeping-agent';
    task.t80Execution.businessPeriod = '2026-08';
    task.t80Execution.idempotencyFingerprint = '0'.repeat(64);
    task.configurationSnapshot = {
      ...structuredClone(SNAPSHOT),
      tenantConfigurationVersionId: 't80:org_demo:forged'
    };
    repository.saveStore(reloaded, {
      expectedRevision: reloaded._storageRevision
    });
    const afterTaskUpdate = normalizeStore(repository.loadStore())
      .taxTasks.find((item) => item.id === 'task_t80_snapshot');
    assert.deepEqual(
      afterTaskUpdate.configurationSnapshot,
      SNAPSHOT,
      'normal task updates must not rewrite the creation-time configuration snapshot'
    );
    assert.equal(afterTaskUpdate.t80Execution.workflowId, EXECUTION.workflowId);
    assert.equal(afterTaskUpdate.t80Execution.agentId, EXECUTION.agentId);
    assert.equal(afterTaskUpdate.t80Execution.businessPeriod, EXECUTION.businessPeriod);
    assert.equal(
      afterTaskUpdate.t80Execution.idempotencyFingerprint,
      EXECUTION.idempotencyFingerprint
    );
    assert.equal(afterTaskUpdate.t80Execution.state.attempt, 2);
    assert.equal(afterTaskUpdate.t80Execution.state.mainStatus, 'processing');
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('store normalization preserves T80 tenant releases instead of dropping configuration history', () => {
  const store = createInitialStore();
  const t80 = {
    tenants: {
      tenant_demo: {
        organizationId: 'tenant_demo',
        version: 4,
        status: 'published',
        releaseHistory: [{ configurationVersionId: 't80:tenant_demo:v1' }]
      }
    }
  };
  store.settings.t80 = structuredClone(t80);

  const normalized = normalizeStore(store);
  assert.deepEqual(normalized.settings.t80, t80);
});

test('T80 execution attachment refuses to reuse one execution across different tax task ids', () => {
  const store = createInitialStore();
  const context = trustedContext(store, 'user_admin');
  const createdAt = '2026-07-30T08:00:00.000Z';
  const first = runtimeTask(store, {
    id: 'task_t80_replay_owner',
    type: 'invoice',
    title: '开票申请',
    idempotencyKey: 't80:attach:shared-key',
    createdAt
  });
  const second = runtimeTask(store, {
    id: 'task_t80_replay_competing',
    type: 'invoice',
    title: '开票申请',
    idempotencyKey: 't80:attach:shared-key',
    createdAt
  });
  attachT80TaskWorkflowExecution(store, context, first, {
    workflowId: 'invoice_application_review',
    agentId: 'invoice-agent',
    businessPeriod: '2026-07'
  });

  assert.throws(() => attachT80TaskWorkflowExecution(store, context, second, {
    workflowId: 'invoice_application_review',
    agentId: 'invoice-agent',
    businessPeriod: '2026-07'
  }), /T80_TAX_TASK_EXECUTION_REPLAY_REQUIRED/);
  assert.equal(second.t80Execution, undefined);
  assert.equal(store.t80WorkflowExecutions.length, 1);
  assert.equal(store.t80WorkflowExecutions[0].taxTaskId, first.id);
});

test('SQLite restart preserves retry limits and Accounting Service first-write immutability', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 't80-runtime-restart-'));
  const databaseFile = path.join(directory, 'foundation.sqlite');
  let database = openFoundationDatabase(databaseFile);
  try {
    let repository = new StructuredStoreRepository(database);
    const store = createInitialStore();
    const adminContext = trustedContext(store, 'user_admin');
    const createdAt = '2026-07-30T08:00:00.000Z';
    const bookkeepingTask = runtimeTask(store, {
      id: 'task_t80_bookkeeping_restart',
      type: 'tax',
      title: '做账准备',
      idempotencyKey: 't80:bookkeeping:restart',
      createdAt
    });
    attachT80TaskWorkflowExecution(store, adminContext, bookkeepingTask, {
      workflowId: 'bookkeeping_review_posting',
      agentId: 'bookkeeping-agent',
      businessPeriod: '2026-07'
    });
    const retryTask = runtimeTask(store, {
      id: 'task_t80_retry_restart',
      type: 'risk',
      title: '异常处置',
      idempotencyKey: 't80:risk:retry-restart',
      createdAt
    });
    attachT80TaskWorkflowExecution(store, adminContext, retryTask, {
      workflowId: 'exception_resolution_recheck',
      agentId: 'risk-agent',
      businessPeriod: '2026-07'
    });
    store.taxTasks.push(bookkeepingTask, retryTask);
    repository.saveStore(store, { expectedRevision: 0 });

    database.close();
    database = openFoundationDatabase(databaseFile);
    repository = new StructuredStoreRepository(database);
    let reloaded = normalizeStore(repository.loadStore());
    const operatorContext = trustedContext(reloaded, 'user_service');
    const reviewerContext = trustedContext(reloaded, 'user_admin');
    let bookkeeping = reloaded.taxTasks.find((item) => item.id === bookkeepingTask.id);
    let expectedVersion = bookkeeping.version;
    for (const action of ['assign', 'start', 'submit_review']) {
      transitionT80TaxTaskWorkflow(reloaded, operatorContext, {
        taskId: bookkeeping.id,
        expectedVersion,
        action,
        actorRole: 'accounting_operator',
        reason: `做账流程 ${action}`,
        now: `2026-07-30T08:0${expectedVersion}:00.000Z`
      });
      expectedVersion = bookkeeping.version;
    }
    transitionT80TaxTaskWorkflow(reloaded, reviewerContext, {
      taskId: bookkeeping.id,
      expectedVersion,
      action: 'approve_review',
      actorRole: 'reviewer',
      reason: '独立审核通过',
      now: '2026-07-30T08:10:00.000Z'
    });
    expectedVersion = bookkeeping.version;
    const serviceContext = {
      ...reviewerContext,
      serviceIdentity: 'accounting-service'
    };
    const firstWrite = transitionT80TaxTaskWorkflow(reloaded, serviceContext, {
      taskId: bookkeeping.id,
      expectedVersion,
      action: 'record_accounting_service_write',
      accountingServiceWriteId: 'accounting-write-first',
      reason: 'Accounting Service 正式写入',
      now: '2026-07-30T08:11:00.000Z'
    });
    assert.equal(firstWrite.replayed, false);
    assert.equal(reloaded.taxTaskEvents[0].actorUserId, reviewerContext.actorUserId);
    assert.equal(
      reloaded.taxTaskEvents[0].before.serviceActor.serviceIdentity,
      'accounting-service'
    );
    assert.equal(
      reloaded.auditLogs.find((log) => log.action === 't80:workflow_execution:transitioned')
        .actorUserId,
      'accounting-service'
    );
    expectedVersion = bookkeeping.version;
    const replay = transitionT80TaxTaskWorkflow(reloaded, serviceContext, {
      taskId: bookkeeping.id,
      expectedVersion,
      action: 'record_accounting_service_write',
      accountingServiceWriteId: 'accounting-write-first',
      reason: '同一写入安全重放',
      now: '2026-07-30T08:12:00.000Z'
    });
    assert.equal(replay.replayed, true);
    assert.equal(bookkeeping.version, expectedVersion);
    assert.throws(() => transitionT80TaxTaskWorkflow(reloaded, serviceContext, {
      taskId: bookkeeping.id,
      expectedVersion,
      action: 'record_accounting_service_write',
      accountingServiceWriteId: 'accounting-write-conflict',
      reason: '不同写入不得覆盖'
    }), /T80_ACCOUNTING_SERVICE_WRITE_CONFLICT/);
    assert.equal(
      bookkeeping.t80Execution.state.accountingServiceWriteId,
      'accounting-write-first'
    );

    let retry = reloaded.taxTasks.find((item) => item.id === retryTask.id);
    let retryVersion = retry.version;
    for (const action of ['assign', 'start', 'fail', 'retry', 'fail', 'retry', 'fail']) {
      transitionT80TaxTaskWorkflow(reloaded, operatorContext, {
        taskId: retry.id,
        expectedVersion: retryVersion,
        action,
        actorRole: 'client_service',
        reason: `异常流程 ${action}`,
        now: `2026-07-30T09:${String(retryVersion).padStart(2, '0')}:00.000Z`
      });
      retryVersion = retry.version;
    }
    assert.equal(retry.t80Execution.state.attempt, 3);
    assert.equal(retry.t80Execution.state.mainStatus, 'paused');

    repository.saveStore(reloaded, {
      expectedRevision: reloaded._storageRevision
    });
    database.close();
    database = openFoundationDatabase(databaseFile);
    repository = new StructuredStoreRepository(database);
    reloaded = normalizeStore(repository.loadStore());
    bookkeeping = reloaded.taxTasks.find((item) => item.id === bookkeepingTask.id);
    retry = reloaded.taxTasks.find((item) => item.id === retryTask.id);
    const persistedTransitionEvent = reloaded.taxTaskEvents.find(
      (item) => item.taxTaskId === bookkeeping.id
        && item.after?.t80Action === 'approve_review'
    );
    assert.ok(persistedTransitionEvent);
    assert.equal(persistedTransitionEvent.action, 'updated');
    assert.equal(persistedTransitionEvent.before.t80Action, 'approve_review');
    assert.equal(persistedTransitionEvent.after.t80Action, 'approve_review');
    assert.equal(
      bookkeeping.t80Execution.state.accountingServiceWriteId,
      'accounting-write-first'
    );
    assert.equal(retry.t80Execution.state.attempt, 3);
    assert.throws(() => transitionT80TaxTaskWorkflow(
      reloaded,
      trustedContext(reloaded, 'user_service'),
      {
        taskId: retry.id,
        expectedVersion: retry.version,
        action: 'retry',
        actorRole: 'client_service',
        reason: '重启后第四次尝试仍应拒绝'
      }
    ), /T80_RETRY_LIMIT_EXCEEDED/);
    assert.equal(retry.t80Execution.state.attempt, 3);
    assert.equal(retry.t80Execution.state.mainStatus, 'paused');
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('SQLite restart preserves canonical Entry Gateway replay identity without task payload persistence', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 't80-entry-restart-'));
  const databaseFile = path.join(directory, 'foundation.sqlite');
  let database = openFoundationDatabase(databaseFile);
  try {
    let repository = new StructuredStoreRepository(database);
    const store = createInitialStore();
    store.knowledgeBase = [];
    const context = trustedContext(store, 'user_customer_yunfan');
    const original = registerEntryBusinessCase(store, {
      source: 'wechat_work',
      platform: 'wechat_work',
      groupId: 'wecom-restart-group',
      businessType: 'invoice',
      text: '申请开具 100 元服务发票',
      idempotencyKey: 't80-entry-sqlite-restart'
    }, context);
    const creationSnapshot = structuredClone(
      original.task.configurationSnapshot
    );
    transitionT80TaxTaskWorkflow(
      store,
      trustedContext(store, 'user_service'),
      {
        taskId: original.task.id,
        expectedVersion: original.task.version,
        action: 'assign',
        actorRole: 'invoice_operator',
        reason: '开始处理入口开票任务',
        now: '2026-07-30T08:30:00.000Z'
      }
    );
    assert.deepEqual(original.task.configurationSnapshot, creationSnapshot);
    assert.match(
      original.task.t80Execution.state.entryPayloadFingerprint,
      /^[a-f0-9]{64}$/
    );
    repository.saveStore(store, { expectedRevision: 0 });

    database.close();
    database = openFoundationDatabase(databaseFile);
    repository = new StructuredStoreRepository(database);
    const reloaded = normalizeStore(repository.loadStore());
    const persistedTask = reloaded.taxTasks.find(
      (item) => item.id === original.task.id
    );
    assert.equal(persistedTask.payload, undefined);
    assert.match(
      persistedTask.t80Execution.state.entryPayloadFingerprint,
      /^[a-f0-9]{64}$/
    );

    const reloadedContext = trustedContext(reloaded, 'user_customer_yunfan');
    const replay = registerEntryBusinessCase(reloaded, {
      source: 'wecom',
      platform: 'wecom',
      groupId: 'wecom-restart-group',
      businessType: 'invoice',
      text: '申请开具 100 元服务发票',
      idempotencyKey: 't80-entry-sqlite-restart'
    }, reloadedContext);
    assert.equal(replay.task.id, original.task.id);
    assert.equal(reloaded.taxTasks.length, 1);

    assert.throws(() => registerEntryBusinessCase(reloaded, {
      source: 'wecom',
      platform: 'wecom',
      groupId: 'wecom-restart-group',
      businessType: 'invoice',
      text: '申请开具 999999 元服务发票',
      idempotencyKey: 't80-entry-sqlite-restart'
    }, reloadedContext), /T80_IDEMPOTENCY_KEY_REUSE_CONFLICT/);
    assert.equal(reloaded.taxTasks.length, 1);
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('SQLite restart preserves T80 receipt evidence approval and exact review replay', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 't80-receipt-restart-'));
  const databaseFile = path.join(directory, 'foundation.sqlite');
  let database = openFoundationDatabase(databaseFile);
  try {
    let repository = new StructuredStoreRepository(database);
    const store = createInitialStore();
    const operator = trustedContext(store, 'user_service');
    const reviewer = trustedContext(store, 'user_admin');
    const task = runtimeTask(store, {
      id: 'task_t80_receipt_restart',
      type: 'invoice',
      title: '开票回执持久化',
      idempotencyKey: 't80:receipt:restart',
      createdAt: '2026-07-30T08:00:00.000Z'
    });
    attachT80TaskWorkflowExecution(store, operator, task, {
      workflowId: 'invoice_application_review',
      agentId: 'invoice-agent',
      businessPeriod: '2026-07',
      now: task.createdAt
    });
    store.taxTasks.push(task);
    for (const [action, at] of [
      ['assign', '2026-07-30T08:01:00.000Z'],
      ['start', '2026-07-30T08:02:00.000Z'],
      ['submit_review', '2026-07-30T08:03:00.000Z']
    ]) {
      transitionT80TaxTaskWorkflow(store, operator, {
        taskId: task.id,
        expectedVersion: task.version,
        action,
        actorRole: 'invoice_operator',
        reason: `开票回执流程 ${action}`
      }, { now: at });
    }
    transitionT80TaxTaskWorkflow(store, reviewer, {
      taskId: task.id,
      expectedVersion: task.version,
      action: 'approve_review',
      actorRole: 'reviewer',
      reason: '独立审核开票草稿'
    }, { now: '2026-07-30T08:04:00.000Z' });
    transitionT80TaxTaskWorkflow(store, reviewer, {
      taskId: task.id,
      expectedVersion: task.version,
      action: 'authorize_external',
      actorRole: 'reviewer',
      authorizationId: 'authorization_receipt_restart',
      reason: '授权人工办理开票'
    }, { now: '2026-07-30T08:05:00.000Z' });

    const evidence = {
      id: 'execution_evidence_receipt_restart',
      organizationId: task.organizationId,
      enterpriseId: task.enterpriseId,
      taskId: task.id,
      businessType: 'invoice',
      businessId: task.id,
      executionMode: 'manual_external',
      externalSystem: 'local_invoice_test',
      externalTaskId: 'external_receipt_restart',
      evidenceSource: 'manual_attestation',
      manualAttested: true,
      providerVerified: false,
      providerRequestId: '',
      providerResponseHash: '',
      providerCallbackId: '',
      businessResult: 'succeeded',
      legalEffect: true,
      receiptSummary: {
        invoice_number: 'invoice-restart-001',
        invoice_date: '2026-07-30',
        buyer_name: '云帆科技',
        amount_cents: 10000,
        tax_cents: 600,
        authorizationId: 'authorization_receipt_restart'
      },
      receiptFileRefs: ['oss://t80-receipts/restart.pdf'],
      operatorUserId: operator.actorUserId,
      executedAt: '2026-07-30T08:06:00.000Z',
      reviewerUserId: null,
      reviewedAt: null,
      reviewStatus: 'uploaded',
      failureReason: '',
      idempotencyKey: 't80:receipt:restart:evidence',
      version: 1,
      createdAt: '2026-07-30T08:06:30.000Z',
      updatedAt: '2026-07-30T08:06:30.000Z'
    };
    store.executionEvidenceRecords.push(evidence);
    transitionT80TaxTaskWorkflow(store, operator, {
      taskId: task.id,
      expectedVersion: task.version,
      action: 'record_receipt',
      actorRole: 'invoice_operator',
      receiptId: evidence.id,
      reason: '绑定开票回执证据'
    }, { now: '2026-07-30T08:07:00.000Z' });
    transitionT80TaxTaskWorkflow(store, reviewer, {
      taskId: task.id,
      expectedVersion: task.version,
      action: 'review_receipt',
      actorRole: 'reviewer',
      reason: '独立复核开票回执'
    }, { now: '2026-07-30T08:08:00.000Z' });
    repository.saveStore(store, { expectedRevision: 0 });

    database.close();
    database = openFoundationDatabase(databaseFile);
    repository = new StructuredStoreRepository(database);
    const reloaded = normalizeStore(repository.loadStore());
    const persistedTask = reloaded.taxTasks.find((item) => item.id === task.id);
    const persistedEvidence = reloaded.executionEvidenceRecords.find(
      (item) => item.id === evidence.id
    );
    assert.equal(persistedEvidence.reviewStatus, 'approved');
    assert.equal(persistedEvidence.reviewerUserId, reviewer.actorUserId);
    assert.equal(persistedEvidence.version, 2);
    assert.equal(
      persistedTask.t80Execution.state.execution.receiptReviewedBy.userId,
      reviewer.actorUserId
    );

    const replay = transitionT80TaxTaskWorkflow(
      reloaded,
      trustedContext(reloaded, 'user_admin'),
      {
        taskId: persistedTask.id,
        expectedVersion: persistedTask.version,
        action: 'review_receipt',
        actorRole: 'reviewer',
        reason: '重启后相同复核幂等重放'
      },
      { now: '2026-07-30T08:09:00.000Z' }
    );
    assert.equal(replay.replayed, true);
    assert.equal(persistedEvidence.version, 2);
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('PostgreSQL task repository maps and writes the T80 task configuration snapshot', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/COUNT\(\*\)/.test(text)) return { rows: [{ total: 1 }] };
    if (/FROM tax_tasks task/.test(text) && /LIMIT/.test(text)) {
      return {
        rows: [{
          id: 'task_t80_snapshot',
          organization_id: 'org_demo',
          enterprise_id: 'enterprise_demo',
          type: 'invoice',
          title: '开票申请与资料审核',
          summary: '',
          status: 'created',
          status_label: '已登记',
          source: 't80_test',
          source_message: '',
          created_by: 'user_admin',
          reviewed_by: null,
          reviewed_at: null,
          idempotency_key: EXECUTION.idempotencyKey,
          version: 1,
          state_model_version: 'legacy',
          task_state_json: '{}',
          state_projection_status: 'legacy_unverified',
          configuration_snapshot_json: JSON.stringify(SNAPSHOT),
          t80_workflow_id: EXECUTION.workflowId,
          t80_agent_id: EXECUTION.agentId,
          t80_business_period: EXECUTION.businessPeriod,
          t80_idempotency_fingerprint: EXECUTION.idempotencyFingerprint,
          t80_workflow_state_json: JSON.stringify(EXECUTION.state),
          created_at: '2026-07-30T08:00:00.000Z',
          updated_at: '2026-07-30T08:00:00.000Z'
        }]
      };
    }
    return { rows: [], rowCount: 1 };
  }));

  const listed = await repository.listTasks({
    actorId: 'user_admin',
    organizationId: 'org_demo',
    roles: ['organization_admin']
  });
  assert.deepEqual(listed.items[0].configurationSnapshot, SNAPSHOT);
  assert.deepEqual(listed.items[0].t80Execution, EXECUTION);

  const before = orchestrationStore();
  const after = structuredClone(before);
  after.taxTasks.push({
    id: 'task_t80_insert',
    organizationId: 'org_demo',
    enterpriseId: 'enterprise_demo',
    type: 'invoice',
    title: '开票申请与资料审核',
    summary: '',
    status: 'created',
    statusLabel: '已登记',
    source: 't80_test',
    sourceMessage: '',
    createdBy: 'user_admin',
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey: 't80:snapshot:insert',
    version: 1,
    configurationSnapshot: structuredClone(SNAPSHOT),
    t80Execution: {
      ...structuredClone(EXECUTION),
      id: 't80_execution_task_t80_insert',
      taxTaskId: 'task_t80_insert',
      idempotencyKey: 't80:snapshot:insert'
    },
    createdAt: '2026-07-30T08:00:00.000Z',
    updatedAt: '2026-07-30T08:00:00.000Z'
  });
  await repository.persistOrchestration(before, after);

  const insert = queries.find((item) => /INSERT INTO tax_tasks/.test(item.text));
  assert.match(insert.text, /configuration_snapshot_json/);
  assert.match(
    insert.text,
    /t80_workflow_id,t80_agent_id,t80_business_period,t80_idempotency_fingerprint,\s*t80_workflow_state_json/
  );
  assert.ok(insert.values.includes(JSON.stringify(SNAPSHOT)));
  assert.ok(insert.values.includes(EXECUTION.idempotencyFingerprint));
  assert.ok(insert.values.includes(JSON.stringify(EXECUTION.state)));

  const mutationBefore = orchestrationStore();
  mutationBefore.taxTasks.push({
    id: 'task_t80_update',
    organizationId: 'org_demo',
    enterpriseId: 'enterprise_demo',
    type: 'invoice',
    title: '开票申请与资料审核',
    summary: '',
    status: 'created',
    statusLabel: '已登记',
    source: 't80_test',
    sourceMessage: '',
    createdBy: 'user_admin',
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey: 't80:snapshot:update',
    version: 1,
    configurationSnapshot: structuredClone(SNAPSHOT),
    t80Execution: {
      ...structuredClone(EXECUTION),
      id: 't80_execution_task_t80_update',
      taxTaskId: 'task_t80_update',
      idempotencyKey: 't80:snapshot:update'
    },
    createdAt: '2026-07-30T08:00:00.000Z',
    updatedAt: '2026-07-30T08:00:00.000Z'
  });
  const mutationAfter = structuredClone(mutationBefore);
  mutationAfter.taxTasks[0].status = 'processing';
  mutationAfter.taxTasks[0].version = 2;
  mutationAfter.taxTasks[0].updatedAt = '2026-07-30T08:10:00.000Z';
  mutationAfter.taxTasks[0].t80Execution.state.attempt = 2;
  mutationAfter.taxTasks[0].t80Execution.updatedAt =
    '2026-07-30T08:10:00.000Z';
  mutationAfter.taxTasks[0].configurationSnapshot.tenantConfigurationVersionId =
    't80:org_demo:forged';
  mutationAfter.taxTaskEvents.push({
    id: 'tax_task_event_t80_update',
    taxTaskId: mutationAfter.taxTasks[0].id,
    organizationId: mutationAfter.taxTasks[0].organizationId,
    enterpriseId: mutationAfter.taxTasks[0].enterpriseId,
    actorUserId: 'user_admin',
    action: 't80:assign',
    before: { taskVersion: 1 },
    after: { taskVersion: 2 },
    createdAt: mutationAfter.taxTasks[0].updatedAt
  });
  await repository.persistMutation(mutationBefore, mutationAfter);

  const update = queries.find((item) => /UPDATE tax_tasks SET/.test(item.text));
  assert.doesNotMatch(update.text, /configuration_snapshot_json/);
  assert.match(update.text, /t80_workflow_state_json/);
  assert.doesNotMatch(update.text, /t80_workflow_id\s*=/);
  assert.doesNotMatch(update.text, /t80_agent_id\s*=/);
  assert.doesNotMatch(update.text, /t80_business_period\s*=/);
  assert.doesNotMatch(update.text, /t80_idempotency_fingerprint\s*=/);
  assert.match(update.text, /AND t80_idempotency_fingerprint IS NOT DISTINCT FROM/);
  assert.ok(update.values.includes(JSON.stringify(mutationAfter.taxTasks[0].t80Execution.state)));
  assert.ok(update.values.includes(EXECUTION.idempotencyFingerprint));
  assert.equal(
    update.values.includes(JSON.stringify(mutationAfter.taxTasks[0].configurationSnapshot)),
    false
  );
  const eventInsert = queries.find((item) => /INSERT INTO tax_task_events/.test(item.text));
  assert.equal(eventInsert.values[5], 'updated');
  assert.equal(JSON.parse(eventInsert.values[6]).t80Action, 'assign');
  assert.equal(JSON.parse(eventInsert.values[7]).t80Action, 'assign');
});

test('PostgreSQL task repository upgrades a legacy task with one CAS write and reloads the T80 identity', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: [], rowCount: 1 };
  }));
  const before = orchestrationStore();
  const legacyTask = postgresT80Task({
    id: 'task_t80_legacy_upgrade',
    idempotencyKey: 't80:legacy:upgrade',
    fingerprint: EXECUTION.idempotencyFingerprint
  });
  delete legacyTask.configurationSnapshot;
  delete legacyTask.t80Execution;
  legacyTask.version = 7;
  legacyTask.updatedAt = '2026-07-29T08:00:00.000Z';
  before.taxTasks.push(legacyTask);
  const after = structuredClone(before);
  after.taxTasks[0] = postgresT80Task({
    id: legacyTask.id,
    idempotencyKey: legacyTask.idempotencyKey,
    fingerprint: EXECUTION.idempotencyFingerprint
  });
  after.taxTasks[0].version = 8;
  after.taxTasks[0].updatedAt = '2026-07-30T08:10:00.000Z';
  after.taxTasks[0].t80Execution.updatedAt = after.taxTasks[0].updatedAt;

  await repository.persistOrchestration(before, after);

  const upgrade = queries.find(
    (item) => /UPDATE tax_tasks SET/.test(item.text)
      && /configuration_snapshot_json/.test(item.text)
  );
  assert.ok(upgrade, 'legacy T80 attachment must be persisted');
  assert.match(upgrade.text, /t80_workflow_id/);
  assert.match(upgrade.text, /t80_agent_id/);
  assert.match(upgrade.text, /t80_business_period/);
  assert.match(upgrade.text, /t80_idempotency_fingerprint/);
  assert.match(upgrade.text, /t80_workflow_state_json/);
  assert.match(upgrade.text, /AND version=\$\d+/);
  assert.match(upgrade.text, /configuration_snapshot_json=\$\d+/);
  assert.match(upgrade.text, /t80_workflow_id IS NOT DISTINCT FROM \$\d+/);
  assert.ok(upgrade.values.includes(JSON.stringify(SNAPSHOT)));
  assert.ok(upgrade.values.includes(JSON.stringify(EXECUTION.state)));
  assert.ok(upgrade.values.includes(legacyTask.version));
  assert.ok(upgrade.values.includes('{}'));
  assert.equal(
    queries.some((item) => /INSERT INTO tax_tasks/.test(item.text)),
    false
  );

  const persistedRow = postgresT80Row({
    id: after.taxTasks[0].id,
    idempotencyKey: after.taxTasks[0].idempotencyKey,
    fingerprint: after.taxTasks[0].t80Execution.idempotencyFingerprint,
    state: after.taxTasks[0].t80Execution.state
  });
  persistedRow.version = after.taxTasks[0].version;
  persistedRow.updated_at = after.taxTasks[0].updatedAt;
  const reloadRepository = new PostgresTaskOsRepository(fakePool(async (text) => {
    if (/COUNT\(\*\)/.test(text)) return { rows: [{ total: 1 }] };
    if (/FROM tax_tasks task/.test(text) && /LIMIT/.test(text)) {
      return { rows: [persistedRow] };
    }
    return { rows: [], rowCount: 1 };
  }));
  const reloaded = await reloadRepository.listTasks({
    actorId: 'user_admin',
    organizationId: 'org_demo',
    roles: ['organization_admin']
  });
  assert.deepEqual(reloaded.items[0].configurationSnapshot, SNAPSHOT);
  assert.equal(reloaded.items[0].version, 8);
  assert.equal(
    reloaded.items[0].t80Execution.idempotencyFingerprint,
    EXECUTION.idempotencyFingerprint
  );
  assert.equal(
    reloaded.items[0].t80Execution.updatedAt,
    after.taxTasks[0].updatedAt
  );

  const staleRepository = new PostgresTaskOsRepository(fakePool(async (text) => {
    if (/UPDATE tax_tasks SET/.test(text)
      && /configuration_snapshot_json/.test(text)) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 1 };
  }));
  await assert.rejects(
    () => staleRepository.persistOrchestration(before, after),
    (error) => error.code === 'STORE_VERSION_CONFLICT'
      && error.httpStatus === 409
  );
});

test('PostgreSQL orchestration replay does not rewrite an existing T80 task', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: [], rowCount: 1 };
  }));
  const before = orchestrationStore();
  before.taxTasks.push(postgresT80Task({
    id: 'task_t80_existing_replay',
    idempotencyKey: 't80:existing:replay',
    fingerprint: EXECUTION.idempotencyFingerprint
  }));
  const after = structuredClone(before);

  await repository.persistOrchestration(before, after);

  assert.equal(
    queries.some((item) => /(?:INSERT INTO|UPDATE) tax_tasks/.test(item.text)),
    false
  );
});

test('PostgreSQL mutation repository round-trips trusted receipt provenance and protects review with CAS', async () => {
  const task = postgresT80Task({
    id: 'task_t80_receipt_provenance',
    idempotencyKey: 't80:receipt:provenance',
    fingerprint: EXECUTION.idempotencyFingerprint
  });
  const evidence = {
    id: 'execution_evidence_t80_provenance',
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    taskId: task.id,
    businessType: 'invoice',
    businessId: task.id,
    executionMode: 'manual_external',
    externalSystem: 'tax_bureau_test',
    externalTaskId: 'external_receipt_001',
    evidenceSource: 'provider_callback',
    manualAttested: false,
    providerVerified: true,
    providerRequestId: 'provider_request_001',
    providerResponseHash: 'a'.repeat(64),
    providerCallbackId: 'provider_callback_001',
    businessResult: 'succeeded',
    legalEffect: true,
    receiptSummary: { invoiceCode: 'INV-001' },
    receiptFileRefs: ['oss://t80-receipts/invoice-001.pdf'],
    operatorUserId: 'user_admin',
    executedAt: '2026-07-30T08:05:00.000Z',
    reviewerUserId: null,
    reviewedAt: null,
    reviewStatus: 'uploaded',
    failureReason: '',
    idempotencyKey: 't80:receipt:provenance:evidence',
    version: 1,
    createdAt: '2026-07-30T08:06:00.000Z',
    updatedAt: '2026-07-30T08:06:00.000Z'
  };
  const before = orchestrationStore();
  before.targetTaskId = task.id;
  before.taxTasks.push(task);
  before.executionEvidenceRecords = [];
  before.idempotencyRecords = [];
  const after = structuredClone(before);
  after.executionEvidenceRecords.push(evidence);
  const insertQueries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    insertQueries.push({ text, values });
    return { rows: [], rowCount: 1 };
  }));

  await repository.persistMutation(before, after);

  const insert = insertQueries.find(
    (item) => /INSERT INTO execution_evidence_records/.test(item.text)
  );
  assert.ok(insert);
  assert.match(
    insert.text,
    /evidence_source,manual_attested,provider_verified,provider_request_id,\s*provider_response_hash,provider_callback_id/
  );
  for (const value of [
    evidence.evidenceSource,
    0,
    1,
    evidence.providerRequestId,
    evidence.providerResponseHash,
    evidence.providerCallbackId
  ]) {
    assert.ok(insert.values.includes(value));
  }

  const targetRow = postgresT80Row({
    id: task.id,
    idempotencyKey: task.idempotencyKey,
    fingerprint: task.t80Execution.idempotencyFingerprint,
    state: task.t80Execution.state
  });
  const evidenceRow = {
    id: evidence.id,
    organization_id: evidence.organizationId,
    enterprise_id: evidence.enterpriseId,
    task_id: evidence.taskId,
    business_type: evidence.businessType,
    business_id: evidence.businessId,
    execution_mode: evidence.executionMode,
    external_system: evidence.externalSystem,
    external_task_id: evidence.externalTaskId,
    evidence_source: evidence.evidenceSource,
    manual_attested: 0,
    provider_verified: 1,
    provider_request_id: evidence.providerRequestId,
    provider_response_hash: evidence.providerResponseHash,
    provider_callback_id: evidence.providerCallbackId,
    business_result: evidence.businessResult,
    legal_effect: 1,
    receipt_summary: JSON.stringify(evidence.receiptSummary),
    receipt_file_refs: JSON.stringify(evidence.receiptFileRefs),
    operator_user_id: evidence.operatorUserId,
    executed_at: evidence.executedAt,
    reviewer_user_id: null,
    reviewed_at: null,
    review_status: evidence.reviewStatus,
    failure_reason: '',
    idempotency_key: evidence.idempotencyKey,
    version: evidence.version,
    created_at: evidence.createdAt,
    updated_at: evidence.updatedAt
  };
  const reloadRepository = new PostgresTaskOsRepository(fakePool(async (text) => {
    if (/SELECT task\.\* FROM tax_tasks task/.test(text)) {
      return { rows: [targetRow], rowCount: 1 };
    }
    if (/SELECT \* FROM tax_tasks WHERE/.test(text)) {
      return { rows: [targetRow], rowCount: 1 };
    }
    if (/FROM execution_evidence_records/.test(text)) {
      return { rows: [evidenceRow], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }));
  const reloaded = await reloadRepository.loadMutationStore({
    actorId: 'user_admin',
    organizationId: task.organizationId,
    roles: ['organization_admin']
  }, task.id);
  assert.deepEqual(reloaded.executionEvidenceRecords[0], evidence);

  const reviewBefore = structuredClone(after);
  const reviewAfter = structuredClone(reviewBefore);
  Object.assign(reviewAfter.executionEvidenceRecords[0], {
    reviewerUserId: 'user_reviewer',
    reviewedAt: '2026-07-30T08:10:00.000Z',
    reviewStatus: 'approved',
    version: 2,
    updatedAt: '2026-07-30T08:10:00.000Z'
  });
  const reviewQueries = [];
  const reviewRepository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    reviewQueries.push({ text, values });
    return { rows: [], rowCount: 1 };
  }));
  await reviewRepository.persistMutation(reviewBefore, reviewAfter);
  const reviewUpdate = reviewQueries.find(
    (item) => /UPDATE execution_evidence_records SET/.test(item.text)
  );
  assert.match(reviewUpdate.text, /AND version=\$10/);
  assert.equal(reviewUpdate.values.at(-1), 1);
  assert.doesNotMatch(
    reviewUpdate.text,
    /evidence_source|manual_attested|provider_verified|provider_request_id|provider_response_hash|provider_callback_id/
  );

  const staleRepository = new PostgresTaskOsRepository(fakePool(async (text) => {
    if (/UPDATE execution_evidence_records SET/.test(text)) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 1 };
  }));
  await assert.rejects(
    () => staleRepository.persistMutation(reviewBefore, reviewAfter),
    (error) => error.code === 'STORE_VERSION_CONFLICT'
      && error.httpStatus === 409
  );
});

test('PostgreSQL task repository preserves canonical Entry Gateway identity in execution state', async () => {
  const queries = [];
  const entryPayloadFingerprint = 'e'.repeat(64);
  const state = {
    ...structuredClone(EXECUTION.state),
    entryPayloadFingerprint
  };
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/COUNT\(\*\)/.test(text)) return { rows: [{ total: 1 }] };
    if (/FROM tax_tasks task/.test(text) && /LIMIT/.test(text)) {
      return {
        rows: [postgresT80Row({
          id: 'task_t80_entry_identity',
          idempotencyKey: 't80:entry:postgres',
          fingerprint: EXECUTION.idempotencyFingerprint,
          state
        })]
      };
    }
    return { rows: [], rowCount: 1 };
  }));

  const listed = await repository.listTasks({
    actorId: 'user_admin',
    organizationId: 'org_demo',
    roles: ['organization_admin']
  });
  assert.equal(
    listed.items[0].t80Execution.state.entryPayloadFingerprint,
    entryPayloadFingerprint
  );

  const before = orchestrationStore();
  const after = structuredClone(before);
  after.taxTasks.push(postgresT80Task({
    id: 'task_t80_entry_identity_insert',
    idempotencyKey: 't80:entry:postgres-insert',
    fingerprint: EXECUTION.idempotencyFingerprint,
    state
  }));
  await repository.persistOrchestration(before, after);
  const insert = queries.find((item) => /INSERT INTO tax_tasks/.test(item.text));
  assert.ok(insert.values.includes(JSON.stringify(state)));
});

test('PostgreSQL T80 create replay signals canonical replay and stale execution updates fail CAS', async () => {
  const replayQueries = [];
  const replayRepository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    replayQueries.push({ text, values });
    if (/INSERT INTO tax_tasks/.test(text)) return { rows: [], rowCount: 0 };
    if (/SELECT \* FROM tax_tasks/.test(text) && /FOR UPDATE/.test(text)) {
      return {
        rows: [postgresT80Row({
          id: 'task_t80_existing',
          idempotencyKey: 't80:postgres:replay',
          fingerprint: EXECUTION.idempotencyFingerprint
        })],
        rowCount: 1
      };
    }
    return { rows: [], rowCount: 1 };
  }));
  const replayBefore = orchestrationStore();
  const replayAfter = structuredClone(replayBefore);
  replayAfter.taxTasks.push(postgresT80Task({
    id: 'task_t80_competing',
    idempotencyKey: 't80:postgres:replay',
    fingerprint: EXECUTION.idempotencyFingerprint
  }));
  await assert.rejects(
    () => replayRepository.persistOrchestration(replayBefore, replayAfter),
    (error) => (
      error.code === 'T80_IDEMPOTENT_CREATE_REPLAY'
      && error.httpStatus === 409
      && error.replayedTask?.id === 'task_t80_existing'
      && error.replayedTask.t80Execution.idempotencyFingerprint
        === EXECUTION.idempotencyFingerprint
    )
  );
  const replaySelect = replayQueries.find(
    (item) => /SELECT \* FROM tax_tasks/.test(item.text) && /FOR UPDATE/.test(item.text)
  );
  assert.match(
    replaySelect.text,
    /organization_id=\$1 AND enterprise_id=\$2 AND idempotency_key=\$3/
  );
  assert.deepEqual(replaySelect.values, [
    'org_demo',
    'enterprise_demo',
    't80:postgres:replay'
  ]);

  const multiTaskAfter = structuredClone(replayBefore);
  multiTaskAfter.taxTasks.push(
    postgresT80Task({
      id: 'task_t80_competing_a',
      idempotencyKey: 't80:postgres:replay',
      fingerprint: EXECUTION.idempotencyFingerprint
    }),
    postgresT80Task({
      id: 'task_t80_competing_b',
      idempotencyKey: 't80:postgres:replay-b',
      fingerprint: EXECUTION.idempotencyFingerprint
    })
  );
  await assert.rejects(
    () => replayRepository.persistOrchestration(replayBefore, multiTaskAfter),
    (error) => (
      error.code === 'T80_IDEMPOTENT_ORCHESTRATION_RETRY_REQUIRED'
      && error.httpStatus === 409
      && error.replayedTask === undefined
    )
  );

  const conflictRepository = new PostgresTaskOsRepository(fakePool(async (text) => {
    if (/INSERT INTO tax_tasks/.test(text)) return { rows: [], rowCount: 0 };
    if (/SELECT \* FROM tax_tasks/.test(text) && /FOR UPDATE/.test(text)) {
      return {
        rows: [postgresT80Row({
          id: 'task_t80_existing',
          idempotencyKey: 't80:postgres:replay',
          fingerprint: '0'.repeat(64)
        })],
        rowCount: 1
      };
    }
    return { rows: [], rowCount: 1 };
  }));
  await assert.rejects(
    () => conflictRepository.persistOrchestration(replayBefore, replayAfter),
    (error) => error.code === 'T80_IDEMPOTENCY_KEY_REUSE_CONFLICT'
      && error.httpStatus === 409
  );

  let updateCount = 0;
  const casQueries = [];
  const casRepository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    casQueries.push({ text, values });
    if (/UPDATE tax_tasks SET/.test(text)) {
      updateCount += 1;
      return { rows: [], rowCount: updateCount === 1 ? 1 : 0 };
    }
    return { rows: [], rowCount: 1 };
  }));
  const mutationBefore = orchestrationStore();
  mutationBefore.targetTaskId = 'task_t80_cas';
  mutationBefore.taxTasks.push(postgresT80Task({
    id: 'task_t80_cas',
    idempotencyKey: 't80:postgres:cas',
    fingerprint: EXECUTION.idempotencyFingerprint
  }));
  const mutationAfter = structuredClone(mutationBefore);
  mutationAfter.taxTasks[0].version = 2;
  mutationAfter.taxTasks[0].updatedAt = '2026-07-30T08:10:00.000Z';
  mutationAfter.taxTasks[0].t80Execution.state.mainStatus = 'assigned';
  mutationAfter.taxTasks[0].t80Execution.state.version = 2;
  mutationAfter.taxTasks[0].t80Execution.updatedAt =
    '2026-07-30T08:10:00.000Z';
  await casRepository.persistMutation(mutationBefore, mutationAfter);
  await assert.rejects(
    () => casRepository.persistMutation(mutationBefore, mutationAfter),
    (error) => error.code === 'STORE_VERSION_CONFLICT'
      && error.httpStatus === 409
  );
  const updates = casQueries.filter((item) => /UPDATE tax_tasks SET/.test(item.text));
  assert.equal(updates.length, 2);
  assert.match(updates[0].text, /AND version = \$16/);
  assert.match(
    updates[0].text,
    /t80_idempotency_fingerprint IS NOT DISTINCT FROM \$17/
  );
});

function fakePool(handler) {
  return {
    async connect() {
      return {
        async query(text, values = []) {
          if (/^(BEGIN|COMMIT|ROLLBACK)/.test(text.trim())
            || /set_config/.test(text)) return { rows: [], rowCount: 0 };
          return handler(text, values);
        },
        release() {}
      };
    }
  };
}

function orchestrationStore() {
  return {
    orchestrationActorId: 'user_admin',
    organizations: [],
    enterprises: [],
    users: [],
    userEnterpriseAccess: [],
    sessions: [],
    onboardingEvents: [],
    taxTasks: [],
    taxTaskEvents: [],
    taskQueueJobs: [],
    businessObjects: [],
    businessObjectEvents: [],
    businessCases: [],
    businessCaseEvents: [],
    businessInsights: [],
    businessAlerts: [],
    efficiencyEvents: [],
    auditLogs: [],
    tickets: [],
    ticketEvents: [],
    toolCalls: [],
    calculationAttempts: [],
    qualityReports: [],
    pendingKnowledge: [],
    memoryEvents: [],
    userMemories: {},
    bookkeepingDocuments: [],
    bookkeepingOcrResults: [],
    voucherDrafts: [],
    voucherDraftEvents: []
  };
}

function runtimeTask(store, {
  id,
  type,
  title,
  idempotencyKey,
  createdAt
}) {
  return {
    id,
    organizationId: store.organizations[0].id,
    enterpriseId: store.enterprises[0].id,
    type,
    title,
    summary: `${title} T80 持久化验证`,
    status: 'created',
    statusLabel: '已登记',
    source: 't80_runtime_test',
    sourceMessage: '',
    createdBy: 'user_admin',
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey,
    version: 1,
    createdAt,
    updatedAt: createdAt
  };
}

function trustedContext(store, userId) {
  const actor = store.users.find((item) => item.id === userId);
  const session = store.sessions[0];
  const context = buildTrustedAccessContext(store, actor, session.id);
  return {
    ...context,
    enterpriseId: session.enterpriseId,
    requestId: `t80-persistence-${userId}`,
    ipAddress: '127.0.0.1',
    userAgent: 'node-test'
  };
}

function postgresT80Task({
  id,
  idempotencyKey,
  fingerprint,
  state = EXECUTION.state
}) {
  return {
    id,
    organizationId: 'org_demo',
    enterpriseId: 'enterprise_demo',
    type: 'invoice',
    title: '开票申请与资料审核',
    summary: '',
    status: 'created',
    statusLabel: '已登记',
    source: 't80_test',
    sourceMessage: '',
    createdBy: 'user_admin',
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey,
    version: 1,
    configurationSnapshot: structuredClone(SNAPSHOT),
    t80Execution: {
      ...structuredClone(EXECUTION),
      id: `t80_execution_${id}`,
      taxTaskId: id,
      idempotencyKey,
      idempotencyFingerprint: fingerprint,
      state: structuredClone(state)
    },
    createdAt: '2026-07-30T08:00:00.000Z',
    updatedAt: '2026-07-30T08:00:00.000Z'
  };
}

function postgresT80Row({
  id,
  idempotencyKey,
  fingerprint,
  state
}) {
  const task = postgresT80Task({ id, idempotencyKey, fingerprint, state });
  return {
    id: task.id,
    organization_id: task.organizationId,
    enterprise_id: task.enterpriseId,
    type: task.type,
    title: task.title,
    summary: task.summary,
    status: task.status,
    status_label: task.statusLabel,
    source: task.source,
    source_message: task.sourceMessage,
    created_by: task.createdBy,
    reviewed_by: task.reviewedBy,
    reviewed_at: task.reviewedAt,
    idempotency_key: task.idempotencyKey,
    version: task.version,
    state_model_version: 'legacy',
    task_state_json: '{}',
    state_projection_status: 'legacy_unverified',
    configuration_snapshot_json: JSON.stringify(task.configurationSnapshot),
    t80_workflow_id: task.t80Execution.workflowId,
    t80_agent_id: task.t80Execution.agentId,
    t80_business_period: task.t80Execution.businessPeriod,
    t80_idempotency_fingerprint: task.t80Execution.idempotencyFingerprint,
    t80_workflow_state_json: JSON.stringify(task.t80Execution.state),
    created_at: task.createdAt,
    updated_at: task.updatedAt
  };
}
