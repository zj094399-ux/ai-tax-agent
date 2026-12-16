import crypto from 'node:crypto';
import { PERMISSIONS } from '../db/statuses.js';
import {
  appendAuthorizationAudit,
  canAccessEnterprise,
  hasPermission
} from '../security/access-context.js';
import { getAIArtifactForContext } from '../ai-artifacts/store.js';
import { BUSINESS_CAPABILITIES } from '../agents/fixed-agent-registry.js';

export const KNOWLEDGE_OS_VERSION = '2026-07-07.p7-03-08.knowledge-os.v1';

export const KNOWLEDGE_SOURCE_TYPES = Object.freeze([
  'tax_policy',
  'organization_sop',
  'customer_profile',
  'historical_voucher',
  'risk_case',
  'historical_communication',
  'service_pricing',
  'contract_template',
  'service_process',
  'service_knowledge'
]);

export const KNOWLEDGE_SCOPES = Object.freeze(['global', 'tenant', 'enterprise']);
export const KNOWLEDGE_SOURCE_STATUSES = Object.freeze(['draft', 'published', 'deprecated']);
export const KNOWLEDGE_VERSION_STATUSES = Object.freeze(['draft', 'published', 'superseded', 'deprecated']);
export const KNOWLEDGE_LAYERS = Object.freeze([
  'customer_service',
  'tax_professional',
  'agency_operations',
  'organization_policy',
  'enterprise_private'
]);
export const KNOWLEDGE_SENSITIVITY_LEVELS = Object.freeze(['internal', 'sensitive', 'highly_sensitive']);
export const KNOWLEDGE_CAPABILITY_IDS = Object.freeze(BUSINESS_CAPABILITIES.map((capability) => capability.id));

const CAPABILITY_ALLOWED_SOURCE_TYPES = Object.freeze({
  customer_service: ['organization_sop', 'customer_profile', 'historical_communication', 'service_pricing', 'contract_template', 'service_process', 'service_knowledge'],
  material_management: ['organization_sop', 'customer_profile', 'historical_communication', 'risk_case', 'service_process', 'service_knowledge'],
  bookkeeping_preparation: ['tax_policy', 'organization_sop', 'historical_voucher', 'risk_case', 'service_process', 'service_knowledge'],
  invoice_processing: ['tax_policy', 'organization_sop', 'customer_profile', 'risk_case', 'service_process', 'service_knowledge'],
  filing_preparation: ['tax_policy', 'organization_sop', 'risk_case', 'service_process', 'service_knowledge'],
  review_center: ['tax_policy', 'organization_sop', 'historical_voucher', 'risk_case', 'historical_communication', 'service_process', 'service_knowledge'],
  risk_monitoring: ['tax_policy', 'organization_sop', 'historical_voucher', 'risk_case', 'historical_communication', 'service_process', 'service_knowledge'],
  service_coordination: ['organization_sop', 'customer_profile', 'historical_communication', 'risk_case', 'service_pricing', 'contract_template', 'service_process', 'service_knowledge'],
  fee_management: ['organization_sop', 'customer_profile', 'historical_communication', 'service_pricing', 'contract_template', 'service_process', 'service_knowledge']
});

