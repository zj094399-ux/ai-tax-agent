import { monitorEventLoopDelay } from 'node:perf_hooks';
import fs from 'node:fs/promises';
import os from 'node:os';
import { createAlertProvider } from '../providers/alert-provider.js';
import {
  normalizeCorrelationId,
  normalizedTelemetryContext,
  sanitizeTelemetryText,
  sanitizeTelemetryValue
} from './sanitization.js';

export { normalizeCorrelationId } from './sanitization.js';

const counters = new Map();
const startedAt = Date.now();
const alertDispatches = new Map();
const alertFailureDispatches = new Map();
const alertDeliveredValues = new Map();
const occurrenceAlertCodes = new Set([
  'INTERNAL_SERVER_ERROR',
  'ASYNC_TASK_FAILED',
  'FRONTEND_CLIENT_ERROR',
  'API_TIMEOUT_RATE_HIGH',
  'DATABASE_POOL_EXHAUSTED',
  'DATABASE_ERROR_RATE_HIGH',
  'AI_ERROR_RATE_HIGH'
]);
const eventLoopDelayHistogram = monitorEventLoopDelay({ resolution: 20 });
eventLoopDelayHistogram.enable();
const fiveMinutesMs = 5 * 60 * 1000;
const admissionState = {
  active: { total: 0, standard: 0, critical: 0 },
  queued: { total: 0, standard: 0, critical: 0 },
  rejectionTotal: 0,
  criticalRejectionTotal: 0,
  waitSamples: [],
  durationSamples: [],
  events: []
};
let readinessStatus = 'unknown';
let resourceSnapshot = {
  processCpuPercent: 0,
  hostCpuPercent: 0,
  rssBytes: process.memoryUsage().rss,
  availableMemoryBytes: os.freemem(),
  diskAvailableBytes: null,
  sampledAt: new Date().toISOString()
};
let resourceHistory = [];
let resourceSampler = null;
let previousCpuSample = null;

export function incrementMetric(name, amount = 1) {
  counters.set(name, Number(counters.get(name) || 0) + amount);
}

export function updateAdmissionSnapshot(snapshot = {}) {
  admissionState.active = boundedLaneCounts(snapshot.active);
  admissionState.queued = boundedLaneCounts(snapshot.queued);
}

export function recordAdmissionRejection(fields = {}) {
  const event = boundedAdmissionEvent(fields, 'rejected');
  admissionState.rejectionTotal += 1;
  if (event.lane === 'critical') admissionState.criticalRejectionTotal += 1;
  appendBounded(admissionState.waitSamples, event.waitMs);
  appendAdmissionEvent(event);
}

export function recordAdmissionCompletion(fields = {}) {
  const event = boundedAdmissionEvent(fields, 'completed');
  appendBounded(admissionState.waitSamples, event.waitMs);
  appendBounded(admissionState.durationSamples, event.durationMs);
  appendAdmissionEvent(event);
}

export function updateReadinessStatus(status) {
  readinessStatus = ['ready', 'not_ready'].includes(status) ? status : 'unknown';
}

export function updateResourceSnapshot(snapshot = {}, now = Date.now()) {
  const sampledAt = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  resourceSnapshot = {
    processCpuPercent: boundedPercent(snapshot.processCpuPercent),
    hostCpuPercent: boundedPercent(snapshot.hostCpuPercent),
    rssBytes: boundedMetric(snapshot.rssBytes),
    availableMemoryBytes: boundedMetric(snapshot.availableMemoryBytes),
    diskAvailableBytes: optionalMetric(snapshot.diskAvailableBytes),
    sampledAt: new Date(sampledAt).toISOString()
  };
  if (resourceHistory.length && sampledAt < resourceHistory.at(-1).at) resourceHistory = [];
  resourceHistory.push({ at: sampledAt, hostCpuPercent: resourceSnapshot.hostCpuPercent });
  pruneResourceHistory(sampledAt);
}

