import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore } from './logic.js';
import { createStoreStorage } from './storage.js';
import { createTaskOsQueue, queueMetrics } from './task-os/queue.js';
import { createTaskStateV2 } from '../../../packages/api-contract/src/task-state-v2.js';

test('Task OS queue enforces global and per-tenant concurrency', async () => {
  const store = createInitialStore();
  const context = contextFor(store);
  const otherContext = { ...context, organizationId: 'tenant_other', enterpriseId: 'enterprise_other' };
  const now = fixedClock('2026-06-20T00:00:00.000Z');
  const queue = createTaskOsQueue({ globalConcurrency: 2, tenantConcurrency: 1, now });
  const taskA1 = taskFor(context, 'task_a1', 'idem-a1');
  const taskA2 = taskFor(context, 'task_a2', 'idem-a2');
  const taskB = taskFor(otherContext, 'task_b1', 'idem-b1');
  store.taxTasks.push(taskA1, taskA2, taskB);
  queue.enqueue(store, context, { task: taskA1, jobType: 'test', idempotencyKey: 'idem-a1' });
  queue.enqueue(store, context, { task: taskA2, jobType: 'test', idempotencyKey: 'idem-a2' });
  queue.enqueue(store, otherContext, { task: taskB, jobType: 'test', idempotencyKey: 'idem-b1' });
  const started = [];
  const result = await queue.runDueJobs(store, {
    test: async (job) => {
      started.push(`${job.organizationId}:${job.taskId}`);
      return { done: true };
    }
  });
  assert.equal(result.selected, 2);
  assert.equal(started.filter((item) => item.startsWith(context.organizationId)).length, 1);
  assert.equal(started.filter((item) => item.startsWith(otherContext.organizationId)).length, 1);
  assert.equal(queueMetrics(store).queued, 1);
});

test('Task OS queue is idempotent and retries with exponential backoff before manual handoff', async () => {
  const store = createInitialStore();
  const context = contextFor(store);
  const now = fixedClock('2026-06-20T00:00:00.000Z');
  const queue = createTaskOsQueue({ maxAttempts: 2, baseDelayMs: 1000, now });
  const task = taskFor(context, 'task_retry', 'idem-retry');
  task.stateModelVersion = 'v2';
  task.stateProjectionStatus = 'v2_active';
  task.stateV2 = createTaskStateV2({
    lifecycleType: 'periodic_service',
    businessStage: 'period_plan',
    owner: {
      actorType: 'human',
      userId: context.actorUserId,
      role: 'finance_operator',
      organizationId: context.organizationId
    }
  });
  store.taxTasks.push(task);
  const first = queue.enqueue(store, context, {
    task,
    jobType: 'retrying',
    idempotencyKey: 'same-key',
    maxAttempts: 2
  });
  const duplicate = queue.enqueue(store, context, {
    task,
    jobType: 'retrying',
    idempotencyKey: 'same-key',
    maxAttempts: 2
  });
  assert.equal(first.job.id, duplicate.job.id);
  assert.equal(duplicate.duplicate, true);

  const failedOnce = await queue.runDueJobs(store, {
    retrying: async () => {
      throw new Error('upstream timeout');
    }
  });
  assert.equal(failedOnce.failed, 1);
  assert.equal(first.job.status, 'queued');
  assert.equal(first.job.attemptCount, 1);
  assert.equal(first.job.nextRunAt, '2026-06-20T00:00:01.000Z');
  assert.equal(task.status, 'created');
  assert.equal(task.stateV2.exceptionStatus, 'warning');
  assert.equal(store.taxTaskEvents.some((event) => event.after.taskStateV2Event?.eventType === 'retried'), true);

  now.advance(1000);
  const failedTwice = await queue.runDueJobs(store, {
    retrying: async () => {
      throw new Error('upstream timeout again');
    }
  });
  assert.equal(failedTwice.failed, 1);
  assert.equal(first.job.status, 'failed');
  assert.equal(first.job.attemptCount, 2);
  assert.equal(task.status, 'failed');
  assert.match(task.statusLabel, /人工接管/);
  assert.equal(task.stateV2.mainStatus, 'paused');
  assert.equal(task.stateV2.exceptionStatus, 'failed');
  assert.equal(task.stateV2.waitingReason, 'waiting_manual_operation');
  assert.equal(store.efficiencyEvents.some((event) => event.source === 'task_os_queue'), true);
  const audit = store.auditLogs.find((item) => item.action === 'task_queue:manual_handoff_required');
  assert.ok(audit);
  const handoff = JSON.parse(audit.detail).manualHandoff;
  assert.equal(handoff.operatorId, context.actorUserId);
  assert.equal(handoff.reasonCode, 'TASK_QUEUE_RETRY_EXHAUSTED');
  assert.equal(handoff.originalRequest.requestType, 'task_queue');
  assert.equal(handoff.originalRequest.resourceId, task.id);
  assert.equal(handoff.finalStatus, 'pending_manual');
});

test('Task OS queue jobs persist through structured SQLite storage', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-os-queue-'));
  const previousPath = process.env.SQLITE_DATABASE_PATH;
  process.env.SQLITE_DATABASE_PATH = path.join(tempDir, 'queue.sqlite');
  const storage = createStoreStorage({ dataDir: tempDir });
  try {
    const store = createInitialStore();
    const context = contextFor(store);
    const task = taskFor(context, 'task_persisted_queue', 'idem-persisted');
    store.taxTasks.push(task);
    const queue = createTaskOsQueue({ now: fixedClock('2026-06-20T00:00:00.000Z') });
    queue.enqueue(store, context, {
      task,
      jobType: 'persisted',
      idempotencyKey: 'persisted-key',
      payload: { retryable: true }
    });
    await storage.write(store);
    const reloaded = await storage.read();
    assert.equal(reloaded.taskQueueJobs.length, 1);
    assert.equal(reloaded.taskQueueJobs[0].organizationId, context.organizationId);
    assert.equal(reloaded.taskQueueJobs[0].jobType, 'persisted');
    assert.equal(reloaded.taskQueueJobs[0].payload.retryable, true);
  } finally {
    storage.close();
    if (previousPath === undefined) delete process.env.SQLITE_DATABASE_PATH;
    else process.env.SQLITE_DATABASE_PATH = previousPath;
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

function contextFor(store) {
  const user = store.users.find((item) => item.id === 'user_service') || store.users[0];
  const enterprise = store.enterprises[0];
  return {
    organizationId: user.organizationId,
    tenantId: user.organizationId,
    enterpriseId: enterprise.id,
    allowedEnterpriseIds: [enterprise.id],
    actorUserId: user.id,
    requestId: 'queue-test'
  };
}

function taskFor(context, id, idempotencyKey) {
  return {
    id,
    organizationId: context.organizationId,
    enterpriseId: context.enterpriseId,
    type: 'invoice',
    title: '队列测试任务',
    summary: '仅用于队列测试',
    status: 'created',
    statusLabel: '已登记',
    source: 'test',
    sourceMessage: 'test',
    createdBy: context.actorUserId,
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey,
    version: 1,
    createdAt: '2026-06-20T00:00:00.000Z',
    updatedAt: '2026-06-20T00:00:00.000Z'
  };
}

function fixedClock(initial) {
  let current = new Date(initial).getTime();
  const clock = () => new Date(current);
  clock.advance = (ms) => {
    current += ms;
  };
  return clock;
}