export function createKnowledgeSource(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.KNOWLEDGE_EDIT);
  const sourceType = enumText(input.sourceType, KNOWLEDGE_SOURCE_TYPES, 'KNOWLEDGE_SOURCE_TYPE');
  const enterpriseId = cleanText(input.enterpriseId || '', 80);
  const scope = normalizeScope(input.scope, enterpriseId);
  assertSourceScope(store, context, sourceType, scope, enterpriseId);
  const governance = normalizeGovernance(input, sourceType, scope, enterpriseId);
  const timestamp = now();
  const source = {
    knowledgeSourceId: newId('knowledge_source'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId,
    accountBookId: cleanText(input.accountBookId || '', 80),
    sourceType,
    scope,
    ...governance,
    category: requiredText(input.category, 'KNOWLEDGE_CATEGORY', 120),
    title: requiredText(input.title, 'KNOWLEDGE_TITLE', 200),
    status: 'draft',
    latestVersionNo: 1,
    draftVersionId: '',
    publishedVersionId: '',
    currentVersionId: '',
    createdBy: context.actorUserId,
    createdAt: timestamp,
    updatedAt: timestamp,
    knowledgeOsVersion: KNOWLEDGE_OS_VERSION
  };
  const version = buildKnowledgeVersion(source, context, input, 1, 'draft', timestamp);
  source.draftVersionId = version.knowledgeVersionId;
  source.currentVersionId = version.knowledgeVersionId;
  store.knowledgeSources.unshift(source);
  store.knowledgeSourceVersions.unshift(version);
  appendKnowledgeAudit(store, context, source, 'knowledge_os:source_created', {
    sourceType,
    scope,
    versionNo: version.versionNo
  });
  return { source, version };
}

export function createKnowledgeSourceVersion(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.KNOWLEDGE_EDIT);
  const source = findOwnedKnowledgeSource(store, context, input.knowledgeSourceId);
  assertSourceVersion(source, input.expectedLatestVersionNo);
  const timestamp = now();
  const nextVersionNo = source.latestVersionNo + 1;
  const version = buildKnowledgeVersion(source, context, input, nextVersionNo, 'draft', timestamp);
  source.latestVersionNo = nextVersionNo;
  source.draftVersionId = version.knowledgeVersionId;
  source.currentVersionId = source.publishedVersionId || version.knowledgeVersionId;
  source.updatedAt = timestamp;
  store.knowledgeSourceVersions.unshift(version);
  appendKnowledgeAudit(store, context, source, 'knowledge_os:version_created', {
    versionId: version.knowledgeVersionId,
    versionNo: version.versionNo
  });
  return { source, version };
}

export function publishKnowledgeSourceVersion(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.KNOWLEDGE_PUBLISH);
  const source = findOwnedKnowledgeSource(store, context, input.knowledgeSourceId);
  const version = findSourceVersion(store, source, input.knowledgeVersionId || source.draftVersionId);
  if (version.status !== 'draft') throw codedError('KNOWLEDGE_VERSION_NOT_PUBLISHABLE');
  if (!version.allowedCapabilityIds.length) throw codedError('KNOWLEDGE_CAPABILITY_BINDING_REQUIRED');
  assertSourceVersion(source, input.expectedLatestVersionNo);
  if (source.publishedVersionId) {
    const previous = findSourceVersion(store, source, source.publishedVersionId);
    previous.status = 'superseded';
    previous.supersededAt = now();
    previous.updatedAt = previous.supersededAt;
  }
  version.status = 'published';
  version.publishedBy = context.actorUserId;
  version.publishedAt = now();
  version.updatedAt = version.publishedAt;
  source.status = 'published';
  copyGovernance(source, version);
  source.publishedVersionId = version.knowledgeVersionId;
  source.currentVersionId = version.knowledgeVersionId;
  source.draftVersionId = source.draftVersionId === version.knowledgeVersionId ? '' : source.draftVersionId;
  source.updatedAt = version.publishedAt;
  appendKnowledgeAudit(store, context, source, 'knowledge_os:version_published', {
    versionId: version.knowledgeVersionId,
    versionNo: version.versionNo
  });
  return { source, version };
}

