import crypto from 'node:crypto';
import {
  appendAuthorizationAudit,
  canAccessEnterprise
} from '../security/access-context.js';
import { normalizeAgentType } from '../agents/fixed-agent-registry.js';

export const AGENT_EVALUATION_VERSION = '2026-07-07.p7-04-06.agent-evaluation.v1';

export const AGENT_EVALUATION_OUTCOMES = Object.freeze({
  ADOPTED: 'adopted',
  MODIFIED: 'modified',
  REJECTED: 'rejected',
  HANDOFF: 'handoff',
  FAILED: 'failed',
  PENDING: 'pending'
});

export const AGENT_PILOT_REVIEW_DECISIONS = Object.freeze({
  READY_FOR_LIMITED_EXPANSION: 'ready_for_limited_expansion',
  NEEDS_ITERATION: 'needs_iteration',
  INSUFFICIENT_DATA: 'insufficient_data'
});

export const DEFAULT_AGENT_PILOT_REVIEW_THRESHOLDS = Object.freeze({
  minimumRunCount: 1,
  minimumAdoptionRateBasisPoints: 8000,
  maximumRejectionRateBasisPoints: 1000,
  maximumHandoffRateBasisPoints: 2000,
  minimumPostingSuccessRateBasisPoints: 9000,
  maximumAverageDurationMs: 60 * 60 * 1000
});

const EVALUATION_READ_ROLES = Object.freeze([
  'system_admin',
  'organization_admin',
  'finance_operator',
  'accounting_operator',
  'reviewer'
]);

const EVALUATION_WRITE_ROLES = Object.freeze([
  'system_admin',
  'organization_admin',
  'finance_operator',
  'reviewer'
]);

