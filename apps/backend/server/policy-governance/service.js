import crypto from 'node:crypto';
import { PERMISSIONS } from '../db/statuses.js';
import { appendAuthorizationAudit, hasPermission } from '../security/access-context.js';
import { runGovernedWebSearch } from '../integrations/search-service.js';
import { comparePolicyDocuments, fetchOfficialPolicyDocuments } from './source-documents.js';

const TOPICS = Object.freeze([
  { topic: 'social_security_housing', title: '社保与公积金政策', query: '社保缴费基数 公积金缴存基数 官方政策', category: '政策-社保公积金', taxTypes: ['社保', '住房公积金'] },
  { topic: 'tax_rate_preference', title: '税率与优惠政策', query: '增值税 企业所得税 小规模纳税人 优惠政策 官方公告', category: '政策-税率优惠', taxTypes: ['增值税', '企业所得税'] },
  { topic: 'invoice_declaration', title: '发票与申报政策', query: '发票红冲 作废 纳税申报期限 官方政策', category: '政策-发票申报', taxTypes: ['发票管理', '纳税申报'] }
]);
const STATUS_LABELS = Object.freeze({
  pending_collection: '待采集',
  collection_failed: '采集失败',
  pending_review: '待确认',
  no_new_evidence: '未发现新增检索结果',
  rejected: '已驳回',
  published: '已复核发布',
  deprecated: '已停用'
});

export function listPolicyGovernance(store, context) {
  assertRead(context);
  ensureTasks(store, context.organizationId);
  const tasks = taskStore(store)
    .filter((item) => item.organizationId === context.organizationId)
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  audit(store, context, 'policy_update:list', null, { count: tasks.length });
  return {
    ok: true,
    capabilities: {
      canCollect: hasPermission(context, PERMISSIONS.KNOWLEDGE_EDIT),
      canPublish: hasPermission(context, PERMISSIONS.KNOWLEDGE_PUBLISH)
    },
    tasks: tasks.map((task) => normalizeTaskProjection(task, context))
  };
}

function normalizeTaskProjection(task, context) {
  const topic = TOPICS.find((item) => item.topic === task.topic);
  return {
    ...structuredClone(task),
    organizationId: task.organizationId || task.tenantId || context.organizationId,
    tenantId: task.tenantId || task.organizationId || context.organizationId,
    region: task.region || '全国',
    taxTypes: Array.isArray(task.taxTypes) && task.taxTypes.length
      ? structuredClone(task.taxTypes)
      : structuredClone(topic?.taxTypes || []),
    statusLabel: STATUS_LABELS[task.status] || task.statusLabel || '状态待确认',
    version: Number(task.version || 1),
    isCurrentUserCollector: task.collectedBy === context.actorUserId
  };
}

