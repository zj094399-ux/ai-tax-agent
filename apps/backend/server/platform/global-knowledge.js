import crypto from 'node:crypto';
import { PLATFORM_COMMON_KNOWLEDGE_V1 } from './common-knowledge-v1.js';

export const PLATFORM_KNOWLEDGE_DOMAINS = Object.freeze([
  'enterprise_taxpayer_basics',
  'vat',
  'corporate_income_tax',
  'individual_income_and_surcharges',
  'invoice_management',
  'accounting_records',
  'agency_bookkeeping_operations',
  'risk_and_human_confirmation',
  'customer_communication_materials',
  'annual_tasks_archiving'
]);

const SOURCE_TYPES = new Set([
  'official_law',
  'official_regulation',
  'official_guidance',
  'professional_standard',
  'platform_safety_policy',
  'platform_sop'
]);

const CAPABILITY_IDS = new Set([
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

export function listPlatformGlobalKnowledge(store, context, payload = {}) {
  audit(store, context, 'platform:global_knowledge:list', null);
  const status = String(payload.status || '');
  const domain = String(payload.domain || '');
  const items = knowledge(store)
    .map(platformEditorProjection)
    .filter((item) => !status || item.status === status)
    .filter((item) => !domain || item.domain === domain)
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  return { ok: true, items, total: items.length };
}

export function listPublishedPlatformGlobalKnowledge(store) {
  return knowledge(store)
    .map(publishedProjection)
    .filter(Boolean)
    .filter((entry) => isCurrentlyEffective(entry))
    .filter((entry) => isKnowledgeSourceCurrent(entry));
}

export function createPlatformGlobalKnowledgeDraft(store, context, payload = {}) {
  const timestamp = now();
  const versionId = `global_knowledge_version_${crypto.randomUUID()}`;
  const content = normalizeContent(payload);
  assertSeedKeyConsistency(content);
  assertUniqueSeedKey(store, content.seedKey);
  const entry = {
    id: `global_knowledge_${crypto.randomUUID()}`,
    scope: 'global',
    governanceVersion: 'T79-V1',
    ...content,
    status: 'draft',
    version: 1,
    contentVersion: 1,
    knowledgeVersionId: versionId,
    previousVersionId: text(payload.previousVersionId, 200) || null,
    createdBy: context.actorUserId,
    createdAt: timestamp,
    updatedBy: context.actorUserId,
    updatedAt: timestamp,
    professionalReview: null,
    independentReview: null,
    publishedVersions: [],
    activePublishedVersionId: null
  };
  knowledge(store).unshift(entry);
  audit(store, context, 'platform:global_knowledge:draft_created', entry.id, {
    version: 1,
    knowledgeVersionId: versionId,
    domain: entry.domain
  });
  return { ok: true, entry: platformEditorProjection(entry) };
}

export function initializePlatformCommonKnowledgeV1Drafts(store, context) {
  const existing = knowledge(store);
  const existingIdentities = new Set(
    existing
      .filter((entry) => entry.governanceVersion === 'T79-V1')
      .map(knowledgeSeedIdentity)
      .filter(Boolean)
  );
  const created = [];
  for (const payload of PLATFORM_COMMON_KNOWLEDGE_V1) {
    const identity = knowledgeSeedIdentity(payload);
    if (existingIdentities.has(identity)) continue;
    const entry = createPlatformGlobalKnowledgeDraft(store, context, payload).entry;
    created.push(entry);
    existingIdentities.add(identity);
  }
  audit(store, context, 'platform:global_knowledge:v1_drafts_initialized', null, {
    createdCount: created.length,
    totalEntryCount: PLATFORM_COMMON_KNOWLEDGE_V1.length,
    totalDomainCount: PLATFORM_KNOWLEDGE_DOMAINS.length,
    publishedCount: 0
  });
  return {
    ok: true,
    created,
    createdCount: created.length,
    totalEntryCount: PLATFORM_COMMON_KNOWLEDGE_V1.length,
    totalDomainCount: PLATFORM_KNOWLEDGE_DOMAINS.length,
    allDomainsPresent: PLATFORM_KNOWLEDGE_DOMAINS.every(
      (domain) => knowledge(store).some((entry) => entry.domain === domain)
    ),
    publicationRequired: true
  };
}

export function updatePlatformGlobalKnowledgeDraft(store, context, payload = {}) {
  const entry = find(store, payload.entryId);
  if (entry.status !== 'draft') throw coded('KNOWLEDGE_NOT_EDITABLE');
  if (entry.createdBy !== context.actorUserId) throw coded('KNOWLEDGE_AUTHOR_REQUIRED');
  assertVersion(entry, payload.version);
  const next = normalizeContent({ ...entry, ...defined(payload) });
  if (entry.seedKey && next.seedKey !== entry.seedKey) throw coded('KNOWLEDGE_SEED_KEY_IMMUTABLE');
  assertSeedKeyConsistency(next);
  assertUniqueSeedKey(store, next.seedKey, entry.id);
  Object.assign(entry, next, {
    version: entry.version + 1,
    updatedBy: context.actorUserId,
    updatedAt: now()
  });
  audit(store, context, 'platform:global_knowledge:draft_updated', entry.id, {
    version: entry.version,
    knowledgeVersionId: entry.knowledgeVersionId
  });
  return { ok: true, entry: platformEditorProjection(entry) };
}

export function startPlatformGlobalKnowledgeNewVersion(store, context, payload = {}) {
  const entry = find(store, payload.entryId);
  if (entry.status !== 'published') {
    throw coded('KNOWLEDGE_NEW_VERSION_NOT_ALLOWED');
  }
  assertVersion(entry, payload.version);
  const active = activePublishedVersion(entry);
  if (!active) {
    const timestamp = now();
    const knowledgeVersionId = `global_knowledge_version_${crypto.randomUUID()}`;
    Object.assign(entry, {
      governanceVersion: 'T79-V1',
      status: 'draft',
      version: Number(entry.version || 0) + 1,
      contentVersion: 1,
      knowledgeVersionId,
      previousVersionId: null,
      changeSummary: required(payload.changeSummary, 'CHANGE_SUMMARY', 500),
      createdBy: context.actorUserId,
      createdAt: timestamp,
      updatedBy: context.actorUserId,
      updatedAt: timestamp,
      professionalReview: null,
      independentReview: null,
      publishedBy: null,
      publishedAt: null,
      publishedVersions: [],
      activePublishedVersionId: null
    });
    audit(store, context, 'platform:global_knowledge:legacy_migration_started', entry.id, {
      version: entry.version,
      knowledgeVersionId
    });
    return { ok: true, entry: platformEditorProjection(entry) };
  }
  const timestamp = now();
  Object.assign(entry, structuredClone(active), {
    id: entry.id,
    scope: 'global',
    governanceVersion: 'T79-V1',
    status: 'draft',
    version: entry.version + 1,
    contentVersion: Number(active.contentVersion || 0) + 1,
    knowledgeVersionId: `global_knowledge_version_${crypto.randomUUID()}`,
    previousVersionId: active.knowledgeVersionId,
    changeSummary: required(payload.changeSummary, 'CHANGE_SUMMARY', 500),
    createdBy: context.actorUserId,
    createdAt: timestamp,
    updatedBy: context.actorUserId,
    updatedAt: timestamp,
    professionalReview: null,
    independentReview: null,
    publishedBy: null,
    publishedAt: null,
    publishedVersions: entry.publishedVersions,
    activePublishedVersionId: entry.activePublishedVersionId
  });
  audit(store, context, 'platform:global_knowledge:new_version_started', entry.id, {
    version: entry.version,
    knowledgeVersionId: entry.knowledgeVersionId,
    previousVersionId: entry.previousVersionId
  });
  return { ok: true, entry: platformEditorProjection(entry) };
}

export function submitPlatformGlobalKnowledgeForReview(store, context, payload = {}) {
  const entry = find(store, payload.entryId);
  if (entry.status !== 'draft') throw coded('KNOWLEDGE_SUBMIT_NOT_ALLOWED');
  if (entry.createdBy !== context.actorUserId) throw coded('KNOWLEDGE_AUTHOR_REQUIRED');
  assertVersion(entry, payload.version);
  normalizeContent(entry);
  assertSeedKeyConsistency(entry);
  assertUniqueSeedKey(store, entry.seedKey, entry.id);
  assertDetailedGovernanceReady(entry);
  entry.status = 'pending_professional_review';
  entry.version += 1;
  entry.submittedBy = context.actorUserId;
  entry.submittedAt = now();
  entry.updatedAt = entry.submittedAt;
  audit(store, context, 'platform:global_knowledge:submitted', entry.id, {
    version: entry.version,
    knowledgeVersionId: entry.knowledgeVersionId
  });
  return { ok: true, entry: platformEditorProjection(entry) };
}

export function professionallyReviewPlatformGlobalKnowledge(store, context, payload = {}) {
  const entry = find(store, payload.entryId);
  if (entry.status !== 'pending_professional_review') throw coded('KNOWLEDGE_PROFESSIONAL_REVIEW_NOT_ALLOWED');
  assertVersion(entry, payload.version);
  assertSeedKeyConsistency(entry);
  assertUniqueSeedKey(store, entry.seedKey, entry.id);
  if (entry.createdBy === context.actorUserId) throw coded('KNOWLEDGE_SELF_REVIEW_FORBIDDEN');
  const approved = payload.approved === true;
  const reviewedAt = now();
  entry.professionalReview = {
    reviewerUserId: context.actorUserId,
    approved,
    comment: required(payload.comment, 'REVIEW_COMMENT', 1000),
    reviewedAt
  };
  entry.status = approved ? 'pending_independent_review' : 'draft';
  entry.version += 1;
  entry.updatedAt = reviewedAt;
  audit(store, context, approved
    ? 'platform:global_knowledge:professional_review_approved'
    : 'platform:global_knowledge:professional_review_rejected', entry.id, {
    version: entry.version,
    knowledgeVersionId: entry.knowledgeVersionId
  });
  return { ok: true, entry: platformEditorProjection(entry) };
}

export function independentlyReviewPlatformGlobalKnowledge(store, context, payload = {}) {
  const entry = find(store, payload.entryId);
  if (entry.status !== 'pending_independent_review') throw coded('KNOWLEDGE_INDEPENDENT_REVIEW_NOT_ALLOWED');
  assertVersion(entry, payload.version);
  assertSeedKeyConsistency(entry);
  assertUniqueSeedKey(store, entry.seedKey, entry.id);
  if (entry.createdBy === context.actorUserId) throw coded('KNOWLEDGE_SELF_REVIEW_FORBIDDEN');
  if (entry.professionalReview?.reviewerUserId === context.actorUserId) {
    throw coded('KNOWLEDGE_REVIEWER_NOT_INDEPENDENT');
  }
  const approved = payload.approved === true;
  const reviewedAt = now();
  entry.independentReview = {
    reviewerUserId: context.actorUserId,
    approved,
    comment: required(payload.comment, 'REVIEW_COMMENT', 1000),
    reviewedAt
  };
  entry.status = approved ? 'approved' : 'draft';
  entry.version += 1;
  entry.updatedAt = reviewedAt;
  audit(store, context, approved
    ? 'platform:global_knowledge:independent_review_approved'
    : 'platform:global_knowledge:independent_review_rejected', entry.id, {
    version: entry.version,
    knowledgeVersionId: entry.knowledgeVersionId
  });
  return { ok: true, entry: platformEditorProjection(entry) };
}

export function publishPlatformGlobalKnowledge(store, context, payload = {}) {
  const entry = find(store, payload.entryId);
  if (entry.status !== 'approved') throw coded('KNOWLEDGE_PUBLISH_NOT_ALLOWED');
  assertVersion(entry, payload.version);
  if (!entry.professionalReview?.approved || !entry.independentReview?.approved) {
    throw coded('KNOWLEDGE_REVIEWS_INCOMPLETE');
  }
  if (entry.createdBy === context.actorUserId) throw coded('KNOWLEDGE_SELF_PUBLISH_FORBIDDEN');
  if (!isCurrentlyEffective(entry)) throw coded('KNOWLEDGE_NOT_CURRENTLY_EFFECTIVE');
  assertSeedKeyConsistency(entry);
  assertUniqueSeedKey(store, entry.seedKey, entry.id);
  assertDetailedGovernanceReady(entry);
  assertKnowledgeSourceReady(entry);
  const timestamp = now();
  const snapshot = freezeSnapshot({
    ...entry,
    status: 'published',
    publishedBy: context.actorUserId,
    publishedAt: timestamp,
    updatedAt: timestamp
  });
  entry.publishedVersions = [...publishedVersions(entry), snapshot];
  entry.activePublishedVersionId = snapshot.knowledgeVersionId;
  Object.assign(entry, structuredClone(snapshot), {
    id: entry.id,
    version: entry.version + 1,
    publishedVersions: entry.publishedVersions,
    activePublishedVersionId: snapshot.knowledgeVersionId
  });
  audit(store, context, 'platform:global_knowledge:published', entry.id, {
    version: entry.version,
    contentVersion: snapshot.contentVersion,
    knowledgeVersionId: snapshot.knowledgeVersionId
  });
  return { ok: true, entry: platformEditorProjection(entry) };
}

export function rollbackPlatformGlobalKnowledge(store, context, payload = {}) {
  const entry = find(store, payload.entryId);
  if (entry.status !== 'published') throw coded('KNOWLEDGE_ROLLBACK_NOT_ALLOWED');
  assertVersion(entry, payload.version);
  const target = publishedVersions(entry).find(
    (item) => item.knowledgeVersionId === String(payload.targetVersionId || '')
  );
  if (!target) throw coded('KNOWLEDGE_VERSION_NOT_FOUND');
  if (target.knowledgeVersionId === entry.activePublishedVersionId) {
    throw coded('KNOWLEDGE_VERSION_ALREADY_ACTIVE');
  }
  assertSeedKeyConsistency(target);
  assertUniqueSeedKey(store, target.seedKey, entry.id);
  assertDetailedGovernanceReady(target);
  assertKnowledgeSourceReady(target);
  const timestamp = now();
  Object.assign(entry, structuredClone(target), {
    id: entry.id,
    status: 'published',
    version: entry.version + 1,
    publishedVersions: entry.publishedVersions,
    activePublishedVersionId: target.knowledgeVersionId,
    rolledBackBy: context.actorUserId,
    rolledBackAt: timestamp,
    rollbackReason: required(payload.reason, 'ROLLBACK_REASON', 1000),
    updatedAt: timestamp
  });
  audit(store, context, 'platform:global_knowledge:rolled_back', entry.id, {
    version: entry.version,
    activePublishedVersionId: target.knowledgeVersionId,
    reason: entry.rollbackReason
  });
  return { ok: true, entry: platformEditorProjection(entry) };
}

function normalizeContent(value) {
  const domain = required(value.domain, 'DOMAIN', 100);
  if (!PLATFORM_KNOWLEDGE_DOMAINS.includes(domain)) throw coded('INVALID_DOMAIN');
  const sourceType = required(value.sourceType, 'SOURCE_TYPE', 100);
  if (!SOURCE_TYPES.has(sourceType)) throw coded('INVALID_SOURCE_TYPE');
  const allowedCapabilityIds = list(value.allowedCapabilityIds, 100, 20);
  if (!allowedCapabilityIds.length) throw coded('REQUIRED_ALLOWED_CAPABILITY_IDS');
  if (allowedCapabilityIds.some((item) => !CAPABILITY_IDS.has(item))) {
    throw coded('INVALID_ALLOWED_CAPABILITY_ID');
  }
  const sourceUri = required(value.sourceUri, 'SOURCE_URI', 1000);
  if (!/^(https:\/\/|platform:\/\/)/.test(sourceUri)) throw coded('INVALID_SOURCE_URI');
  const effectiveFrom = isoDate(value.effectiveFrom, 'EFFECTIVE_FROM', true);
  const expiresAt = isoDate(value.expiresAt, 'EXPIRES_AT', false);
  if (expiresAt && new Date(expiresAt).getTime() <= new Date(effectiveFrom).getTime()) {
    throw coded('INVALID_EFFECTIVE_PERIOD');
  }
  return {
    seedKey: normalizeSeedKey(value.seedKey),
    topicCode: normalizeTopicCode(value.topicCode),
    domain,
    title: required(value.title, 'TITLE', 200),
    summary: required(value.summary, 'SUMMARY', 1000),
    answer: required(value.answer, 'ANSWER', 10000),
    source: required(value.source || value.sourceTitle, 'SOURCE', 500),
    sourceTitle: required(value.sourceTitle || value.source, 'SOURCE_TITLE', 500),
    sourceType,
    sourceUri,
    sourceLocator: required(value.sourceLocator, 'SOURCE_LOCATOR', 1000),
    category: required(value.category, 'CATEGORY', 100),
    knowledgeType: text(value.knowledgeType, 100) || 'business_rule',
    questionPatterns: list(value.questionPatterns, 300, 30),
    keywords: list(value.keywords, 80, 50),
    requiredMaterials: list(value.requiredMaterials, 300, 50),
    allowedOutputs: list(value.allowedOutputs, 300, 30),
    prohibitedActions: list(value.prohibitedActions, 300, 30),
    regions: requiredList(value.regions, 'REGIONS'),
    taxTypes: requiredList(value.taxTypes, 'TAX_TYPES'),
    industries: requiredList(value.industries, 'INDUSTRIES'),
    enterpriseTypes: requiredList(value.enterpriseTypes, 'ENTERPRISE_TYPES'),
    accountingFrameworks: list(value.accountingFrameworks, 100, 20).length
      ? list(value.accountingFrameworks, 100, 20)
      : ['通用'],
    effectiveFrom,
    expiresAt,
    allowedCapabilityIds,
    humanConfirmationRequired: true,
    humanConfirmationScenarios: requiredList(
      value.humanConfirmationScenarios,
      'HUMAN_CONFIRMATION_SCENARIOS',
      300,
      30
    ),
    riskLevel: text(value.riskLevel, 30) || 'medium',
    responsibleRole: text(value.responsibleRole, 100) || '主办会计',
    handoffRole: text(value.handoffRole, 100) || '财税主管',
    sourceStatus: text(value.sourceStatus, 100) || 'current_pending_human_verification',
    sourceCheckedAt: isoDate(value.sourceCheckedAt, 'SOURCE_CHECKED_AT', false),
    reviewDueAt: isoDate(value.reviewDueAt, 'REVIEW_DUE_AT', false),
    requiresProfessionalReview: value.requiresProfessionalReview !== false,
    requiresIndependentReview: value.requiresIndependentReview !== false,
    conflictPriority: text(value.conflictPriority, 1000),
    missingFactResponse: text(value.missingFactResponse, 1000),
    changeSummary: required(value.changeSummary, 'CHANGE_SUMMARY', 500)
  };
}

function platformEditorProjection(entry) {
  return {
    ...structuredClone(entry),
    publishedVersions: publishedVersions(entry).map((item) => structuredClone(item))
  };
}

function publishedProjection(entry) {
  const active = activePublishedVersion(entry);
  if (!active) return null;
  return {
    ...structuredClone(active),
    id: entry.id,
    scope: 'global',
    status: 'published',
    activePublishedVersionId: entry.activePublishedVersionId
  };
}

function activePublishedVersion(entry) {
  const activeId = String(entry.activePublishedVersionId || '');
  if (!activeId) return null;
  return publishedVersions(entry).find((item) => item.knowledgeVersionId === activeId) || null;
}

function publishedVersions(entry) {
  return Array.isArray(entry.publishedVersions) ? entry.publishedVersions : [];
}

function freezeSnapshot(entry) {
  const snapshot = {
    governanceVersion: 'T79-V1',
    scope: 'global',
    seedKey: entry.seedKey || null,
    topicCode: entry.topicCode || null,
    domain: entry.domain,
    title: entry.title,
    summary: entry.summary,
    answer: entry.answer,
    source: entry.source,
    sourceTitle: entry.sourceTitle,
    sourceType: entry.sourceType,
    sourceUri: entry.sourceUri,
    sourceLocator: entry.sourceLocator,
    category: entry.category,
    knowledgeType: entry.knowledgeType || 'business_rule',
    questionPatterns: structuredClone(entry.questionPatterns || []),
    keywords: structuredClone(entry.keywords),
    requiredMaterials: structuredClone(entry.requiredMaterials || []),
    allowedOutputs: structuredClone(entry.allowedOutputs || []),
    prohibitedActions: structuredClone(entry.prohibitedActions || []),
    regions: structuredClone(entry.regions),
    taxTypes: structuredClone(entry.taxTypes),
    industries: structuredClone(entry.industries),
    enterpriseTypes: structuredClone(entry.enterpriseTypes),
    accountingFrameworks: structuredClone(entry.accountingFrameworks || ['通用']),
    effectiveFrom: entry.effectiveFrom,
    expiresAt: entry.expiresAt,
    allowedCapabilityIds: structuredClone(entry.allowedCapabilityIds),
    humanConfirmationRequired: true,
    humanConfirmationScenarios: structuredClone(entry.humanConfirmationScenarios),
    riskLevel: entry.riskLevel || 'medium',
    responsibleRole: entry.responsibleRole || '主办会计',
    handoffRole: entry.handoffRole || '财税主管',
    sourceStatus: entry.sourceStatus || 'current_pending_human_verification',
    sourceCheckedAt: entry.sourceCheckedAt || null,
    reviewDueAt: entry.reviewDueAt || null,
    requiresProfessionalReview: entry.requiresProfessionalReview !== false,
    requiresIndependentReview: entry.requiresIndependentReview !== false,
    conflictPriority: entry.conflictPriority || '',
    missingFactResponse: entry.missingFactResponse || '',
    changeSummary: entry.changeSummary,
    contentVersion: entry.contentVersion,
    knowledgeVersionId: entry.knowledgeVersionId,
    previousVersionId: entry.previousVersionId || null,
    createdBy: entry.createdBy,
    createdAt: entry.createdAt,
    professionalReview: structuredClone(entry.professionalReview),
    independentReview: structuredClone(entry.independentReview),
    status: 'published',
    publishedBy: entry.publishedBy,
    publishedAt: entry.publishedAt,
    updatedAt: entry.updatedAt
  };
  return structuredClone(snapshot);
}

function isCurrentlyEffective(entry, at = new Date()) {
  const instant = at.getTime();
  const starts = new Date(entry.effectiveFrom || '').getTime();
  const ends = entry.expiresAt ? new Date(entry.expiresAt).getTime() : Number.POSITIVE_INFINITY;
  return Number.isFinite(starts) && starts <= instant && ends >= instant;
}

function isKnowledgeSourceCurrent(entry, at = new Date()) {
  const instant = at.getTime();
  if (String(entry.sourceStatus || '') !== 'verified_current') return false;
  const checkedAt = new Date(entry.sourceCheckedAt || '').getTime();
  const reviewDueAt = new Date(entry.reviewDueAt || '').getTime();
  return Number.isFinite(checkedAt)
    && checkedAt <= instant
    && Number.isFinite(reviewDueAt)
    && reviewDueAt >= instant;
}

function assertKnowledgeSourceReady(entry, at = new Date()) {
  if (String(entry.sourceStatus || '') !== 'verified_current') {
    throw coded('KNOWLEDGE_SOURCE_NOT_VERIFIED');
  }
  const instant = at.getTime();
  const checkedAt = new Date(entry.sourceCheckedAt || '').getTime();
  if (!Number.isFinite(checkedAt) || checkedAt > instant) {
    throw coded('KNOWLEDGE_SOURCE_CHECK_REQUIRED');
  }
  const reviewDueAt = new Date(entry.reviewDueAt || '').getTime();
  if (!Number.isFinite(reviewDueAt)) throw coded('KNOWLEDGE_SOURCE_REVIEW_DUE_REQUIRED');
  if (reviewDueAt < instant) throw coded('KNOWLEDGE_SOURCE_REVIEW_OVERDUE');
}

function assertDetailedGovernanceReady(entry) {
  assertListSize(entry.questionPatterns, 2, 'QUESTION_PATTERNS');
  assertListSize(entry.keywords, 3, 'KEYWORDS');
  assertListSize(entry.requiredMaterials, 2, 'REQUIRED_MATERIALS');
  assertListSize(entry.allowedOutputs, 2, 'ALLOWED_OUTPUTS');
  assertListSize(entry.prohibitedActions, 2, 'PROHIBITED_ACTIONS');
  assertListSize(entry.humanConfirmationScenarios, 2, 'HUMAN_CONFIRMATION_SCENARIOS');
  if (!['low', 'medium', 'high'].includes(String(entry.riskLevel || ''))) {
    throw coded('INVALID_RISK_LEVEL');
  }
  required(entry.responsibleRole, 'RESPONSIBLE_ROLE', 100);
  required(entry.handoffRole, 'HANDOFF_ROLE', 100);
  required(entry.conflictPriority, 'CONFLICT_PRIORITY', 1000);
  required(entry.missingFactResponse, 'MISSING_FACT_RESPONSE', 1000);
}

function assertListSize(value, minimum, field) {
  if (!Array.isArray(value) || value.length < minimum) throw coded(`REQUIRED_${field}`);
}

function assertUniqueSeedKey(store, seedKey, excludedEntryId = null) {
  if (!seedKey) return;
  const conflict = knowledge(store).some(
    (entry) => entry.id !== excludedEntryId
      && entry.governanceVersion === 'T79-V1'
      && String(entry.seedKey || '') === seedKey
  );
  if (conflict) throw coded('KNOWLEDGE_SEED_KEY_CONFLICT');
}

function assertSeedKeyConsistency(entry) {
  const seedKey = String(entry.seedKey || '');
  if (!seedKey) throw coded('REQUIRED_SEED_KEY');
  if (!/^t79-v1:[a-z0-9_]+:[a-z0-9_]+$/.test(seedKey)) throw coded('INVALID_SEED_KEY');
  const domain = String(entry.domain || '');
  if (!PLATFORM_KNOWLEDGE_DOMAINS.includes(domain)) throw coded('INVALID_DOMAIN');
  const topicCode = String(entry.topicCode || '');
  if (!topicCode) throw coded('REQUIRED_TOPIC_CODE');
  if (!/^[a-z0-9_]+$/.test(topicCode)) throw coded('INVALID_TOPIC_CODE');
  if (seedKey !== `t79-v1:${domain}:${topicCode}`) {
    throw coded('KNOWLEDGE_SEED_KEY_MISMATCH');
  }
}

function knowledgeSeedIdentity(entry) {
  const seedKey = String(entry?.seedKey || '').trim();
  if (seedKey) return seedKey;
  const domain = String(entry?.domain || '').trim();
  const title = String(entry?.title || '').trim();
  return domain && title ? `${domain}::${title}` : '';
}

function normalizeSeedKey(value) {
  const seedKey = text(value, 200);
  if (!seedKey) return null;
  if (!/^t79-v1:[a-z0-9_]+:[a-z0-9_]+$/.test(seedKey)) throw coded('INVALID_SEED_KEY');
  return seedKey;
}

function normalizeTopicCode(value) {
  const topicCode = text(value, 100);
  if (!topicCode) return null;
  if (!/^[a-z0-9_]+$/.test(topicCode)) throw coded('INVALID_TOPIC_CODE');
  return topicCode;
}

function knowledge(store) {
  store.settings = store.settings && typeof store.settings === 'object' ? store.settings : {};
  store.settings.platformOps = store.settings.platformOps && typeof store.settings.platformOps === 'object'
    ? store.settings.platformOps
    : {};
  store.settings.platformOps.globalKnowledge = Array.isArray(store.settings.platformOps.globalKnowledge)
    ? store.settings.platformOps.globalKnowledge
    : [];
  return store.settings.platformOps.globalKnowledge;
}

function find(store, id) {
  const entry = knowledge(store).find((item) => item.id === String(id || ''));
  if (!entry) throw coded('KNOWLEDGE_NOT_FOUND');
  return entry;
}

function assertVersion(entry, value) {
  if (Number(value) !== Number(entry.version)) throw coded('KNOWLEDGE_VERSION_CONFLICT');
}

function requiredList(value, field, max = 100, limit = 50) {
  const result = list(value, max, limit);
  if (!result.length) throw coded(`REQUIRED_${field}`);
  return result;
}

function list(value, max, limit) {
  const source = Array.isArray(value) ? value : String(value || '').split(/[，,\n、]+/);
  return [...new Set(source.map((item) => text(item, max)).filter(Boolean))].slice(0, limit);
}

function isoDate(value, field, requiredValue) {
  if (!value && !requiredValue) return null;
  const timestamp = new Date(String(value || '')).getTime();
  if (!Number.isFinite(timestamp)) throw coded(requiredValue ? `REQUIRED_${field}` : `INVALID_${field}`);
  return new Date(timestamp).toISOString();
}

function required(value, field, max) {
  const result = text(value, max);
  if (!result) throw coded(`REQUIRED_${field}`);
  return result;
}

function text(value, max) {
  const result = String(value || '').trim();
  if (result.length > max) throw coded('FIELD_TOO_LONG');
  return result;
}

function defined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function audit(store, context, action, resourceId, details = {}) {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.auditLogs.unshift({
    id: `audit_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    actorUserId: context.actorUserId,
    sessionId: context.sessionId || null,
    action,
    resourceType: 'global_knowledge',
    resourceId,
    result: 'success',
    details,
    createdAt: now()
  });
}

function now() {
  return new Date().toISOString();
}

function coded(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