export function createAgentRunEvaluation(store, context, input = {}) {
  ensureCollections(store);
  assertRole(context, EVALUATION_WRITE_ROLES);
  const idempotencyKey = requiredText(input.idempotencyKey, 'IDEMPOTENCY_KEY', 180);
  const source = resolveEvaluationSource(store, context, input);
  const duplicate = store.agentRunEvaluations.find((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === source.enterpriseId
      && item.idempotencyKey === idempotencyKey;
  });
  if (duplicate) return { ok: true, duplicate: true, run: duplicate };

  const timing = normalizeTiming(input, source);
  const humanReview = normalizeHumanReview(input.humanReview || {}, source);
  const run = {
    agentRunId: newId('agent_run'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: source.enterpriseId,
    accountBookId: source.accountBookId,
    period: source.period,
    agentType: source.agentType,
    taskType: source.workflowType || cleanText(input.taskType || 'unknown', 80),
    status: source.status,
    outcome: inferOutcome(source, humanReview),
    idempotencyKey,
    workflowProposalId: source.workflowProposalId,
    workflowWorkItemId: source.workflowWorkItemId,
    aiArtifactIds: source.aiArtifacts.map((artifact) => artifact.artifactId),
    toolCallIds: source.toolCalls.map((call) => call.toolCallId),
    knowledgeReferenceIds: source.knowledgeReferences.map((reference) => reference.referenceId),
    sourceRefs: source.sourceRefs,
    businessCommandId: source.businessCommand?.businessCommandId || '',
    approvalRequestId: source.approvalRequest?.approvalRequestId || '',
    executionRecordId: source.executionRecord?.executionRecordId || '',
    voucherEntryIds: source.voucherEntries.map((entry) => entry.voucherEntryId),
    ledgerEntryCount: source.ledgerEntries.length,
    statementCount: source.statements.length,
    metrics: {
      inputSourceCount: source.sourceRefs.length,
      usableKnowledgeReferenceCount: source.knowledgeReferences.filter((reference) => reference.usable !== false).length,
      toolCallCount: source.toolCalls.length,
      aiArtifactCount: source.aiArtifacts.length,
      voucherDraftCount: source.aiArtifacts.filter((artifact) => artifact.outputType === 'voucher_draft').length,
      postedVoucherCount: source.voucherEntries.length,
      ledgerEntryCount: source.ledgerEntries.length,
      statementCount: source.statements.length,
      manualEditCount: nonNegativeInteger(input.manualEditCount ?? humanReview.manualEditCount ?? 0, 'MANUAL_EDIT_COUNT'),
      riskFindingCount: nonNegativeInteger(input.riskFindingCount ?? inferredRiskFindingCount(source), 'RISK_FINDING_COUNT'),
      durationMs: timing.durationMs
    },
    humanReview,
    startedAt: timing.startedAt,
    completedAt: timing.completedAt,
    createdBy: context.actorUserId,
    createdAt: now(),
    evaluationVersion: AGENT_EVALUATION_VERSION
  };
  store.agentRunEvaluations.unshift(run);
  appendEvaluationAudit(store, context, run, 'agent_evaluation:run_recorded', {
    outcome: run.outcome,
    toolCallCount: run.metrics.toolCallCount,
    postedVoucherCount: run.metrics.postedVoucherCount
  });
  return { ok: true, duplicate: false, run };
}

export function listAgentRunEvaluationsForContext(store, context, filters = {}) {
  ensureCollections(store);
  assertRole(context, EVALUATION_READ_ROLES);
  const allowedEnterpriseIds = new Set(context.allowedEnterpriseIds || []);
  return store.agentRunEvaluations.filter((run) => {
    return run.organizationId === context.organizationId
      && allowedEnterpriseIds.has(run.enterpriseId)
      && (!filters.enterpriseId || run.enterpriseId === filters.enterpriseId)
      && (!filters.accountBookId || run.accountBookId === filters.accountBookId)
      && (!filters.agentType || run.agentType === filters.agentType)
      && (!filters.taskType || run.taskType === filters.taskType)
      && (!filters.outcome || run.outcome === filters.outcome)
      && (!filters.period || run.period === filters.period);
  });
}

export function getAgentRunEvaluationForContext(store, context, agentRunId) {
  ensureCollections(store);
  assertRole(context, EVALUATION_READ_ROLES);
  const run = store.agentRunEvaluations.find((item) => item.agentRunId === requiredText(agentRunId, 'AGENT_RUN_ID', 120));
  if (!run || run.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, run.enterpriseId)) {
    throw codedError('AGENT_RUN_EVALUATION_NOT_FOUND');
  }
  return run;
}