export function startResourceSampler({
  intervalMs = Number(process.env.RESOURCE_SAMPLE_INTERVAL_MS || 30_000),
  diskPath = process.env.RESOURCE_DISK_PATH || '/'
} = {}) {
  if (resourceSampler) return resourceSampler.stop;
  const boundedInterval = Math.max(10_000, Math.min(300_000, Number(intervalMs) || 30_000));
  const sample = () => sampleResources(diskPath).catch(() => {
    updateResourceSnapshot({
      ...resourceSnapshot,
      rssBytes: process.memoryUsage().rss,
      availableMemoryBytes: os.freemem()
    });
  });
  const timer = setInterval(sample, boundedInterval);
  timer.unref?.();
  resourceSampler = {
    stop: () => {
      clearInterval(timer);
      resourceSampler = null;
    }
  };
  void sample();
  return resourceSampler.stop;
}

const MANUAL_EXECUTION_STATUSES = new Set([
  'approved_pending_manual_execution',
  'manual_executing',
  'receipt_uploaded',
  'receipt_reviewing',
  'receipt_rejected',
  'completed_with_evidence',
  'manual_execution_failed'
]);

export function getRuntimeMetrics(store = {}, context = null) {
  const attempts = store.businessExecutionAttempts || [];
  const approvals = store.approvals || [];
  const queueBacklog = approvals.filter((item) => item.currentState === 'pending_review').length
    + (store.taskQueueJobs || []).filter((item) => ['pending', 'queued', 'waiting'].includes(item.status)).length;
  const admission = admissionMetrics();
  const metrics = {
    requestTotal: value('request_total'),
    requestFailureTotal: value('request_failure_total'),
    externalCallTotal: attempts.filter((item) => item.externalApiCalled).length,
    externalCallFailureTotal: attempts.filter((item) => {
      return item.externalApiCalled && ['failed', 'timed_out', 'unknown'].includes(item.status);
    }).length,
    externalCallSuccessTotal: attempts.filter((item) => {
      return item.externalApiCalled && item.status === 'succeeded';
    }).length,
    vendorRateLimitTotal: attempts.filter((item) => item.errorCode === 'VENDOR_HTTP_429').length,
    manualReconciliationWaiting: attempts.filter((item) => {
      return item.status === 'manual_reconciliation_required';
    }).length,
    callbackSignatureFailureTotal: Number(store.runtimeSignals?.callbackSignatureFailures || 0),
    callbackReplayTotal: Number(store.runtimeSignals?.callbackReplays || 0),
    killSwitchOperationTotal: Number(store.runtimeSignals?.killSwitchOperations || 0),
    credentialLoadFailureTotal: Number(store.runtimeSignals?.credentialLoadFailures || 0),
    providerWhitelistDenialTotal: Number(store.runtimeSignals?.providerWhitelistDenials || 0),
    timeoutTotal: attempts.filter((item) => ['timed_out', 'unknown'].includes(item.status)).length,
    approvalWaiting: approvals.filter((item) => item.currentState === 'pending_review').length,
    executionCalling: attempts.filter((item) => item.status === 'calling').length,
    executionUnknown: attempts.filter((item) => item.status === 'unknown').length,
    tenantIsolationDenialTotal: value('tenant_isolation_denial_total'),
    permissionDenialTotal: value('permission_denial_total'),
    internalErrorTotal: value('internal_error_total'),
    asyncTaskErrorTotal: value('async_task_error_total'),
    frontendErrorTotal: value('frontend_error_total'),
    apiTimeoutTotal: value('api_timeout_total'),
    databasePoolExhaustionTotal: value('database_pool_exhaustion_total'),
    databaseErrorTotal: value('database_error_total'),
    aiErrorTotal: value('ai_error_total'),
    alertDispatchTotal: value('alert_dispatch_total'),
    alertDispatchFailureTotal: value('alert_dispatch_failure_total'),
    admission,
    resources: { ...resourceSnapshot },
    readiness: { status: readinessStatus },
    eventLoopDelay: readEventLoopDelay(),
    queueBacklog,
    manualExecution: buildManualExecutionMetrics(store, context),
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000)
  };
  return {
    ...metrics,
    activeAlerts: buildRuntimeAlerts(metrics)
  };
}

