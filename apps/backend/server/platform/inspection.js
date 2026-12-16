import crypto from 'node:crypto';
import { appendAuthorizationAudit } from '../security/access-context.js';

const INSPECTION_TARGETS = new Set(['org_admin', 'operator', 'customer', 'knowledge']);
const MAX_INSPECTION_DURATION_MS = 15 * 60 * 1000;

export function startPlatformInspection(store, context, payload = {}) {
  const reason = String(payload.reason || '').trim();
  if (reason.length < 6) throw codedError('PLATFORM_INSPECTION_REASON_REQUIRED');
  if (reason.length > 160) throw codedError('PLATFORM_INSPECTION_REASON_INVALID');
  const targetProjection = String(payload.targetProjection || '').trim();
  if (!INSPECTION_TARGETS.has(targetProjection)) throw codedError('PLATFORM_INSPECTION_TARGET_INVALID');

  const organization = findActiveOrganization(store, payload.organizationId);
  const enterprise = targetProjection === 'customer'
    ? findRequiredEnterprise(store, organization.id, payload.enterpriseId)
    : findOptionalEnterprise(store, organization.id, payload.enterpriseId);
  const authSession = (store.authSessions || []).find((item) => item.id === context.sessionId);
  if (!authSession) throw codedError('PLATFORM_INSPECTION_SESSION_INVALID');

  const startedAt = new Date();
  const authExpiry = new Date(authSession.expiresAt || 0);
  if (!Number.isFinite(authExpiry.getTime()) || authExpiry <= startedAt) {
    throw codedError('PLATFORM_INSPECTION_SESSION_INVALID');
  }
  const timestamp = startedAt.toISOString();
  const expiresAt = new Date(Math.min(
    authExpiry.getTime(),
    startedAt.getTime() + MAX_INSPECTION_DURATION_MS
  )).toISOString();
  const inspection = {
    id: `platform_inspection_${crypto.randomUUID()}`,
    actorUserId: context.actorUserId,
    authSessionId: authSession.id,
    organizationId: organization.id,
    enterpriseId: enterprise?.id || null,
    targetProjection,
    reason,
    readOnly: true,
    startedAt: timestamp,
    expiresAt,
    endedAt: null
  };
  ensureInspectionContexts(store);
  store.settings.platformOps.inspections = activeInspectionContexts(store);
  store.settings.platformOps.inspections.unshift(inspection);
  appendInspectionAudit(store, context, inspection, 'platform:inspection_started');
  return { ok: true, inspection: inspectionDTO(store, inspection) };
}

export function getPlatformInspection(store, context, payload = {}) {
  const inspection = requireInspection(store, context, payload.inspectionId);
  appendInspectionAudit(store, context, inspection, 'platform:inspection_read');
  return { ok: true, inspection: inspectionDTO(store, inspection) };
}

export function endPlatformInspection(store, context, payload = {}) {
  const inspection = requireInspection(store, context, payload.inspectionId);
  inspection.endedAt = new Date().toISOString();
  appendInspectionAudit(store, context, inspection, 'platform:inspection_ended');
  return { ok: true, inspectionId: inspection.id, endedAt: inspection.endedAt };
}

function requireInspection(store, context, inspectionId) {
  const id = String(inspectionId || '').trim();
  const inspection = activeInspectionContexts(store).find((item) => {
    return item.id === id
      && item.actorUserId === context.actorUserId
      && item.authSessionId === context.sessionId;
  });
  if (!inspection) throw codedError('PLATFORM_INSPECTION_NOT_FOUND');
  return inspection;
}

function activeInspectionContexts(store) {
  const timestamp = Date.now();
  return ensureInspectionContexts(store).filter((item) => {
    return !item.endedAt && new Date(item.expiresAt || 0).getTime() > timestamp;
  });
}

function ensureInspectionContexts(store) {
  store.settings = store.settings && typeof store.settings === 'object' ? store.settings : {};
  store.settings.platformOps = store.settings.platformOps && typeof store.settings.platformOps === 'object'
    ? store.settings.platformOps
    : {};
  store.settings.platformOps.inspections = Array.isArray(store.settings.platformOps.inspections)
    ? store.settings.platformOps.inspections
    : [];
  return store.settings.platformOps.inspections;
}