export function buildAgentEvaluationMetrics(store, context, filters = {}) {
  const runs = listAgentRunEvaluationsForContext(store, context, filters);
  const totals = runs.reduce((result, run) => {
    result.toolCallCount += run.metrics.toolCallCount || 0;
    result.aiArtifactCount += run.metrics.aiArtifactCount || 0;
    result.voucherDraftCount += run.metrics.voucherDraftCount || 0;
    result.postedVoucherCount += run.metrics.postedVoucherCount || 0;
    result.ledgerEntryCount += run.metrics.ledgerEntryCount || 0;
    result.statementCount += run.metrics.statementCount || 0;
    result.manualEditCount += run.metrics.manualEditCount || 0;
    result.riskFindingCount += run.metrics.riskFindingCount || 0;
    result.durationMs += run.metrics.durationMs || 0;
    result.adopted += run.outcome === AGENT_EVALUATION_OUTCOMES.ADOPTED ? 1 : 0;
    result.modified += run.outcome === AGENT_EVALUATION_OUTCOMES.MODIFIED ? 1 : 0;
    result.rejected += run.outcome === AGENT_EVALUATION_OUTCOMES.REJECTED ? 1 : 0;
    result.handoff += run.outcome === AGENT_EVALUATION_OUTCOMES.HANDOFF ? 1 : 0;
    result.failed += run.outcome === AGENT_EVALUATION_OUTCOMES.FAILED ? 1 : 0;
    result.postingSucceeded += run.executionRecordId && run.voucherEntryIds.length ? 1 : 0;
    return result;
  }, {
    toolCallCount: 0,
    aiArtifactCount: 0,
    voucherDraftCount: 0,
    postedVoucherCount: 0,
    ledgerEntryCount: 0,
    statementCount: 0,
    manualEditCount: 0,
    riskFindingCount: 0,
    durationMs: 0,
    adopted: 0,
    modified: 0,
    rejected: 0,
    handoff: 0,
    failed: 0,
    postingSucceeded: 0
  });
  const totalRuns = runs.length;
  const canonicalRuns = runs.map((run) => ({ ...run, agentType: normalizeAgentType(run.agentType) }));
  const actualCostCents = (store.efficiencyEvents || []).filter((event) => {
    return event.organizationId === context.organizationId
      && event.eventType === 'ai_cost'
      && (!event.enterpriseId || (context.allowedEnterpriseIds || []).includes(event.enterpriseId));
  }).reduce((total, event) => total + Number(event.estimatedCostCents || 0), 0);
  return {
    ok: true,
    version: AGENT_EVALUATION_VERSION,
    tenantId: context.organizationId,
    filters: sanitizePlainObject(filters),
    totals: {
      totalRuns,
      humanReviewed: runs.filter((run) => run.humanReview?.decision || run.humanReview?.reviewedBy).length,
      actualCostCents,
      ...totals
    },
    rates: {
      adoptionRateBasisPoints: ratioBasisPoints(totals.adopted + totals.modified, totalRuns),
      exactAdoptionRateBasisPoints: ratioBasisPoints(totals.adopted, totalRuns),
      modificationRateBasisPoints: ratioBasisPoints(totals.modified, totalRuns),
      rejectionRateBasisPoints: ratioBasisPoints(totals.rejected, totalRuns),
      handoffRateBasisPoints: ratioBasisPoints(totals.handoff, totalRuns),
      postingSuccessRateBasisPoints: ratioBasisPoints(totals.postingSucceeded, totalRuns)
    },
    averages: {
      averageDurationMs: totalRuns ? Math.round(totals.durationMs / totalRuns) : 0,
      averageManualEditCount: totalRuns ? round2(totals.manualEditCount / totalRuns) : 0
    },
    byAgentType: groupCounts(canonicalRuns, 'agentType'),
    byTaskType: groupCounts(runs, 'taskType'),
    runs
  };
}

export function buildAgentPilotReview(store, context, input = {}) {
  const thresholds = normalizePilotReviewThresholds(input.thresholds || {});
  const metrics = buildAgentEvaluationMetrics(store, context, input.filters || {});
  const criteria = [
    pilotCriterion(
      'minimum_run_count',
      '评估样本数量',
      metrics.totals.totalRuns,
      thresholds.minimumRunCount,
      metrics.totals.totalRuns >= thresholds.minimumRunCount
    ),
    pilotCriterion(
      'adoption_rate',
      'AI建议采纳率',
      metrics.rates.adoptionRateBasisPoints,
      thresholds.minimumAdoptionRateBasisPoints,
      metrics.rates.adoptionRateBasisPoints >= thresholds.minimumAdoptionRateBasisPoints
    ),
    pilotCriterion(
      'rejection_rate',
      'AI建议驳回率',
      metrics.rates.rejectionRateBasisPoints,
      thresholds.maximumRejectionRateBasisPoints,
      metrics.rates.rejectionRateBasisPoints <= thresholds.maximumRejectionRateBasisPoints
    ),
    pilotCriterion(
      'handoff_rate',
      '人工接管率',
      metrics.rates.handoffRateBasisPoints,
      thresholds.maximumHandoffRateBasisPoints,
      metrics.rates.handoffRateBasisPoints <= thresholds.maximumHandoffRateBasisPoints
    ),
    pilotCriterion(
      'posting_success_rate',
      '入账成功率',
      metrics.rates.postingSuccessRateBasisPoints,
      thresholds.minimumPostingSuccessRateBasisPoints,
      metrics.rates.postingSuccessRateBasisPoints >= thresholds.minimumPostingSuccessRateBasisPoints
    ),
    pilotCriterion(
      'average_duration',
      '平均处理耗时',
      metrics.averages.averageDurationMs,
      thresholds.maximumAverageDurationMs,
      metrics.averages.averageDurationMs <= thresholds.maximumAverageDurationMs
    )
  ];
  const failedCriteria = criteria.filter((item) => !item.passed);
  const decision = metrics.totals.totalRuns < thresholds.minimumRunCount
    ? AGENT_PILOT_REVIEW_DECISIONS.INSUFFICIENT_DATA
    : failedCriteria.length
      ? AGENT_PILOT_REVIEW_DECISIONS.NEEDS_ITERATION
      : AGENT_PILOT_REVIEW_DECISIONS.READY_FOR_LIMITED_EXPANSION;

  return {
    ok: true,
    version: AGENT_EVALUATION_VERSION,
    decision,
    thresholds,
    criteria,
    failedCriteria: failedCriteria.map((item) => item.id),
    metrics,
    recommendation: recommendationForDecision(decision, failedCriteria)
  };
}