export function rollbackKnowledgeSourceVersion(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.KNOWLEDGE_PUBLISH);
  const source = findOwnedKnowledgeSource(store, context, input.knowledgeSourceId);
  const target = findSourceVersion(store, source, input.knowledgeVersionId);
  if (!['superseded', 'published'].includes(target.status)) throw codedError('KNOWLEDGE_ROLLBACK_NOT_ALLOWED');
  if (target.knowledgeVersionId === source.publishedVersionId) throw codedError('KNOWLEDGE_ROLLBACK_NOT_ALLOWED');
  assertSourceVersion(source, input.expectedLatestVersionNo);
  const current = source.publishedVersionId ? findSourceVersion(store, source, source.publishedVersionId) : null;
  if (current) {
    current.status = 'superseded';
    current.supersededAt = now();
    current.updatedAt = current.supersededAt;
  }
  target.status = 'published';
  target.publishedBy = context.actorUserId;
  target.publishedAt = now();
  target.supersededAt = null;
  target.updatedAt = target.publishedAt;
  source.status = 'published';
  source.publishedVersionId = target.knowledgeVersionId;
  source.currentVersionId = target.knowledgeVersionId;
  copyGovernance(source, target);
  source.updatedAt = target.publishedAt;
  appendKnowledgeAudit(store, context, source, 'knowledge_os:version_rolled_back', {
    versionId: target.knowledgeVersionId,
    versionNo: target.versionNo
  });
  return { source, version: target };
}

export function deprecateKnowledgeSource(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.KNOWLEDGE_PUBLISH);
  const source = findOwnedKnowledgeSource(store, context, input.knowledgeSourceId);
  assertSourceVersion(source, input.expectedLatestVersionNo);
  source.status = 'deprecated';
  source.updatedAt = now();
  appendKnowledgeAudit(store, context, source, 'knowledge_os:source_deprecated', {
    reason: cleanText(input.reason || '', 300)
  });
  return { source };
}

export function buildKnowledgeGroundingContext(store, context, input = {}) {
  ensureCollections(store);
  assertReadPermission(context);
  const enterpriseId = cleanText(input.enterpriseId || '', 80);
  if (enterpriseId && !canAccessEnterprise(store, context, enterpriseId)) throw codedError('ENTERPRISE_NOT_FOUND');
  const capabilityId = normalizeCapabilityId(input.capabilityId, false);
  const references = resolveKnowledgeReferences(store, context, input);
  const usableReferences = references.filter((reference) => reference.usable);
  return {
    ok: true,
    purpose: cleanText(input.purpose || 'agent_grounding', 120),
    capabilityId,
    handoffRequired: usableReferences.length === 0,
    needsReview: references.some((reference) => !reference.usable),
    reason: usableReferences.length === 0 ? 'KNOWLEDGE_INSUFFICIENT' : 'KNOWLEDGE_GROUNDED',
    references,
    contextSnippets: usableReferences.map((reference) => ({
      knowledgeSourceId: reference.knowledgeSourceId,
      knowledgeVersionId: reference.knowledgeVersionId,
      sourceType: reference.sourceType,
      title: reference.title,
      versionLabel: reference.versionLabel,
      summary: reference.summary,
      sourceUri: reference.sourceUri,
      effectiveFrom: reference.effectiveFrom,
      expiresAt: reference.expiresAt
    }))
  };
}

export function recordKnowledgeReferences(store, context, input = {}) {
  ensureCollections(store);
  const grounding = buildKnowledgeGroundingContext(store, context, input);
  const timestamp = now();
  const targetRef = input.targetRef ? normalizeRef(input.targetRef, 'TARGET') : null;
  const records = grounding.references.map((reference) => ({
    referenceId: newId('knowledge_reference'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: cleanText(input.enterpriseId || '', 80),
    accountBookId: cleanText(input.accountBookId || '', 80),
    purpose: grounding.purpose,
    targetRef,
    knowledgeSourceId: reference.knowledgeSourceId,
    knowledgeVersionId: reference.knowledgeVersionId,
    sourceType: reference.sourceType,
    category: reference.category,
    status: reference.status,
    usable: reference.usable,
    reason: reference.reason,
    createdBy: context.actorUserId,
    createdAt: timestamp
  }));
  store.knowledgeReferences.unshift(...records);
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: cleanText(input.enterpriseId || '', 80) || null,
    action: 'knowledge_os:references_recorded',
    resourceType: targetRef?.resourceType || 'knowledge_reference',
    resourceId: targetRef?.resourceId || records[0]?.referenceId || null,
    result: grounding.handoffRequired ? 'denied' : 'success',
    details: {
      purpose: grounding.purpose,
      referenceCount: records.length,
      usableCount: records.filter((record) => record.usable).length,
      handoffRequired: grounding.handoffRequired
    }
  });
  return { ...grounding, records };
}