function inspectionDTO(store, inspection) {
  const organization = findActiveOrganization(store, inspection.organizationId);
  const enterprise = inspection.enterpriseId
    ? findOptionalEnterprise(store, organization.id, inspection.enterpriseId)
    : null;
  return {
    id: inspection.id,
    organization: safeOrganization(organization),
    enterprise: enterprise ? safeEnterprise(enterprise, store) : null,
    targetProjection: inspection.targetProjection,
    reason: inspection.reason,
    readOnly: true,
    startedAt: inspection.startedAt,
    expiresAt: inspection.expiresAt,
    snapshot: buildInspectionSnapshot(store, organization.id, enterprise?.id, inspection.targetProjection)
  };
}

function buildInspectionSnapshot(store, organizationId, enterpriseId, targetProjection) {
  const inOrganization = (item) => (item.organizationId || item.tenantId) === organizationId;
  const inEnterprise = (item) => !enterpriseId || item.enterpriseId === enterpriseId;
  const scoped = (items) => (items || []).filter(inOrganization).filter(inEnterprise);
  const customerView = targetProjection === 'customer';
  const knowledgeView = targetProjection === 'knowledge';
  return {
    enterprises: (store.enterprises || [])
      .filter((item) => item.organizationId === organizationId && !item.deletedAt)
      .filter((item) => !enterpriseId || item.id === enterpriseId)
      .map((item) => safeEnterprise(item, store)),
    users: (store.users || [])
      .filter((item) => item.organizationId === organizationId && !item.deletedAt)
      .filter((item) => !item.roles?.includes('system_admin'))
      .filter((item) => !customerView || item.enterpriseId === enterpriseId)
      .map(safeUser),
    sessions: [],
    taxTasks: scoped(store.taxTasks).map(safeWorkRecord),
    businessObjects: scoped(store.businessObjects).map(safeWorkRecord),
    businessAlerts: customerView ? [] : scoped(store.businessAlerts).map(safeAlertRecord),
    tickets: scoped(store.tickets).map(safeWorkRecord),
    invoices: scoped(store.invoices).map(safeWorkRecord),
    agentConfigs: customerView ? [] : (store.tenantAgentConfigs || [])
      .filter((item) => item.organizationId === organizationId)
      .map(safeAgentConfig),
    auditLogs: customerView || knowledgeView ? [] : scoped(store.auditLogs).slice(0, 100).map(safeAuditRecord),
    knowledgeRecords: knowledgeView
      ? governedKnowledgeRecords(store, organizationId, enterpriseId)
      : []
  };
}

function governedKnowledgeRecords(store, organizationId, enterpriseId) {
  const versions = new Map((store.knowledgeSourceVersions || []).map((item) => [
    item.knowledgeVersionId,
    item
  ]));
  return (store.knowledgeSources || [])
    .filter((item) => item.organizationId === organizationId)
    .filter((item) => !enterpriseId || !item.enterpriseId || item.enterpriseId === enterpriseId)
    .slice(0, 500)
    .map((source) => safeKnowledgeRecord(source, versions));
}

function safeKnowledgeRecord(source, versions) {
  const activeVersion = versions.get(
    source.publishedVersionId || source.draftVersionId || source.currentVersionId
  );
  return safeRecord({
    knowledgeSourceId: source.knowledgeSourceId,
    organizationId: source.organizationId,
    enterpriseId: source.enterpriseId || null,
    sourceType: source.sourceType,
    scope: source.scope,
    knowledgeLayer: source.knowledgeLayer,
    status: source.status,
    latestVersionNo: source.latestVersionNo,
    sensitivity: source.sensitivity,
    allowedCapabilityIds: source.allowedCapabilityIds,
    effectiveFrom: activeVersion?.effectiveFrom || null,
    expiresAt: activeVersion?.expiresAt || null,
    updatedAt: source.updatedAt
  });
}

function findActiveOrganization(store, organizationId) {
  const id = String(organizationId || '').trim();
  const organization = (store.organizations || []).find((item) => item.id === id && !item.deletedAt);
  if (!organization) throw codedError('PLATFORM_TENANT_NOT_FOUND');
  if (organization.status === 'disabled') throw codedError('PLATFORM_INSPECTION_TARGET_DISABLED');
  return organization;
}