function resolveEvaluationSource(store, context, input) {
  const proposal = findScopedProposal(store, context, input.workflowProposalId);
  const aiArtifacts = (store.aiArtifacts || []).filter((artifact) => {
    return artifact.organizationId === context.organizationId
      && artifact.enterpriseId === proposal.enterpriseId
      && artifact.accountBookId === proposal.accountBookId
      && (artifact.artifactId === proposal.artifactId
        || artifact.artifactId === proposal.voucherDraftArtifactId
        || artifact.outputPayload?.workflowProposalId === proposal.workflowProposalId);
  });
  const artifactIds = new Set(aiArtifacts.map((artifact) => artifact.artifactId));
  const businessCommand = (store.businessCommands || []).find((command) => {
    return command.businessCommandId === proposal.postingBusinessCommandId
      || (proposal.voucherDraftArtifactId && command.resourceId === proposal.voucherDraftArtifactId);
  }) || null;
  const approvalRequest = businessCommand
    ? (store.approvalRequests || []).find((item) => item.approvalRequestId === businessCommand.approvalRequestId) || null
    : null;
  const executionRecord = (store.executionRecords || []).find((record) => {
    return record.executionRecordId === proposal.postingExecutionRecordId
      || (businessCommand && record.businessCommandId === businessCommand.businessCommandId);
  }) || null;
  const toolCalls = (store.agentToolCalls || []).filter((call) => {
    return call.organizationId === context.organizationId
      && call.enterpriseId === proposal.enterpriseId
      && (artifactIds.has(call.artifactId)
        || call.businessCommandId === businessCommand?.businessCommandId
        || call.payload?.businessCommandId === businessCommand?.businessCommandId
        || call.payload?.periodId === proposal.period);
  });
  const voucherEntries = (store.accountingVoucherEntries || []).filter((entry) => {
    return entry.organizationId === context.organizationId
      && entry.enterpriseId === proposal.enterpriseId
      && entry.accountBookId === proposal.accountBookId
      && (entry.workflowProposalId === proposal.workflowProposalId
        || entry.aiArtifactId === proposal.voucherDraftArtifactId
        || entry.businessCommandId === businessCommand?.businessCommandId);
  });
  const voucherEntryIds = new Set(voucherEntries.map((entry) => entry.voucherEntryId));
  const ledgerEntries = (store.accountingLedgerEntries || []).filter((entry) => voucherEntryIds.has(entry.voucherEntryId));
  const statements = (store.accountingFinancialStatements || []).filter((statement) => {
    return statement.organizationId === context.organizationId
      && statement.enterpriseId === proposal.enterpriseId
      && statement.accountBookId === proposal.accountBookId
      && statement.period === proposal.period;
  });
  const knowledgeReferences = (store.knowledgeReferences || []).filter((reference) => {
    return reference.organizationId === context.organizationId
      && reference.enterpriseId === proposal.enterpriseId
      && (reference.targetRef?.resourceId === proposal.artifactId
        || artifactIds.has(reference.targetRef?.resourceId));
  });
  return {
    ...proposal,
    aiArtifacts,
    toolCalls,
    knowledgeReferences,
    businessCommand,
    approvalRequest,
    executionRecord,
    voucherEntries,
    ledgerEntries,
    statements
  };
}