export function attachKnowledgeReferencesToAIArtifact(store, context, input = {}) {
  ensureCollections(store);
  const artifact = getAIArtifactForContext(store, context, requiredText(input.artifactId, 'AI_ARTIFACT_ID', 120));
  const result = recordKnowledgeReferences(store, context, {
    enterpriseId: artifact.enterpriseId,
    accountBookId: artifact.accountBookId,
    purpose: input.purpose || artifact.outputType,
    capabilityId: input.capabilityId || artifact.businessCapabilityId,
    asOf: input.asOf,
    sourceRefs: input.sourceRefs,
    targetRef: { resourceType: 'ai_artifact', resourceId: artifact.artifactId }
  });
  const referencePayload = result.references.map((reference) => ({
    knowledgeSourceId: reference.knowledgeSourceId,
    knowledgeVersionId: reference.knowledgeVersionId,
    sourceType: reference.sourceType,
    category: reference.category,
    title: reference.title,
    versionLabel: reference.versionLabel,
    status: reference.status,
    usable: reference.usable,
    reason: reference.reason,
    expiresAt: reference.expiresAt
  }));
  artifact.outputPayload = {
    ...(artifact.outputPayload || {}),
    knowledgeReferences: referencePayload,
    knowledgeGrounding: {
      handoffRequired: result.handoffRequired,
      needsReview: result.needsReview,
      reason: result.reason
    }
  };
  const existingRefs = new Set((artifact.sourceRefs || []).map((ref) => `${ref.resourceType}:${ref.resourceId}`));
  const knowledgeSourceRefs = result.references
    .filter((reference) => reference.usable)
    .map((reference) => ({ resourceType: 'knowledge_source_version', resourceId: reference.knowledgeVersionId }))
    .filter((ref) => {
      const key = `${ref.resourceType}:${ref.resourceId}`;
      if (existingRefs.has(key)) return false;
      existingRefs.add(key);
      return true;
    });
  artifact.sourceRefs = [...(artifact.sourceRefs || []), ...knowledgeSourceRefs];
  artifact.updatedAt = now();
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: artifact.enterpriseId,
    action: 'knowledge_os:ai_artifact_references_linked',
    resourceType: 'ai_artifact',
    resourceId: artifact.artifactId,
    result: result.handoffRequired ? 'denied' : 'success',
    details: {
      purpose: input.purpose || artifact.outputType,
      referenceCount: result.references.length,
      usableCount: result.references.filter((reference) => reference.usable).length,
      handoffRequired: result.handoffRequired
    }
  });
  return { artifact, grounding: result };
}