function readEventLoopDelay() {
  const hasSamples = eventLoopDelayHistogram.count > 0;
  const result = {
    p95Ms: hasSamples ? roundMilliseconds(eventLoopDelayHistogram.percentile(95)) : 0,
    maxMs: hasSamples ? roundMilliseconds(eventLoopDelayHistogram.max) : 0,
    meanMs: hasSamples ? roundMilliseconds(eventLoopDelayHistogram.mean) : 0
  };
  eventLoopDelayHistogram.reset();
  return result;
}

function roundMilliseconds(nanoseconds) {
  return Math.round((Number(nanoseconds) / 1_000_000) * 1000) / 1000;
}

export function buildManualExecutionMetrics(store = {}, context = null) {
  const visibleEnterpriseIds = context?.allowedEnterpriseIds instanceof Array
    ? new Set(context.allowedEnterpriseIds)
    : null;
  const organizationId = context?.organizationId || '';
  const scopedTask = (task) => {
    return (!organizationId || task.organizationId === organizationId)
      && (!visibleEnterpriseIds || visibleEnterpriseIds.has(task.enterpriseId));
  };
  const scopedEvidence = (record) => {
    return (!organizationId || record.organizationId === organizationId)
      && (!visibleEnterpriseIds || visibleEnterpriseIds.has(record.enterpriseId));
  };
  const tasks = (store.taxTasks || []).filter((task) => {
    return scopedTask(task) && MANUAL_EXECUTION_STATUSES.has(task.status);
  });
  const evidenceRecords = (store.executionEvidenceRecords || []).filter(scopedEvidence);
  const startedAuditByTask = new Map();
  for (const log of store.auditLogs || []) {
    if ((log.action === 'manual_execution:started' || log.action === 'manual_execution:start')
      && (!organizationId || (log.organizationId || log.tenantId) === organizationId)
      && (!visibleEnterpriseIds || visibleEnterpriseIds.has(log.enterpriseId))) {
      const existing = startedAuditByTask.get(log.resourceId);
      if (!existing || String(log.createdAt || '') < String(existing.createdAt || '')) {
        startedAuditByTask.set(log.resourceId, log);
      }
    }
  }

  const durations = evidenceRecords
    .map((record) => {
      const startedAt = parseTime(startedAuditByTask.get(record.taskId)?.createdAt);
      const completedAt = parseTime(record.executedAt || record.createdAt);
      if (!startedAt || !completedAt) return null;
      return Math.max(0, completedAt - startedAt);
    })
    .filter((item) => Number.isFinite(item));
  const reviewed = evidenceRecords.filter((record) => ['approved', 'rejected'].includes(record.reviewStatus));
  const rejected = evidenceRecords.filter((record) => record.reviewStatus === 'rejected');
  const receiptPendingReviewCount = evidenceRecords.filter((record) => {
    return ['uploaded', 'reviewing'].includes(record.reviewStatus);
  }).length;

  return {
    receiptPendingReviewCount,
    averageManualExecutionDurationMs: durations.length
      ? Math.round(durations.reduce((sum, item) => sum + item, 0) / durations.length)
      : 0,
    receiptRejectionRate: reviewed.length ? roundRate(rejected.length / reviewed.length) : 0,
    totalManualTasks: tasks.length,
    completedManualTasks: tasks.filter((task) => task.status === 'completed_with_evidence').length,
    completionRateByTenant: buildCompletionGroups(tasks, (task) => task.organizationId),
    completionRateByEnterprise: buildCompletionGroups(tasks, (task) => task.enterpriseId),
    completionRateByBusinessType: buildCompletionGroups(tasks, inferManualBusinessType)
  };
}

