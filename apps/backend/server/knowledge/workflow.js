import crypto from 'node:crypto';
import { PERMISSIONS } from '../db/statuses.js';
import {
  appendAuthorizationAudit,
  canAccessEnterprise,
  hasPermission
} from '../security/access-context.js';
import { listPublishedPlatformGlobalKnowledge } from '../platform/global-knowledge.js';

const trustedPlatformGlobalKnowledgeByStore = new WeakMap();

/**
 * Binds repository-produced platform knowledge to this in-memory request store.
 *
 * The trust decision is conveyed by the server call boundary, not by a field on
 * an entry. A WeakMap cannot be populated through JSON/request data and is not
 * copied by structuredClone or persistence serializers.
 */
export function bindTrustedPlatformGlobalKnowledge(store, entries = []) {
  if (!store || typeof store !== 'object') throw codedError('INVALID_KNOWLEDGE_STORE');
  const trusted = (Array.isArray(entries) ? entries : [])
    .filter(isGovernedPublishedPlatformProjection)
    .map((entry) => structuredClone(entry));
  trustedPlatformGlobalKnowledgeByStore.set(store, trusted);
  return store;
}

export function createKnowledgeDraft(store, context, payload) {
  assertPermission(context, PERMISSIONS.KNOWLEDGE_EDIT);
  if (payload.enterpriseId && !canAccessEnterprise(store, context, payload.enterpriseId)) {
    throw codedError('KNOWLEDGE_NOT_FOUND');
  }
  const timestamp = new Date().toISOString();
  const scope = normalizeScope(payload.scope, payload.enterpriseId);
  assertTenantKnowledgeScope(scope);
  const entry = {
    id: `knowledge_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    tenantId: context.organizationId,
    enterpriseId: payload.enterpriseId || null,
    title: requiredText(payload.title, 'TITLE', 200),
    answer: requiredText(payload.answer, 'ANSWER', 5000),
    source: cleanText(payload.source || '内部虚构知识来源', 500),
    keywords: normalizeKeywords(payload.keywords),
    confidence: normalizeConfidence(payload.confidence),
    category: normalizeCategory(payload.category),
    scope,
    status: 'draft',
    version: 1,
    createdBy: context.actorUserId,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  store.knowledgeBase.unshift(entry);
  appendAudit(store, context, entry, 'knowledge:draft_created');
  return { ok: true, entry };
}

export function updateKnowledgeDraft(store, context, payload) {
  assertPermission(context, PERMISSIONS.KNOWLEDGE_EDIT);
  const entry = findScopedEntry(store, context, payload.entryId);
  if (entry.status !== 'draft') throw codedError('KNOWLEDGE_NOT_EDITABLE');
  assertVersion(entry, payload.version);
  const before = knowledgeSnapshot(entry);
  if (payload.title !== undefined) entry.title = requiredText(payload.title, 'TITLE', 200);
  if (payload.answer !== undefined) entry.answer = requiredText(payload.answer, 'ANSWER', 5000);
  if (payload.source !== undefined) entry.source = cleanText(payload.source, 500);
  if (payload.keywords !== undefined) entry.keywords = normalizeKeywords(payload.keywords);
  if (payload.confidence !== undefined) entry.confidence = normalizeConfidence(payload.confidence);
  if (payload.category !== undefined) entry.category = normalizeCategory(payload.category);
  if (payload.scope !== undefined) {
    const scope = normalizeScope(payload.scope, entry.enterpriseId);
    assertTenantKnowledgeScope(scope);
    entry.scope = scope;
  }
  entry.version += 1;
  entry.updatedAt = new Date().toISOString();
  appendAudit(store, context, entry, 'knowledge:draft_updated', {
    before,
    after: knowledgeSnapshot(entry)
  });
  return { ok: true, entry };
}

export function publishKnowledgeEntry(store, context, payload) {
  assertPermission(context, PERMISSIONS.KNOWLEDGE_PUBLISH);
  const entry = findScopedEntry(store, context, payload.entryId);
  if (!['draft', 'pending_review'].includes(entry.status)) {
    throw codedError('KNOWLEDGE_PUBLISH_NOT_ALLOWED');
  }
  assertVersion(entry, payload.version);
  entry.status = 'published';
  entry.version += 1;
  entry.publishedBy = context.actorUserId;
  entry.publishedAt = new Date().toISOString();
  entry.updatedAt = entry.publishedAt;
  appendAudit(store, context, entry, 'knowledge:published');
  return { ok: true, entry };
}

export function listKnowledgeForContext(store, context, {
  status,
  enterpriseId,
  category,
  scope,
  page = 1,
  pageSize = 50,
  sortBy = 'updatedAt',
  sortDirection = 'desc'
} = {}) {
  assertPermission(context, PERMISSIONS.CONVERSATION_READ);
  const sorts = new Set(['createdAt', 'updatedAt', 'title', 'status', 'version']);
  if (!sorts.has(sortBy)) throw codedError('INVALID_SORT_FIELD');
  if (!['asc', 'desc'].includes(sortDirection)) throw codedError('INVALID_SORT_DIRECTION');
  const safePage = boundedInteger(page, 1, 100000, 'PAGE');
  const safePageSize = boundedInteger(pageSize, 1, 100, 'PAGE_SIZE');
  if (enterpriseId && !canAccessEnterprise(store, context, enterpriseId)) {
    throw codedError('KNOWLEDGE_NOT_FOUND');
  }
  const canEdit = hasPermission(context, PERMISSIONS.KNOWLEDGE_EDIT);
  // 机构侧只能消费平台服务端生成的已发布可信快照。
  // 不读取编辑区原始记录，也不相信记录自身携带的 scope/status 声明。
  const platformGlobalKnowledge = trustedPublishedPlatformGlobalKnowledge(store);
  const platformGlobalIds = new Set(platformGlobalKnowledge.map((entry) => entry.id));
  const byId = new Map(
    [...(store.knowledgeBase || []), ...platformGlobalKnowledge].map((entry) => [entry.id, entry])
  );
  const items = [...byId.values()].filter((entry) => {
    const organizationId = entry.organizationId || entry.tenantId;
    const visibleStatus = canEdit || entry.status === 'published' || !entry.status;
    const enterpriseVisible = !entry.enterpriseId
      || context.allowedEnterpriseIds.includes(entry.enterpriseId);
    // 跨租户共享只接受平台运营治理的全局知识，机构草稿永不成为全局事实。
    const orgVisible = organizationId === context.organizationId || platformGlobalIds.has(entry.id);
    return orgVisible
      && visibleStatus
      && enterpriseVisible
      && (!enterpriseId || entry.enterpriseId === enterpriseId)
      && (!status || entry.status === status)
      && (!category || entry.category === category)
      && (!scope || entry.scope === scope);
  });
  items.sort((left, right) => {
    const comparison = String(left[sortBy] ?? '').localeCompare(String(right[sortBy] ?? ''));
    return sortDirection === 'asc' ? comparison : -comparison;
  });
  const offset = (safePage - 1) * safePageSize;
  return {
    items: items.slice(offset, offset + safePageSize),
    total: items.length,
    page: safePage,
    pageSize: safePageSize
  };
}

export function projectTrustedKnowledgeSearchStore(store) {
  const platformGlobalKnowledge = trustedPublishedPlatformGlobalKnowledge(store)
    .map((entry) => ({
      ...entry,
      trustedPlatformProjection: true
    }));
  const platformIds = new Set(platformGlobalKnowledge.map((entry) => entry.id));
  const tenantKnowledge = (store.knowledgeBase || []).filter((entry) => {
    if (platformIds.has(entry.id)) return false;
    // T79 平台知识只能从发布服务的可信快照进入检索，不能接受业务数据或客户端伪造。
    return !(entry.governanceVersion === 'T79-V1' && entry.scope === 'global');
  });
  return {
    ...store,
    knowledgeBase: [...tenantKnowledge, ...platformGlobalKnowledge]
  };
}

/**
 * Resolves the immutable published knowledge versions that may be captured by
 * a workflow task. Platform global knowledge is accepted only through the
 * trusted projection above. Tenant knowledge may come from the legacy
 * knowledge entry store or from Knowledge OS source/version records.
 */
export function resolveTrustedKnowledgeVersionsForContext(store, {
  organizationId,
  enterpriseId = '',
  capabilityId,
  asOf = new Date().toISOString(),
  selectedKnowledgeIds = []
} = {}) {
  const instant = Date.parse(asOf);
  if (!Number.isFinite(instant)) return [];
  const selected = new Set(
    (Array.isArray(selectedKnowledgeIds) ? selectedKnowledgeIds : [])
      .map((value) => String(value || '').trim())
      .filter(Boolean)
  );
  const resolved = [];
  const projected = projectTrustedKnowledgeSearchStore(store);

  for (const entry of projected.knowledgeBase || []) {
    if (!isUsableProjectedKnowledgeEntry(entry, {
      organizationId,
      enterpriseId,
      capabilityId,
      instant,
      selected
    })) continue;
    resolved.push({
      knowledgeSourceId: String(entry.id || ''),
      knowledgeVersionId: String(
        entry.knowledgeVersionId || entry.activePublishedVersionId || ''
      ),
      scope: entry.scope,
      sourceKind: entry.scope === 'global'
        ? 'trusted_platform_global'
        : 'tenant_knowledge_entry'
    });
  }

  const versionsById = new Map(
    (store.knowledgeSourceVersions || []).map((version) => [
      String(version?.knowledgeVersionId || ''),
      version
    ])
  );
  for (const source of store.knowledgeSources || []) {
    const version = versionsById.get(String(source?.publishedVersionId || ''));
    if (!isUsableKnowledgeOsVersion(source, version, {
      organizationId,
      enterpriseId,
      capabilityId,
      instant,
      selected
    })) continue;
    resolved.push({
      knowledgeSourceId: String(source.knowledgeSourceId),
      knowledgeVersionId: String(version.knowledgeVersionId),
      scope: source.scope,
      sourceKind: 'knowledge_os'
    });
  }

  return [...new Map(
    resolved.map((item) => [item.knowledgeVersionId, item])
  ).values()];
}

function isUsableProjectedKnowledgeEntry(entry, {
  organizationId,
  enterpriseId,
  capabilityId,
  instant,
  selected
}) {
  if (!entry || entry.status !== 'published') return false;
  const entryOrganizationId = String(entry.organizationId || entry.tenantId || '');
  const global = entry.scope === 'global';
  if (global) {
    // This marker is assigned by projectTrustedKnowledgeSearchStore only after
    // resolving the WeakMap-backed platform projection.
    if (
      entry.trustedPlatformProjection !== true
      || entry.governanceVersion !== 'T79-V1'
    ) return false;
  } else {
    if (entryOrganizationId !== String(organizationId || '')) return false;
    if (!knowledgeEntryReferences(entry).some((id) => selected.has(id))) {
      return false;
    }
  }
  if (
    entry.enterpriseId
    && enterpriseId
    && String(entry.enterpriseId) !== String(enterpriseId)
  ) return false;
  if (
    !Array.isArray(entry.allowedCapabilityIds)
    || !entry.allowedCapabilityIds.includes(capabilityId)
  ) return false;
  const versionId = String(
    entry.knowledgeVersionId || entry.activePublishedVersionId || ''
  );
  if (!versionId) return false;
  if (
    entry.activePublishedVersionId
    && String(entry.activePublishedVersionId) !== versionId
  ) return false;
  if (
    entry.professionalReview?.approved !== true
    || entry.independentReview?.approved !== true
    || entry.humanConfirmationRequired !== true
    || entry.sourceStatus !== 'verified_current'
  ) return false;
  if (!isEffectiveAt(entry, instant, {
    effectiveRequired: true,
    sourceFreshnessRequired: true
  })) return false;
  return true;
}

function isUsableKnowledgeOsVersion(source, version, {
  organizationId,
  enterpriseId,
  capabilityId,
  instant,
  selected
}) {
  if (!source || !version) return false;
  const sourceId = String(source.knowledgeSourceId || '');
  const versionId = String(version.knowledgeVersionId || '');
  const sourceOrganizationId = String(source.organizationId || source.tenantId || '');
  const versionOrganizationId = String(version.organizationId || version.tenantId || '');
  if (
    !sourceId
    || !versionId
    || sourceOrganizationId !== String(organizationId || '')
    || versionOrganizationId !== sourceOrganizationId
    || String(version.knowledgeSourceId || '') !== sourceId
    || String(version.scope || '') !== String(source.scope || '')
    || source.status !== 'published'
    || version.status !== 'published'
    || String(source.publishedVersionId || '') !== versionId
    || (
      source.currentVersionId
      && String(source.currentVersionId) !== versionId
    )
  ) return false;
  if (!selected.has(sourceId) && !selected.has(versionId)) return false;
  const sourceEnterpriseId = String(source.enterpriseId || '');
  const versionEnterpriseId = String(version.enterpriseId || '');
  if (sourceEnterpriseId !== versionEnterpriseId) return false;
  if (
    sourceEnterpriseId
    && enterpriseId
    && sourceEnterpriseId !== String(enterpriseId)
  ) return false;
  if (!['tenant', 'enterprise'].includes(source.scope)) return false;
  if (
    !Array.isArray(version.allowedCapabilityIds)
    || !version.allowedCapabilityIds.includes(capabilityId)
  ) return false;
  if (
    !Array.isArray(version.humanConfirmationRequired)
    || version.humanConfirmationRequired.length === 0
  ) return false;
  const createdBy = String(version.createdBy || '');
  const publishedBy = String(version.publishedBy || '');
  if (!createdBy || !publishedBy || createdBy === publishedBy) return false;
  return isEffectiveAt(version, instant);
}

function isEffectiveAt(entry, instant, {
  effectiveRequired = false,
  sourceFreshnessRequired = false
} = {}) {
  const effectiveFrom = entry.effectiveFrom
    ? Date.parse(entry.effectiveFrom)
    : Number.NEGATIVE_INFINITY;
  if (
    (entry.effectiveFrom && !Number.isFinite(effectiveFrom))
    ||
    (effectiveRequired && !Number.isFinite(effectiveFrom))
    || effectiveFrom > instant
  ) return false;
  if (entry.expiresAt) {
    const expiresAt = Date.parse(entry.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt < instant) return false;
  }
  if (sourceFreshnessRequired) {
    const sourceCheckedAt = Date.parse(entry.sourceCheckedAt || '');
    const reviewDueAt = Date.parse(entry.reviewDueAt || '');
    if (
      !Number.isFinite(sourceCheckedAt)
      || sourceCheckedAt > instant
      || !Number.isFinite(reviewDueAt)
      || reviewDueAt < instant
    ) return false;
  }
  return true;
}

function knowledgeEntryReferences(entry) {
  return [
    entry.id,
    entry.knowledgeVersionId,
    entry.activePublishedVersionId
  ].map((value) => String(value || '')).filter(Boolean);
}

function trustedPublishedPlatformGlobalKnowledge(store) {
  // PostgreSQL request stores are explicitly bound by the repository service.
  // Once bound, never fall back to serializable tenant settings, even when the
  // repository returns no global knowledge.
  const source = trustedPlatformGlobalKnowledgeByStore.has(store)
    ? trustedPlatformGlobalKnowledgeByStore.get(store)
    : listPublishedPlatformGlobalKnowledge(store);
  return (source || []).map((entry) => structuredClone(entry));
}

function isGovernedPublishedPlatformProjection(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const knowledgeVersionId = String(entry.knowledgeVersionId || '');
  const activePublishedVersionId = String(entry.activePublishedVersionId || '');
  if (
    !String(entry.id || '')
    || entry.governanceVersion !== 'T79-V1'
    || entry.scope !== 'global'
    || entry.status !== 'published'
    || !knowledgeVersionId
    || activePublishedVersionId !== knowledgeVersionId
    || entry.professionalReview?.approved !== true
    || entry.independentReview?.approved !== true
    || entry.humanConfirmationRequired !== true
    || entry.sourceStatus !== 'verified_current'
  ) {
    return false;
  }
  const instant = Date.now();
  const effectiveFrom = new Date(entry.effectiveFrom || '').getTime();
  const expiresAt = entry.expiresAt
    ? new Date(entry.expiresAt).getTime()
    : Number.POSITIVE_INFINITY;
  const sourceCheckedAt = new Date(entry.sourceCheckedAt || '').getTime();
  const reviewDueAt = new Date(entry.reviewDueAt || '').getTime();
  return Number.isFinite(effectiveFrom)
    && effectiveFrom <= instant
    && expiresAt >= instant
    && Number.isFinite(sourceCheckedAt)
    && sourceCheckedAt <= instant
    && Number.isFinite(reviewDueAt)
    && reviewDueAt >= instant;
}

function findScopedEntry(store, context, entryId) {
  const entry = (store.knowledgeBase || []).find((item) => item.id === entryId);
  const organizationId = entry?.organizationId || entry?.tenantId;
  if (!entry
    || organizationId !== context.organizationId
    || (entry.enterpriseId && !canAccessEnterprise(store, context, entry.enterpriseId))) {
    throw codedError('KNOWLEDGE_NOT_FOUND');
  }
  return entry;
}

function appendAudit(store, context, entry, action, details = {}) {
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: entry.enterpriseId || null,
    action,
    resourceType: 'knowledge_entry',
    resourceId: entry.id,
    result: 'success',
    details: { version: entry.version, ...details }
  });
}

function knowledgeSnapshot(entry) {
  return {
    title: entry.title,
    source: entry.source,
    status: entry.status,
    version: entry.version,
    answerLength: String(entry.answer || '').length
  };
}

function assertPermission(context, permission) {
  if (!hasPermission(context, permission)) throw codedError('PERMISSION_DENIED');
}

function assertVersion(entry, version) {
  if (!Number.isInteger(Number(version)) || Number(version) !== Number(entry.version || 1)) {
    throw codedError('KNOWLEDGE_VERSION_CONFLICT');
  }
}

function normalizeKeywords(value) {
  const values = Array.isArray(value)
    ? value
    : String(value || '').split(/[,\s，、]+/);
  return [...new Set(values.map((item) => cleanText(item, 80)).filter(Boolean))].slice(0, 50);
}

function normalizeConfidence(value) {
  const number = Number(value ?? 0.8);
  if (!Number.isFinite(number) || number < 0 || number > 1) {
    throw codedError('INVALID_CONFIDENCE');
  }
  return Math.round(number * 10000) / 10000;
}

function normalizeCategory(value) {
  return cleanText(value || '', 100);
}

const KNOWLEDGE_SCOPES = ['global', 'tenant', 'enterprise'];
function normalizeScope(scope, enterpriseId) {
  const value = String(scope || '').trim();
  if (KNOWLEDGE_SCOPES.includes(value)) return value;
  return enterpriseId ? 'enterprise' : 'tenant';
}

function assertTenantKnowledgeScope(scope) {
  if (scope === 'global') throw codedError('KNOWLEDGE_GLOBAL_SCOPE_FORBIDDEN');
}

function requiredText(value, field, maxLength) {
  const text = cleanText(value, maxLength);
  if (!text) throw codedError(`REQUIRED_${field}`);
  return text;
}

function cleanText(value, maxLength) {
  const text = String(value || '').trim();
  if (text.length > maxLength) throw codedError('FIELD_TOO_LONG');
  return text;
}

function boundedInteger(value, minimum, maximum, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw codedError(`INVALID_${field}`);
  }
  return number;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