function resolveKnowledgeReferences(store, context, input) {
  const sourceRefs = normalizeSourceRefs(input.sourceRefs || []);
  const asOf = input.asOf ? new Date(input.asOf) : new Date();
  if (!Number.isFinite(asOf.getTime())) throw codedError('INVALID_REFERENCE_TIME');
  const capabilityId = normalizeCapabilityId(input.capabilityId, false);
  return sourceRefs.map((ref) => {
    const source = findVisibleKnowledgeSource(store, context, ref.knowledgeSourceId);
    const versionId = cleanText(ref.knowledgeVersionId || source.publishedVersionId || source.currentVersionId, 120);
    const version = findSourceVersion(store, source, versionId);
    const status = referenceStatus(source, version, asOf);
    const capabilityStatus = !capabilityId
      ? { status: 'capability_required', usable: false, reason: 'KNOWLEDGE_CAPABILITY_REQUIRED' }
      : !version.allowedCapabilityIds.includes(capabilityId)
        ? { status: 'capability_not_bound', usable: false, reason: 'KNOWLEDGE_CAPABILITY_NOT_BOUND' }
        : status;
    return {
      knowledgeSourceId: source.knowledgeSourceId,
      knowledgeVersionId: version.knowledgeVersionId,
      sourceType: source.sourceType,
      scope: source.scope,
      category: source.category,
      title: version.title,
      summary: version.summary,
      versionLabel: version.versionLabel,
      status: capabilityStatus.status,
      usable: capabilityStatus.usable,
      reason: capabilityStatus.reason,
      allowedCapabilityIds: version.allowedCapabilityIds,
      sourceUri: version.sourceUri,
      effectiveFrom: version.effectiveFrom,
      expiresAt: version.expiresAt
    };
  });
}

function referenceStatus(source, version, asOf) {
  if (source.status === 'deprecated' || version.status === 'deprecated' || version.status === 'superseded') {
    return { status: 'deprecated', usable: false, reason: 'KNOWLEDGE_DEPRECATED' };
  }
  if (version.status !== 'published') {
    return { status: 'unpublished', usable: false, reason: 'KNOWLEDGE_NOT_PUBLISHED' };
  }
  if (version.effectiveFrom && new Date(version.effectiveFrom) > asOf) {
    return { status: 'not_effective', usable: false, reason: 'KNOWLEDGE_NOT_EFFECTIVE' };
  }
  if (version.expiresAt && new Date(version.expiresAt) < asOf) {
    return { status: 'expired', usable: false, reason: 'KNOWLEDGE_EXPIRED' };
  }
  return { status: 'current', usable: true, reason: 'KNOWLEDGE_CURRENT' };
}

function buildKnowledgeVersion(source, context, input, versionNo, status, timestamp) {
  const governance = normalizeGovernance({ ...source, ...input }, source.sourceType, source.scope, source.enterpriseId);
  return {
    knowledgeVersionId: newId('knowledge_version'),
    knowledgeSourceId: source.knowledgeSourceId,
    tenantId: source.tenantId,
    organizationId: source.organizationId,
    enterpriseId: source.enterpriseId,
    accountBookId: source.accountBookId,
    sourceType: source.sourceType,
    scope: source.scope,
    ...governance,
    category: source.category,
    title: requiredText(input.title || source.title, 'KNOWLEDGE_TITLE', 200),
    summary: requiredText(input.summary || input.answer || '', 'KNOWLEDGE_SUMMARY', 4000),
    sourceUri: cleanText(input.sourceUri || input.source || '', 500),
    contentHash: cleanText(input.contentHash || stableContentHash(input.summary || input.answer || input.title || ''), 160),
    versionNo,
    versionLabel: cleanText(input.versionLabel || `v${versionNo}`, 80),
    status,
    effectiveFrom: normalizeOptionalDate(input.effectiveFrom),
    expiresAt: normalizeOptionalDate(input.expiresAt),
    createdBy: context.actorUserId,
    createdAt: timestamp,
    updatedAt: timestamp,
    publishedBy: '',
    publishedAt: null,
    supersededAt: null
  };
}

function copyGovernance(target, source) {
  for (const key of [
    'knowledgeLayer', 'region', 'taxTypes', 'industries', 'enterpriseTypes',
    'responsibleUserId', 'reviewerUserId', 'sensitivity', 'allowedCapabilityIds',
    'humanConfirmationRequired'
  ]) target[key] = structuredClone(source[key]);
}