export async function collectPolicyCandidate(store, context, input = {}, options = {}) {
  assertEdit(context);
  ensureTasks(store, context.organizationId);
  const task = scopedTask(store, context, input.taskId);
  assertVersion(task, input.version);
  if (!['pending_collection', 'collection_failed', 'rejected', 'no_new_evidence'].includes(task.status)) {
    throw coded('POLICY_COLLECTION_NOT_ALLOWED');
  }
  const result = await runGovernedWebSearch(task.query, {
    settings: store.settings || {},
    env: options.env || process.env,
    fetchImpl: options.fetchImpl || globalThis.fetch
  });
  const timestamp = now();
  const evidence = normalizeEvidence(result.items);
  const policySourceFetchEnabled = Boolean(options.sourceFetchImpl)
    || String((options.env || process.env).POLICY_SOURCE_FETCH_ENABLED || 'true').toLowerCase() !== 'false';
  const shouldFetchSources = policySourceFetchEnabled && (Boolean(options.sourceFetchImpl) || !options.fetchImpl);
  const sourceDocuments = shouldFetchSources && evidence.length && !result.error
    ? await fetchOfficialPolicyDocuments(evidence, {
        fetchImpl: options.sourceFetchImpl || globalThis.fetch,
        timeoutMs: options.sourceTimeoutMs
      })
    : [];
  const previous = taskStore(store)
    .filter((item) => item.id !== task.id && item.organizationId === context.organizationId
      && item.topic === task.topic && item.month < task.month && item.evidence?.length
      && item.status !== 'no_new_evidence')
    .sort((left, right) => String(right.month).localeCompare(String(left.month))
      || String(right.collectedAt || '').localeCompare(String(left.collectedAt || '')))[0];
  const sourceDifference = comparePolicyDocuments(previous?.sourceDocuments, sourceDocuments);
  const unchanged = evidence.length > 0 && !result.error && previous
    && ['published', 'pending_review'].includes(previous.status)
    && (sourceDifference.classification === 'unchanged'
      || (sourceDifference.classification === 'unavailable'
        && evidenceFingerprint(evidence) === evidenceFingerprint(normalizeEvidence(previous.evidence))));
  const sourceFetchFailed = shouldFetchSources
    && evidence.length > 0
    && !sourceDocuments.some((item) => item.status === 'fetched');
  task.comparedWithTaskId = unchanged ? previous.id : null;
  task.provider = result.provider;
  task.errorCode = result.error ? safeError(result.error) : '';
  task.evidence = evidence;
  task.sourceDocuments = sourceDocuments;
  task.sourceDifference = sourceDifference;
  task.collectedBy = context.actorUserId;
  task.collectedAt = timestamp;
  task.updatedBy = context.actorUserId;
  task.updatedAt = timestamp;
  task.version += 1;
  task.status = evidence.length && !sourceFetchFailed
    ? (unchanged ? 'no_new_evidence' : 'pending_review')
    : 'collection_failed';
  task.statusLabel = STATUS_LABELS[task.status];
  audit(store, context, 'policy_update:collected', task.id, {
    version: task.version,
    resultCount: evidence.length,
    provider: task.provider,
    errorCode: task.errorCode,
    status: task.status,
    comparedWithTaskId: task.comparedWithTaskId,
    sourceDocumentCount: sourceDocuments.filter((item) => item.status === 'fetched').length,
    sourceDocumentFailures: sourceDocuments.filter((item) => item.status !== 'fetched').map((item) => item.errorCode),
    sourceDifference: sourceDifference.classification,
    changedSignals: sourceDifference.changedSignals
  }, evidence.length && !sourceFetchFailed ? 'success' : 'failed');
  return {
    ok: evidence.length > 0 && !sourceFetchFailed,
    error: evidence.length && !sourceFetchFailed
      ? undefined
      : task.errorCode || sourceDocuments.find((item) => item.errorCode)?.errorCode || 'POLICY_OFFICIAL_SOURCE_REQUIRED',
    task: structuredClone(task)
  };
}

export function reviewPolicyCandidate(store, context, input = {}) {
  assertPublish(context);
  ensureTasks(store, context.organizationId);
  const task = scopedTask(store, context, input.taskId);
  assertVersion(task, input.version);
  const action = String(input.action || '');
  if (action === 'deprecate') return deprecate(store, context, task, input);
  if (!['publish', 'reject'].includes(action)) throw coded('POLICY_REVIEW_ACTION_INVALID');
  if (task.status !== 'pending_review') throw coded('POLICY_REVIEW_NOT_ALLOWED');
  const reviewNote = required(input.reviewNote, 'POLICY_REVIEW_NOTE_REQUIRED', 1000);
  const evidence = action === 'publish' ? normalizeEvidence(task.evidence) : [];
  if (action === 'publish' && !evidence.length) throw coded('POLICY_OFFICIAL_SOURCE_REQUIRED');
  const structuredReview = action === 'publish' ? {
    region: required(input.region, 'POLICY_REGION_REQUIRED', 100),
    taxTypes: textList(input.taxTypes, 12, 80, 'POLICY_TAX_TYPES_REQUIRED'),
    effectiveFrom: isoDate(input.effectiveFrom, 'POLICY_EFFECTIVE_FROM_REQUIRED'),
    expiresAt: optionalIsoDate(input.expiresAt),
    differenceSummary: required(input.differenceSummary, 'POLICY_DIFFERENCE_REQUIRED', 1500),
    candidateSummary: required(input.candidateSummary, 'POLICY_SUMMARY_REQUIRED', 4000),
    sourcePublishedAt: optionalIsoDate(input.sourcePublishedAt)
  } : null;
  if (structuredReview?.expiresAt && structuredReview.expiresAt < structuredReview.effectiveFrom) {
    throw coded('POLICY_EFFECTIVE_RANGE_INVALID');
  }
  const timestamp = now();
  task.reviewedBy = context.actorUserId;
  task.reviewedAt = timestamp;
  task.reviewNote = reviewNote;
  task.updatedBy = context.actorUserId;
  task.updatedAt = timestamp;
  task.version += 1;
  if (action === 'reject') {
    task.status = 'rejected';
    task.statusLabel = '已驳回';
    audit(store, context, 'policy_update:rejected', task.id, { version: task.version, reviewNote });
    return { ok: true, task: structuredClone(task) };
  }

  Object.assign(task, structuredReview);
  task.status = 'published';
  task.statusLabel = '已复核发布';
  task.publishedBy = context.actorUserId;
  task.publishedAt = timestamp;
  const entry = publishKnowledge(store, context, task);
  audit(store, context, 'policy_update:published', task.id, {
    version: task.version,
    knowledgeEntryId: entry.id,
    region: task.region,
    taxTypes: task.taxTypes,
    effectiveFrom: task.effectiveFrom,
    expiresAt: task.expiresAt || null
  });
  return { ok: true, task: structuredClone(task), knowledgeEntry: structuredClone(entry) };
}

