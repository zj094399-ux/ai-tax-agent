import crypto from 'node:crypto';
import {
  createTaskStateV2,
  validateTaskStateV2
} from '../../../../packages/api-contract/src/task-state-v2.js';
import { capabilityForTask } from '../task-state-v2/runtime.js';

export const TASK_STATE_PILOT_CAPABILITIES = Object.freeze([
  'customer_service',
  'material_management',
  'bookkeeping_preparation',
  'invoice_processing',
  'filing_preparation',
  'review_center',
  'risk_monitoring',
  'service_coordination',
  'fee_management'
]);

export function buildTaskStatePilotReport(store, context, input = {}) {
  return buildTaskStatePilotReportFromFacts({
    organizations: store.organizations || [],
    settings: store.settings || {},
    rows: pilotRowsFromTasks(store.taxTasks || [])
  }, context, input);
}

export function buildTaskStatePilotReportFromFacts(facts, context, input = {}) {
  assertPlatformAdmin(context);
  const organizationId = required(input.organizationId, 'TASK_STATE_PILOT_ORGANIZATION_REQUIRED');
  const capabilityId = required(input.capabilityId, 'TASK_STATE_PILOT_CAPABILITY_REQUIRED');
  if (!TASK_STATE_PILOT_CAPABILITIES.includes(capabilityId)) {
    throw coded('TASK_STATE_PILOT_CAPABILITY_NOT_ALLOWED');
  }
  const organization = (facts.organizations || []).find((item) => item.id === organizationId);
  if (!organization || organization.status === 'deleted') {
    throw coded('TASK_STATE_PILOT_ORGANIZATION_NOT_FOUND');
  }
  const rows = (facts.rows || []).filter((row) => (
    row.organizationId === organizationId && row.capabilityId === capabilityId
  ));
  const summary = emptySummary();
  for (const row of rows) accumulate(summary, row, countOf(row));
  const whitelist = normalizeWhitelist(facts.settings?.taskStateV2CapabilityWhitelist);
  const organizationWhitelist = normalizeWhitelist(
    facts.settings?.taskStateV2OrganizationCapabilityWhitelist?.[organizationId]
  );
  const internalPilotActive = organizationWhitelist.includes(capabilityId);
  const blockers = [];
  if (whitelist.length) {
    blockers.push(blocker(
      'GLOBAL_WHITELIST_MUST_REMAIN_EMPTY',
      'V2 全局白名单必须保持为空，内部演练不能直接启用生产任务。'
    ));
  }
  if (!summary.total) {
    blockers.push(blocker(
      'NO_COMPARISON_TASKS',
      '当前范围没有可对照任务，请先准备脱敏或内部授权的试点样本。'
    ));
  }
  if (summary.comparisonMismatch) {
    blockers.push(blocker(
      'STATE_COMPARISON_MISMATCH',
      `存在 ${summary.comparisonMismatch} 项状态对照不一致，必须先人工核验。`
    ));
  }
  if (summary.manualVerificationRequired) {
    blockers.push(blocker(
      'MANUAL_VERIFICATION_REQUIRED',
      `存在 ${summary.manualVerificationRequired} 项状态需要人工核验。`
    ));
  }
  if (summary.formalResults) {
    blockers.push(blocker(
      'FORMAL_RESULTS_PRESENT',
      '当前范围包含正式财税结果，不允许作为内部安全演练样本。'
    ));
  }
  return {
    ok: true,
    mode: 'internal_rehearsal',
    generatedAt: validNow(input.now),
    scope: {
      organizationId,
      organizationName: safeOrganizationName(organization.name),
      capabilityId,
      dataPolicy: 'aggregate_only'
    },
    summary,
    blockers,
    readyForInternalRehearsal: blockers.length === 0,
    productionEnablementAllowed: false,
    externalExecutionEnabled: false,
    accountingWriteEnabled: false,
    internalPilotEnrollment: internalPilotActive ? 'active' : 'inactive',
    capabilityWhitelist: whitelist.length
      ? 'must_be_cleared'
      : internalPilotActive
        ? 'internal_pilot'
        : 'empty',
    dataDisclosure: 'organization_capability_aggregate_only'
  };
}

export function runTaskStatePilotSafetyRehearsal(store, context, input = {}) {
  assertPlatformAdmin(context);
  const capabilityId = required(input.capabilityId, 'TASK_STATE_PILOT_CAPABILITY_REQUIRED');
  if (!TASK_STATE_PILOT_CAPABILITIES.includes(capabilityId)) {
    throw coded('TASK_STATE_PILOT_CAPABILITY_NOT_ALLOWED');
  }
  const checks = [
    rejectionCheck('AI_CANNOT_OWN_TASK', 'TASK_STATE_HUMAN_OWNER_REQUIRED', () => {
      createTaskStateV2({
        ...baseState(),
        owner: { actorType: 'ai', userId: 'ai', role: 'assistant' }
      });
    }),
    rejectionCheck('SANDBOX_CANNOT_BE_FORMAL_RESULT', 'TASK_STATE_SANDBOX_FORMAL_RESULT_FORBIDDEN', () => {
      createTaskStateV2({
        ...baseState(),
        executionMode: 'provider_sandbox',
        isFormalResult: true
      });
    }),
    rejectionCheck('PRODUCTION_PROVIDER_REQUIRES_AUTHORIZATION', 'TASK_STATE_PRODUCTION_AUTHORIZATION_REQUIRED', () => {
      createTaskStateV2({
        ...baseState(),
        executionMode: 'provider_production',
        authorizationStatus: 'pending'
      });
    }),
    validationCheck('COMPLETED_DOES_NOT_IMPLY_FORMAL_RESULT', () => (
      validateTaskStateV2(createTaskStateV2({
        ...baseState(),
        mainStatus: 'completed',
        isFormalResult: false
      })).ok
    ))
  ];
  return {
    ok: checks.every((item) => item.passed),
    mode: 'dry_run',
    capabilityId,
    rehearsedAt: validNow(input.now),
    checks,
    persisted: false,
    externalApiCalled: false,
    accountingWritePerformed: false,
    productionEnablementAllowed: false,
    disclaimer: '安全演练只验证守卫，不代表允许生产启用。'
  };
}