function normalizeGovernance(input, sourceType, scope, enterpriseId) {
  const knowledgeLayer = enumText(input.knowledgeLayer || defaultLayerForSourceType(sourceType), KNOWLEDGE_LAYERS, 'KNOWLEDGE_LAYER');
  const allowedCapabilityIds = normalizeCapabilityIds(input.allowedCapabilityIds || input.capabilityIds);
  for (const capabilityId of allowedCapabilityIds) {
    if (!CAPABILITY_ALLOWED_SOURCE_TYPES[capabilityId]?.includes(sourceType)) {
      throw codedError('KNOWLEDGE_CAPABILITY_SOURCE_TYPE_MISMATCH');
    }
  }
  if (scope === 'enterprise' && !enterpriseId) throw codedError('ENTERPRISE_REQUIRED_FOR_KNOWLEDGE_SCOPE');
  return {
    knowledgeLayer,
    region: cleanText(input.region || '中国大陆', 80),
    taxTypes: normalizeTextList(input.taxTypes, 20, 80),
    industries: normalizeTextList(input.industries, 20, 120),
    enterpriseTypes: normalizeTextList(input.enterpriseTypes, 20, 80),
    responsibleUserId: cleanText(input.responsibleUserId || input.ownerUserId || '', 120),
    reviewerUserId: cleanText(input.reviewerUserId || '', 120),
    sensitivity: enumText(input.sensitivity || (enterpriseId ? 'highly_sensitive' : 'internal'), KNOWLEDGE_SENSITIVITY_LEVELS, 'KNOWLEDGE_SENSITIVITY'),
    allowedCapabilityIds,
    humanConfirmationRequired: normalizeTextList(input.humanConfirmationRequired, 20, 160)
  };
}

function defaultLayerForSourceType(sourceType) {
  if (sourceType === 'tax_policy') return 'tax_professional';
  if (['organization_sop', 'service_pricing', 'contract_template', 'service_process', 'service_knowledge'].includes(sourceType)) return 'organization_policy';
  if (sourceType === 'risk_case') return 'agency_operations';
  return 'enterprise_private';
}

function normalizeCapabilityIds(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(/[\s,，、]+/);
  const unique = [...new Set(values.map((item) => cleanText(item, 100)).filter(Boolean))];
  if (unique.length > 9) throw codedError('TOO_MANY_KNOWLEDGE_CAPABILITIES');
  if (unique.some((item) => !KNOWLEDGE_CAPABILITY_IDS.includes(item))) throw codedError('INVALID_KNOWLEDGE_CAPABILITY');
  return unique;
}

function normalizeCapabilityId(value, required = true) {
  const text = cleanText(value || '', 100);
  if (!text && !required) return '';
  if (!KNOWLEDGE_CAPABILITY_IDS.includes(text)) throw codedError('INVALID_KNOWLEDGE_CAPABILITY');
  return text;
}

function normalizeTextList(value, maxItems, maxLength) {
  const values = Array.isArray(value) ? value : String(value || '').split(/[\s,，、]+/);
  return [...new Set(values.map((item) => cleanText(item, maxLength)).filter(Boolean))].slice(0, maxItems);
}

function assertSourceScope(store, context, sourceType, scope, enterpriseId) {
  if (scope === 'enterprise' && !enterpriseId) throw codedError('ENTERPRISE_REQUIRED_FOR_KNOWLEDGE_SCOPE');
  if (enterpriseId && !canAccessEnterprise(store, context, enterpriseId)) throw codedError('ENTERPRISE_NOT_FOUND');
  if (scope === 'global') throw codedError('KNOWLEDGE_GLOBAL_SCOPE_FORBIDDEN');
  if (['customer_profile', 'historical_voucher', 'historical_communication'].includes(sourceType) && !enterpriseId) {
    throw codedError('ENTERPRISE_REQUIRED_FOR_PRIVATE_KNOWLEDGE');
  }
}

function findOwnedKnowledgeSource(store, context, knowledgeSourceId) {
  const source = (store.knowledgeSources || []).find((item) => item.knowledgeSourceId === knowledgeSourceId);
  if (!source || source.organizationId !== context.organizationId
    || (source.enterpriseId && !canAccessEnterprise(store, context, source.enterpriseId))) {
    throw codedError('KNOWLEDGE_SOURCE_NOT_FOUND');
  }
  return source;
}