export function structuredLog(event, fields = {}, writer = console.log) {
  if (event === 'request_admission_rejected' || event === 'request_admission_completed') {
    const publicContext = normalizedTelemetryContext({
      requestId: fields.requestId,
      traceId: fields.traceId,
      release: fields.release,
      environment: fields.environment
    });
    const safeAdmission = sanitize({
      timestamp: new Date().toISOString(),
      event,
      ...publicContext,
      userId: publicContext.actorUserId,
      lane: fields.lane === 'critical' ? 'critical' : 'standard',
      routeTemplate: safeRouteTemplate(fields.routeTemplate),
      reason: safeAdmissionReason(fields.reason),
      waitMs: boundedMetric(fields.waitMs)
    });
    writer(JSON.stringify(safeAdmission));
    return safeAdmission;
  }
  const context = normalizedTelemetryContext(fields);
  const safe = sanitize({
    timestamp: new Date().toISOString(),
    event,
    ...context,
    userId: context.actorUserId,
    sourceRequestId: normalizeCorrelationId(fields.sourceRequestId),
    clientEventId: normalizeCorrelationId(fields.clientEventId),
    errorFingerprint: normalizeCorrelationId(fields.errorFingerprint),
    executionAttemptId: normalizeCorrelationId(fields.executionAttemptId),
    operation: boundedDiagnostic(fields.operation, 240),
    resultStatus: boundedDiagnostic(fields.resultStatus, 120),
    errorCode: stableErrorCode(fields.errorCode, ''),
    errorSummary: boundedDiagnostic(fields.errorSummary, 1000),
    errorStack: boundedDiagnostic(fields.errorStack, 8000)
  });
  (typeof writer === 'function' ? writer : console.log)(JSON.stringify(safe));
  return safe;
}

export function containsCredentialLeak(value) {
  const text = String(value || '');
  if (/-----BEGIN [A-Z ]+PRIVATE KEY-----/i.test(text)) return true;
  if (/bearer\s+(?!\[redacted\])\S+/i.test(text)) return true;
  const credentialPattern = /\b(password|passphrase|client[_-]?secret|secret|token|api[_-]?key|credential|cookie|authorization|certificate|private[_-]?key)\b["']?\s*[:=]\s*["']?([^"',\s;}]+)/gi;
  for (const match of text.matchAll(credentialPattern)) {
    if (String(match[2] || '').toLowerCase() !== '[redacted]') return true;
  }
  return false;
}