function findScopedProposal(store, context, workflowProposalId) {
  const id = requiredText(workflowProposalId, 'WORKFLOW_PROPOSAL_ID', 120);
  const proposal = (store.agentWorkflowProposals || []).find((item) => item.workflowProposalId === id);
  if (!proposal || proposal.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, proposal.enterpriseId)) {
    throw codedError('WORKFLOW_PROPOSAL_NOT_FOUND');
  }
  return proposal;
}

function normalizePilotReviewThresholds(input) {
  return {
    minimumRunCount: positiveInteger(input.minimumRunCount ?? DEFAULT_AGENT_PILOT_REVIEW_THRESHOLDS.minimumRunCount, 'MINIMUM_RUN_COUNT'),
    minimumAdoptionRateBasisPoints: basisPoints(input.minimumAdoptionRateBasisPoints ?? DEFAULT_AGENT_PILOT_REVIEW_THRESHOLDS.minimumAdoptionRateBasisPoints, 'MINIMUM_ADOPTION_RATE'),
    maximumRejectionRateBasisPoints: basisPoints(input.maximumRejectionRateBasisPoints ?? DEFAULT_AGENT_PILOT_REVIEW_THRESHOLDS.maximumRejectionRateBasisPoints, 'MAXIMUM_REJECTION_RATE'),
    maximumHandoffRateBasisPoints: basisPoints(input.maximumHandoffRateBasisPoints ?? DEFAULT_AGENT_PILOT_REVIEW_THRESHOLDS.maximumHandoffRateBasisPoints, 'MAXIMUM_HANDOFF_RATE'),
    minimumPostingSuccessRateBasisPoints: basisPoints(input.minimumPostingSuccessRateBasisPoints ?? DEFAULT_AGENT_PILOT_REVIEW_THRESHOLDS.minimumPostingSuccessRateBasisPoints, 'MINIMUM_POSTING_SUCCESS_RATE'),
    maximumAverageDurationMs: positiveInteger(input.maximumAverageDurationMs ?? DEFAULT_AGENT_PILOT_REVIEW_THRESHOLDS.maximumAverageDurationMs, 'MAXIMUM_AVERAGE_DURATION_MS')
  };
}

function pilotCriterion(id, label, actual, threshold, passed) {
  return { id, label, actual, threshold, passed: Boolean(passed) };
}

function recommendationForDecision(decision, failedCriteria) {
  if (decision === AGENT_PILOT_REVIEW_DECISIONS.READY_FOR_LIMITED_EXPANSION) {
    return '做账 Agent 可进入有限范围扩大试点，继续保持人工审核和 Execution Control。';
  }
  if (decision === AGENT_PILOT_REVIEW_DECISIONS.INSUFFICIENT_DATA) {
    return '样本不足，继续收集评估记录，不扩大 Agent 场景。';
  }
  return `继续迭代做账 Agent，优先处理未达标项：${failedCriteria.map((item) => item.label).join('、')}`;
}

function inferOutcome(source, humanReview) {
  if (humanReview.decision) return humanReview.decision;
  if (source.executionRecord?.status === 'failed') return AGENT_EVALUATION_OUTCOMES.FAILED;
  if (source.voucherEntries.length && humanReview.manualEditCount > 0) return AGENT_EVALUATION_OUTCOMES.MODIFIED;
  if (source.voucherEntries.length) return AGENT_EVALUATION_OUTCOMES.ADOPTED;
  if (source.aiArtifacts.some((artifact) => artifact.reviewStatus === 'rejected')) return AGENT_EVALUATION_OUTCOMES.REJECTED;
  if (source.aiArtifacts.some((artifact) => artifact.reviewStatus === 'manual_handoff')) return AGENT_EVALUATION_OUTCOMES.HANDOFF;
  return AGENT_EVALUATION_OUTCOMES.PENDING;
}