function findVisibleKnowledgeSource(store, context, knowledgeSourceId) {
  const source = (store.knowledgeSources || []).find((item) => item.knowledgeSourceId === knowledgeSourceId);
  const visible = source
    && source.organizationId === context.organizationId
    && (!source.enterpriseId || canAccessEnterprise(store, context, source.enterpriseId));
  if (!visible) throw codedError('KNOWLEDGE_SOURCE_NOT_FOUND');
  return source;
}

function findSourceVersion(store, source, knowledgeVersionId) {
  const version = (store.knowledgeSourceVersions || []).find((item) => {
    return item.knowledgeVersionId === knowledgeVersionId
      && item.knowledgeSourceId === source.knowledgeSourceId;
  });
  if (!version) throw codedError('KNOWLEDGE_VERSION_NOT_FOUND');
  return version;
}

function appendKnowledgeAudit(store, context, source, action, details = {}) {
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: source.enterpriseId || null,
    action,
    resourceType: 'knowledge_source',
    resourceId: source.knowledgeSourceId,
    result: 'success',
    details
  });
}

function assertReadPermission(context) {
  if (!hasPermission(context, PERMISSIONS.CONVERSATION_READ)
    && !hasPermission(context, PERMISSIONS.KNOWLEDGE_EDIT)
    && !hasPermission(context, PERMISSIONS.KNOWLEDGE_PUBLISH)) {
    throw codedError('PERMISSION_DENIED');
  }
}

function assertPermission(context, permission) {
  if (!hasPermission(context, permission)) throw codedError('PERMISSION_DENIED');
}

function assertSourceVersion(source, expectedLatestVersionNo) {
  const expected = Number(expectedLatestVersionNo);
  if (!Number.isInteger(expected) || expected !== source.latestVersionNo) {
    throw codedError('KNOWLEDGE_SOURCE_VERSION_CONFLICT');
  }
}

function normalizeScope(scope, enterpriseId) {
  const value = cleanText(scope || '', 40);
  if (value && !KNOWLEDGE_SCOPES.includes(value)) throw codedError('INVALID_KNOWLEDGE_SCOPE');
  if (value) return value;
  return enterpriseId ? 'enterprise' : 'tenant';
}

function normalizeSourceRefs(value) {
  if (!Array.isArray(value)) throw codedError('INVALID_KNOWLEDGE_SOURCE_REFS');
  return value.slice(0, 30).map((item) => ({
    knowledgeSourceId: requiredText(item.knowledgeSourceId, 'KNOWLEDGE_SOURCE_ID', 120),
    knowledgeVersionId: cleanText(item.knowledgeVersionId || '', 120)
  }));
}

function normalizeRef(item, prefix) {
  return {
    resourceType: requiredText(item.resourceType, `${prefix}_RESOURCE_TYPE`, 80),
    resourceId: requiredText(item.resourceId, `${prefix}_RESOURCE_ID`, 120)
  };
}

function normalizeOptionalDate(value) {
  const text = cleanText(value || '', 40);
  if (!text) return null;
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) throw codedError('INVALID_KNOWLEDGE_DATE');
  return date.toISOString();
}

function stableContentHash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function enumText(value, allowed, field) {
  const text = requiredText(value, field, 120);
  if (!allowed.includes(text)) throw codedError(`INVALID_${field}`);
  return text;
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

function ensureCollections(store) {
  store.knowledgeSources = Array.isArray(store.knowledgeSources) ? store.knowledgeSources : [];
  store.knowledgeSourceVersions = Array.isArray(store.knowledgeSourceVersions) ? store.knowledgeSourceVersions : [];
  store.knowledgeReferences = Array.isArray(store.knowledgeReferences) ? store.knowledgeReferences : [];
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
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