export async function dispatchRuntimeAlerts(
  metrics,
  env = process.env,
  fetchImpl = fetch,
  options = {}
) {
  const alerts = Array.isArray(metrics?.activeAlerts) ? metrics.activeAlerts : [];
  if (alerts.length === 0) return { sent: false, reason: 'NO_ACTIVE_ALERTS' };

  const cooldownMs = boundedNumber(env.ALERT_DISPATCH_COOLDOWN_MS, 30_000, 3_600_000, 300_000);
  const failureCooldownMs = boundedNumber(
    env.ALERT_FAILURE_COOLDOWN_MS,
    1_000,
    300_000,
    60_000
  );
  const injectedNow = typeof options.now === 'function' ? Number(options.now()) : Number.NaN;
  const now = Number.isFinite(injectedNow) ? injectedNow : Date.now();
  const newOccurrences = alerts.filter((alert) => (
    !occurrenceAlertCodes.has(alert.code)
    || Number(alert.value || 0) > Number(alertDeliveredValues.get(alert.code) || 0)
  ));
  if (!newOccurrences.length) {
    return { sent: false, reason: 'NO_NEW_ALERT_OCCURRENCE' };
  }
  const dispatchable = newOccurrences.filter((alert) => {
    const previousSuccess = alertDispatches.get(alert.code) || 0;
    const previousFailure = alertFailureDispatches.get(alert.code) || 0;
    return now - previousSuccess >= cooldownMs && now - previousFailure >= failureCooldownMs;
  });
  if (!dispatchable.length) return { sent: false, reason: 'ALERT_COOLDOWN' };
  const provider = createAlertProvider({ env, fetchImpl });
  const context = options.context || {};
  const trustedContext = {
    ...normalizedTelemetryContext(context),
    ...(normalizeCorrelationId(context.sourceRequestId)
      ? { sourceRequestId: normalizeCorrelationId(context.sourceRequestId) }
      : {}),
    ...(normalizeCorrelationId(context.clientEventId)
      ? { clientEventId: normalizeCorrelationId(context.clientEventId) }
      : {}),
    ...(normalizeCorrelationId(context.errorFingerprint)
      ? { errorFingerprint: normalizeCorrelationId(context.errorFingerprint) }
      : {})
  };
  const result = await provider.dispatch(
    dispatchable.map((alert) => ({ ...trustedContext, ...alert }))
  );
  if (!result.sent) {
    for (const alert of dispatchable) alertFailureDispatches.set(alert.code, now);
    incrementMetric('alert_dispatch_failure_total');
    const source = dispatchable[0] || {};
    structuredLog('runtime_alert_dispatch_failed', {
      ...source,
      release: env.RELEASE_TAG || env.APP_RELEASE || env.GIT_SHA,
      environment: env.ZHANGLING_DEPLOYMENT_TARGET || env.NODE_ENV,
      operation: 'observability.alert_dispatch',
      resultStatus: 'failed',
      errorCode: stableErrorCode(result.errorCode || result.reason, 'ALERT_DISPATCH_FAILED')
    }, options.logWriter);
    return result;
  }
  for (const alert of dispatchable) {
    alertDispatches.set(alert.code, now);
    alertFailureDispatches.delete(alert.code);
    if (occurrenceAlertCodes.has(alert.code)) {
      alertDeliveredValues.set(alert.code, Number(alert.value || 0));
    }
  }
  incrementMetric('alert_dispatch_total', dispatchable.length);
  return { sent: true, count: dispatchable.length };
}

function buildCompletionGroups(tasks, keyFn) {
  const groups = {};
  for (const task of tasks) {
    const key = String(keyFn(task) || 'unknown');
    groups[key] = groups[key] || { total: 0, completed: 0, completionRate: 0 };
    groups[key].total += 1;
    if (task.status === 'completed_with_evidence') groups[key].completed += 1;
  }
  for (const group of Object.values(groups)) {
    group.completionRate = group.total ? roundRate(group.completed / group.total) : 0;
  }
  return groups;
}

function inferManualBusinessType(task = {}) {
  if (task.type === 'invoice') return 'invoice';
  if (task.type === 'bookkeeping') return 'bookkeeping';
  if (task.type === 'tax' && /做账|记账|凭证|流水/.test(`${task.title || ''} ${task.summary || ''}`)) return 'bookkeeping';
  if (task.type === 'tax' || task.type === 'tax_filing') return 'tax_filing';
  if (task.type === 'invoice_verification') return 'invoice_verification';
  return task.type || 'unknown';
}

function parseTime(value) {
  const time = Date.parse(String(value || ''));
  return Number.isFinite(time) ? time : null;
}

function roundRate(value) {
  return Math.round(value * 10000) / 10000;
}

function value(name) {
  return Number(counters.get(name) || 0);
}