function normalizeHumanReview(input, source) {
  const decision = input.decision
    ? enumText(input.decision, Object.values(AGENT_EVALUATION_OUTCOMES), 'HUMAN_REVIEW_DECISION')
    : '';
  const reviewerIds = normalizeIdList(input.reviewerIds || source.aiArtifacts.map((artifact) => artifact.reviewerId).filter(Boolean));
  return {
    decision,
    reviewerIds,
    manualEditCount: nonNegativeInteger(input.manualEditCount || 0, 'MANUAL_EDIT_COUNT'),
    comment: cleanText(input.comment || '', 500)
  };
}

function normalizeTiming(input, source) {
  const startedAt = optionalIsoTime(input.startedAt || source.createdAt);
  const completedAt = optionalIsoTime(input.completedAt || source.executionRecord?.completedAt || now());
  const durationMs = Math.max(0, new Date(completedAt).getTime() - new Date(startedAt).getTime());
  return { startedAt, completedAt, durationMs };
}

function inferredRiskFindingCount(source) {
  return source.aiArtifacts.filter((artifact) => artifact.outputType === 'risk_hint').length
    + (source.dirtyDataFindings?.length || 0)
    + (source.knowledgeFindings?.length || 0);
}

function appendEvaluationAudit(store, context, run, action, details = {}) {
  store.agentEvaluationEvents.unshift({
    eventId: newId('agent_evaluation_event'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: run.enterpriseId,
    accountBookId: run.accountBookId,
    agentRunId: run.agentRunId,
    actorUserId: context.actorUserId,
    action,
    details: sanitizePlainObject(details),
    createdAt: now(),
    evaluationVersion: AGENT_EVALUATION_VERSION
  });
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: run.enterpriseId,
    action,
    resourceType: 'agent_run_evaluation',
    resourceId: run.agentRunId,
    result: 'success',
    details
  });
}

function ensureCollections(store) {
  store.agentRunEvaluations = Array.isArray(store.agentRunEvaluations) ? store.agentRunEvaluations : [];
  store.agentEvaluationEvents = Array.isArray(store.agentEvaluationEvents) ? store.agentEvaluationEvents : [];
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
}

function assertRole(context, allowedRoles) {
  if (!context || !allowedRoles.some((role) => context.roles?.includes(role))) {
    throw codedError('PERMISSION_DENIED');
  }
}

function groupCounts(items, field) {
  return items.reduce((result, item) => {
    const key = item[field] || 'unknown';
    result[key] = (result[key] || 0) + 1;
    return result;
  }, {});
}

function ratioBasisPoints(part, total) {
  if (!total) return 0;
  return Math.round((part / total) * 10000);
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function sanitizePlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return JSON.parse(JSON.stringify(value)
    .replace(/("(?:password|token|apiKey|cookie|authorization)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"'));
}

function normalizeIdList(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map((value) => cleanText(value, 120)).filter(Boolean))];
}

function nonNegativeInteger(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw codedError(`INVALID_${field}`);
  return number;
}

function positiveInteger(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw codedError(`INVALID_${field}`);
  return number;
}

function basisPoints(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 10000) throw codedError(`INVALID_${field}`);
  return number;
}

function optionalIsoTime(value) {
  const text = cleanText(value || now(), 40);
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) throw codedError('INVALID_TIME');
  return date.toISOString();
}

function enumText(value, allowed, field) {
  const text = requiredText(value, field, 120);
  if (!allowed.includes(text)) throw codedError(`INVALID_${field}`);
  return text;
}

function cleanText(value, maxLength) {
  const text = String(value || '').trim();
  if (text.length > maxLength) throw codedError('FIELD_TOO_LONG');
  return text;
}

function requiredText(value, field, maxLength) {
  const text = cleanText(value, maxLength);
  if (!text) throw codedError(`REQUIRED_${field}`);
  return text;
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function now() {
  return new Date().toISOString();
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
