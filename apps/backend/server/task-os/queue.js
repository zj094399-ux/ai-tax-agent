import crypto from 'node:crypto';
import { recordEfficiencyEvent } from '../efficiency/metrics.js';
import { buildManualHandoffAuditDetails } from '../manual-handoff/audit.js';
import { appendAuthorizationAudit } from '../security/access-context.js';
import {
  applySystemTaskStateV2Transition,
  isTaskStateV2
} from '../task-state-v2/runtime.js';

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 1000;

export class TaskOsQueue {
  constructor({
    globalConcurrency = 4,
    tenantConcurrency = 2,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    now = () => new Date()
  } = {}) {
    this.globalConcurrency = positiveInteger(globalConcurrency, 4);
    this.tenantConcurrency = positiveInteger(tenantConcurrency, 2);
    this.maxAttempts = positiveInteger(maxAttempts, DEFAULT_MAX_ATTEMPTS);
    this.baseDelayMs = positiveInteger(baseDelayMs, DEFAULT_BASE_DELAY_MS);
    this.now = now;
  }

  enqueue(store, context, {
    task,
    jobType = 'task_os',
    idempotencyKey = '',
    payload = {},
    maxAttempts = this.maxAttempts
  } = {}) {
    ensureQueue(store);
    const organizationId = context?.organizationId || task?.organizationId || '';
    const enterpriseId = context?.enterpriseId || task?.enterpriseId || null;
    const normalizedKey = String(idempotencyKey || task?.idempotencyKey || '').slice(0, 180);
    const existing = store.taskQueueJobs.find((job) => {
      return job.organizationId === organizationId
        && job.enterpriseId === enterpriseId
        && job.jobType === jobType
        && job.idempotencyKey === normalizedKey;
    });
    if (existing) return { job: existing, duplicate: true };
    const timestamp = this.nowIso();
    const job = {
      id: `task_queue_${crypto.randomUUID()}`,
      organizationId,
      tenantId: organizationId,
      enterpriseId,
      taskId: task?.id || null,
      jobType,
      idempotencyKey: normalizedKey,
      status: 'queued',
      attemptCount: 0,
      maxAttempts: positiveInteger(maxAttempts, this.maxAttempts),
      nextRunAt: timestamp,
      lockedAt: null,
      lastError: '',
      payload: sanitizePayload(payload),
      createdAt: timestamp,
      updatedAt: timestamp
    };
    store.taskQueueJobs.unshift(job);
    appendTaskQueueEvent(store, context, job, 'task_queue:queued');
    return { job, duplicate: false };
  }

  async runInline(store, context, jobInput, handler) {
    const { job, duplicate } = this.enqueue(store, context, jobInput);
    if (duplicate && job.status === 'succeeded') {
      return { ok: true, duplicate: true, job, result: job.result || null };
    }
    const result = await this.runJob(store, context, job, handler);
    return { ...result, duplicate };
  }

  async runDueJobs(store, handlers = {}) {
    ensureQueue(store);
    const runnable = dueJobs(store.taskQueueJobs, this.now()).sort((left, right) => {
      return new Date(left.nextRunAt).getTime() - new Date(right.nextRunAt).getTime()
        || new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime();
    });
    const activeByTenant = new Map();
    const selected = [];
    for (const job of runnable) {
      if (selected.length >= this.globalConcurrency) break;
      const tenantActive = activeByTenant.get(job.organizationId) || 0;
      if (tenantActive >= this.tenantConcurrency) continue;
      selected.push(job);
      activeByTenant.set(job.organizationId, tenantActive + 1);
    }
    const results = await Promise.all(selected.map((job) => {
      const handler = handlers[job.jobType];
      if (typeof handler !== 'function') {
        return this.runJob(store, { organizationId: job.organizationId, enterpriseId: job.enterpriseId }, job, () => {
          throw new Error(`TASK_QUEUE_HANDLER_MISSING:${job.jobType}`);
        });
      }
      return this.runJob(store, { organizationId: job.organizationId, enterpriseId: job.enterpriseId }, job, handler);
    }));
    return {
      ok: true,
      selected: selected.length,
      succeeded: results.filter((item) => item.ok).length,
      failed: results.filter((item) => !item.ok).length,
      queued: queueMetrics(store).queued,
      results
    };
  }