function buildRuntimeAlerts(metrics) {
  const alerts = [];
  addAlert(alerts, metrics.internalErrorTotal, threshold('ALERT_INTERNAL_ERROR_THRESHOLD', 1), 'INTERNAL_SERVER_ERROR');
  addAlert(alerts, metrics.asyncTaskErrorTotal, threshold('ALERT_ASYNC_TASK_ERROR_THRESHOLD', 1), 'ASYNC_TASK_FAILED');
  addAlert(alerts, metrics.frontendErrorTotal, threshold('ALERT_FRONTEND_ERROR_THRESHOLD', 1), 'FRONTEND_CLIENT_ERROR');
  addAlert(alerts, metrics.apiTimeoutTotal, threshold('ALERT_API_TIMEOUT_THRESHOLD', 5), 'API_TIMEOUT_RATE_HIGH');
  addAlert(alerts, metrics.databasePoolExhaustionTotal, threshold('ALERT_DB_POOL_THRESHOLD', 1), 'DATABASE_POOL_EXHAUSTED');
  addAlert(alerts, metrics.databaseErrorTotal, threshold('ALERT_DATABASE_ERROR_THRESHOLD', 1), 'DATABASE_ERROR_RATE_HIGH');
  addAlert(alerts, metrics.aiErrorTotal, threshold('ALERT_AI_ERROR_THRESHOLD', 3), 'AI_ERROR_RATE_HIGH');
  addAlert(alerts, metrics.queueBacklog, threshold('ALERT_QUEUE_BACKLOG_THRESHOLD', 20), 'QUEUE_BACKLOG_HIGH');
  if (metrics.admission.fiveMinute.standardRejectionRate > 0.05) {
    alerts.push({
      code: 'STANDARD_ADMISSION_REJECTION_RATE_HIGH',
      severity: 'critical',
      value: metrics.admission.fiveMinute.standardRejectionRate,
      threshold: 0.05
    });
  }
  addAlert(alerts, metrics.admission.fiveMinute.criticalRejected, 1, 'CRITICAL_ADMISSION_REJECTED');
  if (hostCpuSustainedHigh()) {
    alerts.push({ code: 'HOST_CPU_SUSTAINED_HIGH', severity: 'critical', value: metrics.resources.hostCpuPercent, threshold: 90 });
  }
  if (metrics.resources.availableMemoryBytes < 1024 ** 3) {
    alerts.push({ code: 'HOST_MEMORY_LOW', severity: 'critical', value: metrics.resources.availableMemoryBytes, threshold: 1024 ** 3 });
  }
  if (metrics.resources.diskAvailableBytes !== null
    && metrics.resources.diskAvailableBytes < 15 * 1024 ** 3) {
    alerts.push({ code: 'DISK_SPACE_LOW', severity: 'critical', value: metrics.resources.diskAvailableBytes, threshold: 15 * 1024 ** 3 });
  }
  return alerts;
}

function admissionMetrics(now = Date.now()) {
  pruneAdmissionEvents(now);
  const standard = admissionState.events.filter((event) => event.lane === 'standard');
  const standardRejected = standard.filter((event) => event.outcome === 'rejected').length;
  const criticalRejected = admissionState.events.filter((event) => (
    event.lane === 'critical' && event.outcome === 'rejected'
  )).length;
  return {
    active: { ...admissionState.active },
    queued: { ...admissionState.queued },
    rejectionTotal: admissionState.rejectionTotal,
    criticalRejectionTotal: admissionState.criticalRejectionTotal,
    waitP95Ms: percentile95(admissionState.waitSamples),
    durationP95Ms: percentile95(admissionState.durationSamples),
    fiveMinute: {
      standardTotal: standard.length,
      standardRejected,
      standardRejectionRate: standard.length ? roundRate(standardRejected / standard.length) : 0,
      criticalRejected
    }
  };
}

function boundedLaneCounts(value = {}) {
  return {
    total: boundedMetric(value.total),
    standard: boundedMetric(value.standard),
    critical: boundedMetric(value.critical)
  };
}

function boundedAdmissionEvent(fields, outcome) {
  return {
    at: Number.isFinite(Number(fields.now)) ? Number(fields.now) : Date.now(),
    outcome,
    lane: fields.lane === 'critical' ? 'critical' : 'standard',
    routeTemplate: safeRouteTemplate(fields.routeTemplate),
    reason: safeAdmissionReason(fields.reason),
    waitMs: boundedMetric(fields.waitMs),
    durationMs: boundedMetric(fields.durationMs)
  };
}

function appendAdmissionEvent(event) {
  admissionState.events.push(event);
  admissionState.events.sort((left, right) => left.at - right.at);
  pruneAdmissionEvents(Date.now());
  if (admissionState.events.length > 2048) admissionState.events.splice(0, admissionState.events.length - 2048);
}