export function ensureTasks(store, organizationId, date = new Date()) {
  const tasks = taskStore(store);
  const month = date.toISOString().slice(0, 7);
  for (const topic of TOPICS) {
    const id = `policy_${organizationId}_${month}_${topic.topic}`;
    const current = tasks.find((item) => item.id === id);
    if (current) {
      current.organizationId = current.organizationId || current.tenantId || organizationId;
      current.tenantId = current.tenantId || current.organizationId;
      current.region = current.region || '全国';
      current.taxTypes = Array.isArray(current.taxTypes) && current.taxTypes.length
        ? current.taxTypes
        : topic.taxTypes;
      current.version = Number(current.version || 1);
      current.statusLabel = STATUS_LABELS[current.status] || current.statusLabel || '状态待确认';
      continue;
    }
    const timestamp = now();
    tasks.push({
      id,
      organizationId,
      month,
      topic: topic.topic,
      title: topic.title,
      query: `${month} ${topic.query}`,
      category: topic.category,
      region: '全国',
      taxTypes: topic.taxTypes,
      evidence: [],
      status: 'pending_collection',
      statusLabel: '待采集',
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp
    });
  }
  return tasks;
}

function deprecate(store, context, task, input) {
  if (task.status !== 'published') throw coded('POLICY_DEPRECATE_NOT_ALLOWED');
  const reason = required(input.reviewNote, 'POLICY_REVIEW_NOTE_REQUIRED', 1000);
  const timestamp = now();
  task.status = 'deprecated';
  task.statusLabel = '已停用';
  task.deprecatedBy = context.actorUserId;
  task.deprecatedAt = timestamp;
  task.reviewNote = reason;
  task.updatedBy = context.actorUserId;
  task.updatedAt = timestamp;
  task.version += 1;
  const entry = (store.knowledgeBase || []).find((item) => item.policyTaskId === task.id);
  if (entry) {
    entry.status = 'deprecated';
    entry.updatedAt = timestamp;
    entry.version = Number(entry.version || 1) + 1;
  }
  audit(store, context, 'policy_update:deprecated', task.id, { version: task.version, reason });
  return { ok: true, task: structuredClone(task) };
}

function publishKnowledge(store, context, task) {
  store.knowledgeBase = Array.isArray(store.knowledgeBase) ? store.knowledgeBase : [];
  const id = `knowledge_policy_${task.id}`;
  const timestamp = now();
  const sourceLinks = task.evidence.map((item) => item.url).slice(0, 5);
  const current = store.knowledgeBase.find((item) => item.id === id);
  const entry = {
    id,
    policyTaskId: task.id,
    organizationId: context.organizationId,
    tenantId: context.organizationId,
    enterpriseId: null,
    title: `${task.month} ${task.title}`,
    answer: task.candidateSummary,
    source: sourceLinks.join('、'),
    keywords: [task.title, task.month, task.region, ...task.taxTypes],
    confidence: 0.8,
    category: task.category,
    scope: 'tenant',
    status: 'published',
    version: Number(current?.version || 0) + 1,
    createdBy: task.collectedBy,
    createdAt: current?.createdAt || task.collectedAt,
    publishedBy: context.actorUserId,
    publishedAt: timestamp,
    updatedAt: timestamp,
    governance: {
      sourceType: 'government_public_policy',
      officialSourcesOnly: true,
      region: task.region,
      taxTypes: task.taxTypes,
      effectiveFrom: task.effectiveFrom,
      expiresAt: task.expiresAt || null,
      sourcePublishedAt: task.sourcePublishedAt || null,
      differenceSummary: task.differenceSummary,
      sourceDifference: task.sourceDifference || null,
      sourceDocuments: (task.sourceDocuments || []).filter((item) => item.status === 'fetched').map((item) => ({
        sourceUrl: item.sourceUrl,
        finalUrl: item.finalUrl,
        contentHash: item.contentHash,
        fetchedAt: item.fetchedAt,
        extractedFacts: item.extractedFacts
      })),
      reviewNote: task.reviewNote,
      reviewedBy: context.actorUserId,
      reviewedAt: task.reviewedAt,
      formalRule: false,
      accountingWriteAllowed: false
    }
  };
  if (current) Object.assign(current, entry);
  else store.knowledgeBase.unshift(entry);
  return entry;
}