export function taskStatePilotReportWithAudit(store, context, input = {}) {
  const report = buildTaskStatePilotReport(store, context, input);
  appendAudit(store, context, 'platform:task_state_pilot:report', report);
  return report;
}

export function taskStatePilotRehearsalWithAudit(store, context, input = {}) {
  const report = buildTaskStatePilotReport(store, context, input);
  const result = {
    ...runTaskStatePilotSafetyRehearsal(store, context, input),
    scope: report.scope,
    comparisonReady: report.readyForInternalRehearsal
  };
  appendAudit(store, context, 'platform:task_state_pilot:rehearse', result);
  return result;
}

function pilotRowsFromTasks(tasks) {
  return tasks.map((task) => {
    const state = task.stateV2 && typeof task.stateV2 === 'object' ? task.stateV2 : {};
    return {
      organizationId: String(task.organizationId || ''),
      capabilityId: capabilityForTask(task),
      stateModelVersion: String(task.stateModelVersion || 'legacy'),
      stateProjectionStatus: String(task.stateProjectionStatus || 'legacy_unverified'),
      mainStatus: String(state.mainStatus || ''),
      exceptionStatus: String(state.exceptionStatus || ''),
      isFormalResult: state.isFormalResult === true,
      count: 1
    };
  });
}

function accumulate(summary, row, count) {
  summary.total += count;
  if (row.stateProjectionStatus === 'v2_active') summary.v2Active += count;
  else if (row.stateProjectionStatus === 'comparison_mismatch') summary.comparisonMismatch += count;
  else if (row.stateProjectionStatus === 'manual_verification_required') {
    summary.manualVerificationRequired += count;
  } else summary.legacyUnverified += count;
  if (row.mainStatus === 'completed' && row.isFormalResult !== true) {
    summary.completedWithoutFormalResult += count;
  }
  if (row.isFormalResult === true) summary.formalResults += count;
  if (['blocked', 'failed'].includes(row.exceptionStatus)) summary.blockedOrFailed += count;
}

function emptySummary() {
  return {
    total: 0,
    v2Active: 0,
    legacyUnverified: 0,
    comparisonMismatch: 0,
    manualVerificationRequired: 0,
    completedWithoutFormalResult: 0,
    formalResults: 0,
    blockedOrFailed: 0
  };
}

function appendAudit(store, context, action, report) {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.auditLogs.unshift({
    id: `audit_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    actorUserId: context.actorUserId,
    sessionId: context.sessionId || null,
    action,
    resourceType: 'task_state_pilot',
    resourceId: report.scope?.organizationId || null,
    result: 'success',
    details: safeAuditDetails(report),
    createdAt: new Date().toISOString()
  });
}

export function safeTaskStatePilotAuditDetails(report) {
  return safeAuditDetails(report);
}

function safeAuditDetails(report) {
  return {
    organizationId: report.scope?.organizationId || '',
    capabilityId: report.scope?.capabilityId || report.capabilityId || '',
    total: Number(report.summary?.total || report.checks?.length || 0),
    blockerCount: Number(report.blockers?.length || report.checks?.filter((item) => !item.passed).length || 0),
    readyForInternalRehearsal: typeof report.readyForInternalRehearsal === 'boolean'
      ? report.readyForInternalRehearsal
      : report.ok === true
  };
}

function baseState() {
  return {
    lifecycleType: 'periodic_service',
    businessStage: 'material_collection',
    mainStatus: 'processing',
    waitingReason: null,
    reviewStatus: 'not_started',
    authorizationStatus: 'not_required',
    exceptionStatus: 'none',
    executionMode: 'ai_preparation',
    owner: {
      actorType: 'human',
      userId: 'pilot_human_owner',
      role: 'finance_operator',
      organizationId: 'pilot_internal'
    },
    evidence: [],
    isFormalResult: false,
    version: 1
  };
}

function rejectionCheck(name, expectedCode, operation) {
  try {
    operation();
    return { name, passed: false, expectedCode, observedCode: 'NO_ERROR' };
  } catch (error) {
    const observedCode = String(error?.code || error?.message || 'UNKNOWN');
    return { name, passed: observedCode === expectedCode, expectedCode, observedCode };
  }
}

function validationCheck(name, operation) {
  try {
    return { name, passed: operation() === true };
  } catch (error) {
    return { name, passed: false, observedCode: String(error?.code || error?.message || 'UNKNOWN') };
  }
}

function blocker(code, message) {
  return { code, message };
}

function countOf(row) {
  const count = Number(row.count || 0);
  return Number.isInteger(count) && count > 0 ? count : 1;
}

function normalizeWhitelist(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Set(values.map((item) => String(item || '').trim()).filter(Boolean))];
}

function validNow(value) {
  const timestamp = String(value || new Date().toISOString());
  return Number.isFinite(Date.parse(timestamp)) ? timestamp : new Date().toISOString();
}

function safeOrganizationName(value) {
  const name = String(value || '').trim();
  return name.slice(0, 160) || '机构';
}

function required(value, code) {
  const text = String(value || '').trim();
  if (!text || text.length > 160) throw coded(code);
  return text;
}

function assertPlatformAdmin(context) {
  if (!context?.roles?.includes('system_admin')) throw coded('PERMISSION_DENIED', 403);
}

function coded(code, httpStatus = 400) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