function pruneAdmissionEvents(now) {
  const cutoff = now - fiveMinutesMs;
  admissionState.events = admissionState.events.filter((event) => event.at >= cutoff);
}

function appendBounded(collection, value) {
  collection.push(boundedMetric(value));
  if (collection.length > 512) collection.splice(0, collection.length - 512);
}

function percentile95(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)];
}

function boundedMetric(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.round(number)) : 0;
}

function optionalMetric(value) {
  return value === null || value === undefined || value === '' ? null : boundedMetric(value);
}

function boundedPercent(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number * 1000) / 1000)) : 0;
}

function safeRouteTemplate(value) {
  const text = String(value || 'other');
  return /^(?:\/api\/[a-z0-9*/-]+|other)$/i.test(text) ? text.slice(0, 160) : 'other';
}

function safeAdmissionReason(value) {
  const reason = String(value || '');
  return ['queue_full', 'queue_timeout', 'aborted', 'capacity_unavailable'].includes(reason) ? reason : '';
}

function pruneResourceHistory(now) {
  const cutoff = now - fiveMinutesMs;
  while (resourceHistory.length > 1 && resourceHistory[1].at <= cutoff) resourceHistory.shift();
  if (resourceHistory.length > 512) resourceHistory.splice(0, resourceHistory.length - 512);
}

function hostCpuSustainedHigh(now = Date.now()) {
  pruneResourceHistory(now);
  if (resourceHistory.length < 2 || resourceHistory[0].at > now - fiveMinutesMs) return false;
  return resourceHistory.every((sample) => sample.hostCpuPercent > 90);
}

async function sampleResources(diskPath) {
  const now = Date.now();
  const processCpu = process.cpuUsage();
  const hostCpu = hostCpuTotals();
  let processCpuPercent = 0;
  let hostCpuPercent = 0;
  if (previousCpuSample) {
    const elapsedMicros = Math.max(1, (now - previousCpuSample.at) * 1000);
    const usedMicros = (processCpu.user - previousCpuSample.process.user)
      + (processCpu.system - previousCpuSample.process.system);
    processCpuPercent = (usedMicros / elapsedMicros) * 100;
    const totalDelta = hostCpu.total - previousCpuSample.host.total;
    const idleDelta = hostCpu.idle - previousCpuSample.host.idle;
    hostCpuPercent = totalDelta > 0 ? ((totalDelta - idleDelta) / totalDelta) * 100 : 0;
  }
  previousCpuSample = { at: now, process: processCpu, host: hostCpu };
  const stats = await fs.statfs(diskPath);
  updateResourceSnapshot({
    processCpuPercent,
    hostCpuPercent,
    rssBytes: process.memoryUsage().rss,
    availableMemoryBytes: os.freemem(),
    diskAvailableBytes: Number(stats.bavail) * Number(stats.bsize)
  }, now);
}

function hostCpuTotals() {
  return os.cpus().reduce((totals, cpu) => {
    totals.idle += Number(cpu.times.idle || 0);
    totals.total += Object.values(cpu.times).reduce((sum, value) => sum + Number(value || 0), 0);
    return totals;
  }, { idle: 0, total: 0 });
}

function addAlert(alerts, value, limit, code) {
  if (value < limit) return;
  alerts.push({ code, severity: 'critical', value, threshold: limit });
}

function threshold(name, fallback) {
  const configured = Number(process.env[name]);
  return Number.isFinite(configured) && configured > 0 ? configured : fallback;
}

function boundedNumber(value, minimum, maximum, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(minimum, Math.min(maximum, Math.trunc(number))) : fallback;
}

function sanitize(value) {
  return sanitizeTelemetryValue(value);
}

function boundedDiagnostic(value, maximumLength) {
  return sanitizeTelemetryText(String(value ?? '').slice(0, maximumLength));
}

function stableErrorCode(value, fallback = 'UNKNOWN_ERROR') {
  const text = String(value ?? '').trim().toUpperCase();
  return /^[A-Z][A-Z0-9_]{0,119}$/.test(text) ? text : fallback;
}