function taskStore(store) {
  if (Array.isArray(store.policyUpdateTasks)) return store.policyUpdateTasks;
  store.settings = store.settings && typeof store.settings === 'object' ? store.settings : {};
  store.settings.policyGovernance = store.settings.policyGovernance && typeof store.settings.policyGovernance === 'object'
    ? store.settings.policyGovernance
    : {};
  store.settings.policyGovernance.tasks = Array.isArray(store.settings.policyGovernance.tasks)
    ? store.settings.policyGovernance.tasks
    : [];
  return store.settings.policyGovernance.tasks;
}

function scopedTask(store, context, taskId) {
  const task = taskStore(store).find((item) => item.id === String(taskId || '')
    && item.organizationId === context.organizationId);
  if (!task) throw coded('POLICY_TASK_NOT_FOUND', 404);
  return task;
}

// Compare complete search-result fields, not policy validity or source-document contents.
function evidenceFingerprint(evidence) {
  return crypto.createHash('sha256').update(JSON.stringify(
    [...new Set(evidence.map((item) => JSON.stringify(item)))].sort()
  )).digest('hex');
}

function normalizeEvidence(items) {
  return (Array.isArray(items) ? items : []).filter((item) => {
    try {
      const host = new URL(item.url).hostname.toLowerCase();
      return host === 'gov.cn' || host.endsWith('.gov.cn');
    } catch {
      return false;
    }
  }).slice(0, 10).map((item) => ({
    title: clean(item.title, 300),
    url: clean(item.url, 1000),
    snippet: clean(item.snippet, 1500),
    source: clean(item.source, 200),
    publishedAt: item.publishedAt ? clean(item.publishedAt, 40) : null
  }));
}

function assertRead(context) {
  if (!hasPermission(context, PERMISSIONS.KNOWLEDGE_EDIT)
    && !hasPermission(context, PERMISSIONS.KNOWLEDGE_PUBLISH)) throw coded('PERMISSION_DENIED', 403);
}
function assertEdit(context) {
  if (!hasPermission(context, PERMISSIONS.KNOWLEDGE_EDIT)) throw coded('PERMISSION_DENIED', 403);
}
function assertPublish(context) {
  if (!hasPermission(context, PERMISSIONS.KNOWLEDGE_PUBLISH)) throw coded('PERMISSION_DENIED', 403);
}
function assertVersion(task, version) {
  if (Number(version) !== Number(task.version)) throw coded('POLICY_VERSION_CONFLICT', 409);
}
function audit(store, context, action, resourceId, details, result = 'success') {
  appendAuthorizationAudit(store, {
    context,
    action,
    resourceType: 'policy_update_task',
    resourceId,
    result,
    details
  });
}
function textList(value, maxItems, maxLength, code) {
  const values = (Array.isArray(value) ? value : String(value || '').split(/[,，、]/))
    .map((item) => clean(item, maxLength)).filter(Boolean);
  const unique = [...new Set(values)].slice(0, maxItems);
  if (!unique.length) throw coded(code);
  return unique;
}
function required(value, code, maxLength) {
  const text = clean(value, maxLength);
  if (!text) throw coded(code);
  return text;
}
function isoDate(value, code) {
  const text = required(value, code, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) throw coded(code);
  return text;
}
function optionalIsoDate(value) {
  if (!String(value || '').trim()) return '';
  return isoDate(value, 'POLICY_DATE_INVALID');
}
function clean(value, maxLength) {
  const text = String(value || '').trim();
  if (text.length > maxLength) throw coded('FIELD_TOO_LONG');
  return text;
}
function safeError(error) {
  const value = String(error || '');
  if (value.includes('尚未通过人工验证')) return 'SEARCH_PROVIDER_UNVERIFIED';
  if (/DISABLED|NOT_CONFIGURED|TIMEOUT|NO_OFFICIAL/i.test(value)) return value.slice(0, 80);
  return 'SEARCH_PROVIDER_FAILED';
}
function now() { return new Date().toISOString(); }
function coded(code, httpStatus = 400) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