  async runJob(store, context, job, handler) {
    const started = this.now();
    const before = { status: job.status, attemptCount: job.attemptCount };
    job.status = 'running';
    job.lockedAt = started.toISOString();
    job.attemptCount = Number(job.attemptCount || 0) + 1;
    job.updatedAt = job.lockedAt;
    appendTaskQueueEvent(store, context, job, 'task_queue:started', before);
    try {
      const result = await handler(job);
      job.status = 'succeeded';
      job.lockedAt = null;
      job.lastError = '';
      job.result = sanitizePayload(result || {});
      job.updatedAt = this.nowIso();
      appendTaskQueueEvent(store, context, job, 'task_queue:succeeded', before);
      recordQueueMetric(store, context, job, started, true);
      return { ok: true, job, result };
    } catch (error) {
      const message = String(error?.message || error || 'TASK_QUEUE_FAILED').slice(0, 500);
      job.lockedAt = null;
      job.lastError = message;
      const exhausted = job.attemptCount >= Number(job.maxAttempts || this.maxAttempts);
      if (exhausted) {
        job.status = 'failed';
        failLinkedTask(store, context, job, message);
      } else {
        job.status = 'queued';
        job.nextRunAt = new Date(started.getTime() + this.retryDelayMs(job.attemptCount)).toISOString();
        recordLinkedTaskRetry(store, context, job, message);
      }
      job.updatedAt = this.nowIso();
      appendTaskQueueEvent(store, context, job, exhausted ? 'task_queue:failed' : 'task_queue:retry_scheduled', before);
      recordQueueMetric(store, context, job, started, false);
      return { ok: false, job, error: message, retryScheduled: !exhausted };
    }
  }

  retryDelayMs(attemptCount) {
    return this.baseDelayMs * (2 ** Math.max(0, Number(attemptCount || 1) - 1));
  }

  nowIso() {
    return this.now().toISOString();
  }
}

export function createTaskOsQueue(options = {}) {
  return new TaskOsQueue(options);
}

export function queueMetrics(store) {
  ensureQueue(store);
  const counts = { queued: 0, running: 0, succeeded: 0, failed: 0 };
  for (const job of store.taskQueueJobs) {
    counts[job.status] = (counts[job.status] || 0) + 1;
  }
  return {
    depth: counts.queued,
    ...counts
  };
}

function dueJobs(jobs, referenceDate) {
  const nowMs = referenceDate.getTime();
  return jobs.filter((job) => {
    return job.status === 'queued' && new Date(job.nextRunAt || job.createdAt || 0).getTime() <= nowMs;
  });
}

function ensureQueue(store) {
  store.taskQueueJobs = Array.isArray(store.taskQueueJobs) ? store.taskQueueJobs : [];
}

function appendTaskQueueEvent(store, context, job, action, before = null) {
  store.taxTaskEvents = Array.isArray(store.taxTaskEvents) ? store.taxTaskEvents : [];
  if (!job.taskId) return;
  store.taxTaskEvents.unshift({
    id: `tax_task_event_${crypto.randomUUID()}`,
    taxTaskId: job.taskId,
    organizationId: job.organizationId,
    enterpriseId: job.enterpriseId,
    actorUserId: context?.actorUserId || 'task_os_queue',
    action: action.endsWith(':succeeded') ? 'confirmed' : 'updated',
    before,
    after: {
      taskQueueJobId: job.id,
      jobType: job.jobType,
      queueStatus: job.status,
      attemptCount: job.attemptCount,
      nextRunAt: job.nextRunAt,
      lastError: job.lastError
    },
    createdAt: new Date().toISOString()
  });
}