function findRequiredEnterprise(store, organizationId, enterpriseId) {
  if (!String(enterpriseId || '').trim()) throw codedError('PLATFORM_INSPECTION_ENTERPRISE_REQUIRED');
  return findOptionalEnterprise(store, organizationId, enterpriseId);
}

function findOptionalEnterprise(store, organizationId, enterpriseId) {
  const id = String(enterpriseId || '').trim();
  if (!id) return null;
  const enterprise = (store.enterprises || []).find((item) => {
    return item.id === id && item.organizationId === organizationId && !item.deletedAt;
  });
  if (!enterprise) throw codedError('ENTRY_MAPPING_ENTERPRISE_NOT_FOUND');
  if (enterprise.status === 'disabled') throw codedError('PLATFORM_INSPECTION_TARGET_DISABLED');
  return enterprise;
}

function appendInspectionAudit(store, context, inspection, action) {
  appendAuthorizationAudit(store, {
    context: { ...context, organizationId: inspection.organizationId },
    enterpriseId: inspection.enterpriseId,
    action,
    resourceType: 'platform_inspection',
    resourceId: inspection.id,
    result: 'success',
    details: {
      targetOrganizationId: inspection.organizationId,
      targetEnterpriseId: inspection.enterpriseId,
      targetProjection: inspection.targetProjection,
      reason: inspection.reason,
      readOnly: true
    }
  });
}

function safeOrganization(organization) {
  return {
    id: organization.id,
    name: organization.name,
    shortName: organization.shortName || organization.name,
    status: organization.status,
    createdAt: organization.createdAt,
    updatedAt: organization.updatedAt
  };
}

function safeEnterprise(enterprise, store) {
  const responsibleUser = (store.users || []).find((user) => (
    user.id === enterprise.responsibleUserId
      && user.organizationId === enterprise.organizationId
      && user.status !== 'disabled'
  ));
  return safeRecord({
    id: enterprise.id,
    organizationId: enterprise.organizationId,
    name: enterprise.name,
    contactName: enterprise.contactName,
    assignedTeamId: enterprise.assignedTeamId,
    responsibleUserId: responsibleUser?.id || null,
    responsibleUserName: responsibleUser?.name || null,
    servicePlan: enterprise.servicePlan,
    status: enterprise.status,
    onboardingStatus: enterprise.onboardingStatus,
    createdAt: enterprise.createdAt,
    updatedAt: enterprise.updatedAt
  });
}

function safeUser(user) {
  return safeRecord({
    id: user.id,
    organizationId: user.organizationId,
    username: user.username,
    name: user.name,
    role: user.role,
    roleLabel: user.roleLabel,
    positionLabel: user.positionLabel,
    roles: user.roles,
    enterpriseId: user.enterpriseId,
    status: user.status,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt
  });
}

function safeAuditRecord(record) {
  return safeRecord({
    id: record.id,
    organizationId: record.organizationId || record.tenantId,
    enterpriseId: record.enterpriseId,
    actorUserId: record.actorUserId || record.actorId,
    action: record.action,
    resourceType: record.resourceType,
    resourceId: record.resourceId,
    result: record.result,
    createdAt: record.createdAt
  });
}

function safeWorkRecord(record) {
  return safeRecord({
    id: record.id,
    organizationId: record.organizationId || record.tenantId,
    enterpriseId: record.enterpriseId,
    title: record.title || record.summary || record.type,
    type: record.type,
    status: record.status,
    assigneeName: record.assigneeName,
    assigneeRole: record.assigneeRole,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  });
}

function safeAlertRecord(record) {
  return safeRecord({
    id: record.id,
    organizationId: record.organizationId || record.tenantId,
    enterpriseId: record.enterpriseId,
    title: record.title || record.summary || record.type,
    level: record.level || record.severity,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  });
}

function safeAgentConfig(record) {
  return safeRecord({
    id: record.id,
    organizationId: record.organizationId,
    agentId: record.agentId,
    name: record.name,
    enabled: record.enabled,
    model: record.model,
    updatedAt: record.updatedAt
  });
}

function safeRecord(value) {
  return JSON.parse(JSON.stringify(value, (key, item) => {
    if (/password|token|secret|cookie|authorization|credential/i.test(key)) return undefined;
    return item;
  }));
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