function failLinkedTask(store, context, job, reason) {
  const task = (store.taxTasks || []).find((item) => {
    return item.id === job.taskId
      && item.organizationId === job.organizationId
      && item.enterpriseId === job.enterpriseId;
  });
  if (!task) return;
  if (isTaskStateV2(task)) {
    applySystemTaskStateV2Transition(store, task, {
      ...context,
      actorUserId: context?.actorUserId || 'task_os_queue',
      role: 'task_queue'
    }, {
      eventType: 'escalated',
      reason: `队列重试超限：${reason}`,
      requestId: context?.requestId || job.id,
      patch: {
        mainStatus: 'paused',
        waitingReason: 'waiting_manual_operation',
        exceptionStatus: 'failed',
        executionMode: 'manual_intervention'
      }
    });
  }
  const before = { status: task.status, statusLabel: task.statusLabel };
  task.status = 'failed';
  task.statusLabel = '队列重试超限，等待人工接管';
  task.failureReason = reason;
  task.updatedAt = new Date().toISOString();
  task.version = Number(task.version || 1) + 1;
  appendTaskQueueEvent(store, context, job, 'task_queue:manual_handoff_required', before);
  const operatorId = context?.actorUserId || task.createdBy || 'task_os_queue';
  appendAuthorizationAudit(store, {
    context: { ...context, actorUserId: operatorId },
    enterpriseId: task.enterpriseId,
    action: 'task_queue:manual_handoff_required',
    resourceType: 'tax_task',
    resourceId: task.id,
    result: 'failed',
    details: buildManualHandoffAuditDetails({
      operatorId,
      reasonCode: 'TASK_QUEUE_RETRY_EXHAUSTED',
      reason,
      requestType: 'task_queue',
      requestId: context?.requestId || job.id,
      resourceId: task.id,
      summary: `jobType=${job.jobType};jobId=${job.id};attemptCount=${job.attemptCount}`,
      occurredAt: job.updatedAt || new Date().toISOString(),
      finalStatus: 'pending_manual'
    })
  });
}

function recordLinkedTaskRetry(store, context, job, reason) {
  const task = (store.taxTasks || []).find((item) => {
    return item.id === job.taskId
      && item.organizationId === job.organizationId
      && item.enterpriseId === job.enterpriseId;
  });
  if (!isTaskStateV2(task)) return;
  applySystemTaskStateV2Transition(store, task, {
    ...context,
    actorUserId: context?.actorUserId || 'task_os_queue',
    role: 'task_queue'
  }, {
    eventType: 'retried',
    reason: `队列失败，已安排重试：${reason}`,
    requestId: context?.requestId || job.id,
    patch: {
      exceptionStatus: 'warning'
    }
  });
}

function recordQueueMetric(store, context, job, started, succeeded) {
  recordEfficiencyEvent(store, {
    ...context,
    organizationId: context?.organizationId || job.organizationId,
    enterpriseId: context?.enterpriseId || job.enterpriseId
  }, {
    eventType: 'task_duration',
    taskId: job.taskId,
    source: 'task_os_queue',
    durationMs: Math.max(0, Date.now() - started.getTime()),
    humanInvolved: !succeeded && job.status === 'failed',
    handoff: !succeeded && job.status === 'failed',
    resolvedByAi: succeeded,
    payload: {
      jobId: job.id,
      jobType: job.jobType,
      queueStatus: job.status,
      attemptCount: job.attemptCount,
      queueDepth: queueMetrics(store).depth,
      lastError: job.lastError
    }
  });
}

function sanitizePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const serialized = JSON.stringify(payload);
  if (!serialized || serialized.length <= 2000) return JSON.parse(serialized || '{}');
  return { truncated: serialized.slice(0, 1900) };
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}
