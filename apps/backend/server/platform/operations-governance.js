import crypto from 'node:crypto';

export const PLATFORM_SUPPLIER_STAGES = Object.freeze([
  'candidate_evaluation',
  'contract_negotiation',
  'test_integration',
  'production_validation',
  'active',
  'paused',
  'terminated'
]);

const TASK_STATE_V2_ROLLOUT_FEATURES = Object.freeze([
  ['customer_service', '客户服务状态试点'],
  ['material_management', '资料管理状态试点'],
  ['bookkeeping_preparation', '做账准备状态试点'],
  ['invoice_processing', '开票办理状态试点'],
  ['filing_preparation', '申报准备状态试点'],
  ['review_center', '审核状态试点'],
  ['risk_monitoring', '风险提醒状态试点'],
  ['service_coordination', '服务协调状态试点'],
  ['fee_management', '费用管理状态试点']
].map(([capabilityId, name]) => ({
  key: `task_state_v2_${capabilityId}`,
  name,
  description: '仅对一个内部测试机构的新任务启用多维状态双写，不调用外部接口。',
  taskStateV2CapabilityId: capabilityId
})));

export const PLATFORM_ROLLOUT_FEATURES = Object.freeze([
  {
    key: 'customer_service_intake',
    name: '客户事项智能整理',
    description: '整理客户原始需求和资料清单，结果必须由财税人员确认。'
  },
  {
    key: 'invoice_draft_assist',
    name: '开票草稿辅助',
    description: '生成开票资料核对草稿，不调用真实开票接口。'
  },
  {
    key: 'accounting_review_assist',
    name: '做账审核提示',
    description: '提供差异和风险提示，不写入正式账务。'
  },
  {
    key: 'knowledge_suggestions',
    name: '知识建议',
    description: '在业务页面提供有来源的通用知识建议。'
  },
  ...TASK_STATE_V2_ROLLOUT_FEATURES
]);

const supplierCapabilities = new Set([
  'model',
  'ocr',
  'object_storage',
  'enterprise_messaging',
  'alerting',
  'central_logging',
  'payment',
  'tax_interface'
]);
const secretFieldPattern = /(api.?key|secret|token|credential|password|private.?key)/i;

export function listPlatformSuppliers(store, context) {
  audit(store, context, 'platform:suppliers:list', 'supplier_governance', null);
  const suppliers = governance(store).suppliers
    .map((supplier) => ({
      ...supplier,
      capabilityState: context.capabilityStates?.[supplier.capabilityId] || 'disabled',
      costs: supplier.costs || []
    }))
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  return { ok: true, suppliers, total: suppliers.length, stages: PLATFORM_SUPPLIER_STAGES };
}

export function upsertPlatformSupplier(store, context, payload = {}) {
  rejectSecrets(payload);
  const records = governance(store).suppliers;
  const current = payload.supplierId
    ? records.find((item) => item.id === String(payload.supplierId))
    : null;
  if (payload.supplierId && !current) throw coded('SUPPLIER_NOT_FOUND');
  const capabilityId = String(payload.capabilityId ?? current?.capabilityId ?? '').trim();
  if (!supplierCapabilities.has(capabilityId)) throw coded('SUPPLIER_CAPABILITY_NOT_ALLOWED');
  const stage = String(payload.stage ?? current?.stage ?? 'candidate_evaluation');
  if (!PLATFORM_SUPPLIER_STAGES.includes(stage)) throw coded('SUPPLIER_STAGE_NOT_ALLOWED');
  if (stage === 'active' && context.capabilityStates?.[capabilityId] !== 'available') {
    throw coded('SUPPLIER_CAPABILITY_NOT_AVAILABLE');
  }
  const timestamp = now();
  const supplier = {
    id: current?.id || `supplier_${crypto.randomUUID()}`,
    capabilityId,
    name: required(payload.name ?? current?.name, 'SUPPLIER_NAME', 160),
    stage,
    owner: required(payload.owner ?? current?.owner, 'SUPPLIER_OWNER', 80),
    nextAction: text(payload.nextAction ?? current?.nextAction, 300),
    note: text(payload.note ?? current?.note, 1000),
    costs: Array.isArray(current?.costs) ? current.costs : [],
    createdAt: current?.createdAt || timestamp,
    createdBy: current?.createdBy || context.actorUserId,
    updatedAt: timestamp,
    updatedBy: context.actorUserId
  };
  if (current) Object.assign(current, supplier);
  else records.unshift(supplier);
  audit(store, context, current ? 'platform:supplier:updated' : 'platform:supplier:created', 'supplier_governance', supplier.id, {
    capabilityId,
    stage
  });
  return { ok: true, supplier };
}

export function recordPlatformSupplierCost(store, context, payload = {}) {
  rejectSecrets(payload);
  const supplier = findSupplier(store, payload.supplierId);
  const amountCents = integer(payload.amountCents, 0, 1_000_000_000);
  const record = {
    id: `supplier_cost_${crypto.randomUUID()}`,
    periodMonth: month(payload.periodMonth),
    amountCents,
    currency: String(payload.currency || 'CNY').toUpperCase() === 'CNY' ? 'CNY' : 'CNY',
    source: required(payload.source, 'COST_SOURCE', 300),
    note: text(payload.note, 500),
    accountingConfirmed: false,
    disclaimer: '运营录入，非财务确认成本',
    recordedAt: now(),
    recordedBy: context.actorUserId
  };
  supplier.costs = Array.isArray(supplier.costs) ? supplier.costs : [];
  supplier.costs.unshift(record);
  supplier.updatedAt = record.recordedAt;
  supplier.updatedBy = context.actorUserId;
  audit(store, context, 'platform:supplier_cost:recorded', 'supplier_cost', record.id, {
    supplierId: supplier.id,
    periodMonth: record.periodMonth,
    amountCents: record.amountCents,
    accountingConfirmed: false
  });
  return { ok: true, supplier, record };
}

export function listPlatformAnnouncements(store, context) {
  audit(store, context, 'platform:announcements:list', 'platform_announcement', null);
  const announcements = [...governance(store).announcements]
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  return { ok: true, announcements, total: announcements.length };
}

export function savePlatformAnnouncementDraft(store, context, payload = {}) {
  const records = governance(store).announcements;
  const current = payload.announcementId
    ? records.find((item) => item.id === String(payload.announcementId))
    : null;
  if (payload.announcementId && !current) throw coded('ANNOUNCEMENT_NOT_FOUND');
  if (current && !['draft', 'withdrawn'].includes(current.status)) {
    throw coded('ANNOUNCEMENT_NOT_EDITABLE');
  }
  const audience = validateAudience(store, payload, current);
  const timestamp = now();
  const announcement = {
    id: current?.id || `announcement_${crypto.randomUUID()}`,
    title: required(payload.title ?? current?.title, 'ANNOUNCEMENT_TITLE', 160),
    content: required(payload.content ?? current?.content, 'ANNOUNCEMENT_CONTENT', 5000),
    category: oneOf(payload.category ?? current?.category ?? 'service', ['service', 'maintenance', 'version'], 'ANNOUNCEMENT_CATEGORY_NOT_ALLOWED'),
    ...audience,
    status: 'draft',
    version: Number(current?.version || 0) + 1,
    createdAt: current?.createdAt || timestamp,
    createdBy: current?.createdBy || context.actorUserId,
    updatedAt: timestamp,
    updatedBy: context.actorUserId
  };
  if (current) Object.assign(current, announcement);
  else records.unshift(announcement);
  audit(store, context, current ? 'platform:announcement:draft_updated' : 'platform:announcement:draft_created', 'platform_announcement', announcement.id, {
    version: announcement.version,
    audienceType: announcement.audienceType,
    organizationCount: announcement.organizationIds.length
  });
  return { ok: true, announcement };
}

export function submitPlatformAnnouncement(store, context, payload = {}) {
  const announcement = findAnnouncement(store, payload.announcementId);
  assertVersion(announcement, payload.version, 'ANNOUNCEMENT_VERSION_CONFLICT');
  if (announcement.status !== 'draft') throw coded('ANNOUNCEMENT_SUBMIT_NOT_ALLOWED');
  announcement.status = 'pending_review';
  announcement.version += 1;
  announcement.submittedAt = now();
  announcement.submittedBy = context.actorUserId;
  announcement.updatedAt = announcement.submittedAt;
  audit(store, context, 'platform:announcement:submitted', 'platform_announcement', announcement.id, {
    version: announcement.version
  });
  return { ok: true, announcement };
}

export function publishPlatformAnnouncement(store, context, payload = {}) {
  const announcement = findAnnouncement(store, payload.announcementId);
  assertVersion(announcement, payload.version, 'ANNOUNCEMENT_VERSION_CONFLICT');
  if (announcement.status !== 'pending_review') throw coded('ANNOUNCEMENT_PUBLISH_NOT_ALLOWED');
  if (announcement.createdBy === context.actorUserId || announcement.submittedBy === context.actorUserId) {
    throw coded('ANNOUNCEMENT_SELF_PUBLISH_FORBIDDEN');
  }
  announcement.status = 'published';
  announcement.version += 1;
  announcement.publishedAt = now();
  announcement.publishedBy = context.actorUserId;
  announcement.updatedAt = announcement.publishedAt;
  audit(store, context, 'platform:announcement:published', 'platform_announcement', announcement.id, {
    version: announcement.version,
    audienceType: announcement.audienceType,
    organizationCount: announcement.organizationIds.length
  });
  return { ok: true, announcement };
}

export function withdrawPlatformAnnouncement(store, context, payload = {}) {
  const announcement = findAnnouncement(store, payload.announcementId);
  assertVersion(announcement, payload.version, 'ANNOUNCEMENT_VERSION_CONFLICT');
  if (!['pending_review', 'published'].includes(announcement.status)) {
    throw coded('ANNOUNCEMENT_WITHDRAW_NOT_ALLOWED');
  }
  announcement.status = 'withdrawn';
  announcement.version += 1;
  announcement.withdrawnAt = now();
  announcement.withdrawnBy = context.actorUserId;
  announcement.withdrawReason = required(payload.reason, 'WITHDRAW_REASON', 300);
  announcement.updatedAt = announcement.withdrawnAt;
  audit(store, context, 'platform:announcement:withdrawn', 'platform_announcement', announcement.id, {
    version: announcement.version
  });
  return { ok: true, announcement };
}

export function listPlatformRollouts(store, context) {
  audit(store, context, 'platform:rollouts:list', 'platform_rollout', null);
  const rollouts = [...governance(store).rollouts]
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  return { ok: true, rollouts, total: rollouts.length, features: PLATFORM_ROLLOUT_FEATURES };
}

export function savePlatformRolloutDraft(store, context, payload = {}) {
  const records = governance(store).rollouts;
  const current = payload.rolloutId
    ? records.find((item) => item.id === String(payload.rolloutId))
    : null;
  if (payload.rolloutId && !current) throw coded('ROLLOUT_NOT_FOUND');
  if (current && !['draft', 'rolled_back'].includes(current.status)) throw coded('ROLLOUT_NOT_EDITABLE');
  const featureKey = String(payload.featureKey ?? current?.featureKey ?? '');
  const feature = PLATFORM_ROLLOUT_FEATURES.find((item) => item.key === featureKey);
  if (!feature) throw coded('ROLLOUT_FEATURE_NOT_ALLOWED');
  const audience = validateAudience(store, payload, current, 'ROLLOUT');
  const timestamp = now();
  const rollout = {
    id: current?.id || `rollout_${crypto.randomUUID()}`,
    featureKey,
    featureName: feature.name,
    featureDescription: feature.description,
    taskStateV2CapabilityId: feature.taskStateV2CapabilityId || null,
    name: required(payload.name ?? current?.name, 'ROLLOUT_NAME', 160),
    reason: required(payload.reason ?? current?.reason, 'ROLLOUT_REASON', 500),
    ...audience,
    status: 'draft',
    version: Number(current?.version || 0) + 1,
    enablesExternalCapability: false,
    changesAccountingFacts: false,
    humanReviewRequired: true,
    createdAt: current?.createdAt || timestamp,
    createdBy: current?.createdBy || context.actorUserId,
    updatedAt: timestamp,
    updatedBy: context.actorUserId
  };
  if (current) Object.assign(current, rollout);
  else records.unshift(rollout);
  audit(store, context, current ? 'platform:rollout:draft_updated' : 'platform:rollout:draft_created', 'platform_rollout', rollout.id, {
    featureKey,
    version: rollout.version,
    organizationCount: rollout.organizationIds.length
  });
  return { ok: true, rollout };
}

export function validatePlatformRollout(store, context, payload = {}) {
  const rollout = findRollout(store, payload.rolloutId);
  const issues = [];
  if (!PLATFORM_ROLLOUT_FEATURES.some((item) => item.key === rollout.featureKey)) {
    issues.push('功能不在平台允许范围内');
  }
  if (rollout.audienceType === 'whitelist' && !rollout.organizationIds.length) {
    issues.push('机构白名单不能为空');
  }
  for (const organizationId of rollout.organizationIds) {
    if (!tenantExists(store, organizationId)) issues.push('机构白名单包含无效机构');
  }
  if (!rollout.humanReviewRequired) issues.push('人工审核不可关闭');
  if (rollout.enablesExternalCapability) issues.push('灰度计划不能启用外部服务');
  if (rollout.changesAccountingFacts) issues.push('灰度计划不能修改正式账务');
  if (rollout.taskStateV2CapabilityId) {
    const globalWhitelist = store.settings?.taskStateV2CapabilityWhitelist
      ?? process.env.TASK_STATE_V2_CAPABILITY_WHITELIST
      ?? [];
    const globalCapabilities = Array.isArray(globalWhitelist)
      ? globalWhitelist
      : String(globalWhitelist).split(',');
    if (globalCapabilities.some((item) => String(item || '').trim())) {
      issues.push('V2 全局白名单必须保持为空');
    }
    if (rollout.audienceType !== 'whitelist') {
      issues.push('V2 内部试点不能发布到全部机构');
    }
    if (rollout.organizationIds.length !== 1) {
      issues.push('V2 内部试点必须且只能选择一个机构');
    }
    if (rollout.organizationIds.includes(context.organizationId)) {
      issues.push('平台机构不能成为 V2 内部试点机构');
    }
    const targetOrganizationId = rollout.organizationIds[0];
    const targetOrganization = (store.organizations || []).find((item) => item.id === targetOrganizationId);
    if (targetOrganization && targetOrganization.status !== 'active') {
      issues.push('V2 内部试点机构必须处于启用状态');
    }
    const conflicting = governance(store).rollouts.find((item) => (
      item.id !== rollout.id
      && item.status === 'published'
      && item.taskStateV2CapabilityId
      && item.organizationIds.includes(targetOrganizationId)
    ));
    if (conflicting) issues.push('同一机构同时只能开放一个 V2 内部试点能力');
  }
  audit(store, context, 'platform:rollout:validated', 'platform_rollout', rollout.id, {
    ok: issues.length === 0,
    issueCount: issues.length
  }, issues.length ? 'denied' : 'success');
  return { ok: issues.length === 0, rollout, issues };
}

export function submitPlatformRollout(store, context, payload = {}) {
  const rollout = findRollout(store, payload.rolloutId);
  assertVersion(rollout, payload.version, 'ROLLOUT_VERSION_CONFLICT');
  if (rollout.status !== 'draft') throw coded('ROLLOUT_SUBMIT_NOT_ALLOWED');
  const checked = validatePlatformRollout(store, context, payload);
  if (!checked.ok) return checked;
  rollout.status = 'pending_review';
  rollout.version += 1;
  rollout.submittedAt = now();
  rollout.submittedBy = context.actorUserId;
  rollout.updatedAt = rollout.submittedAt;
  audit(store, context, 'platform:rollout:submitted', 'platform_rollout', rollout.id, {
    version: rollout.version
  });
  return { ok: true, rollout };
}

export function publishPlatformRollout(store, context, payload = {}) {
  const rollout = findRollout(store, payload.rolloutId);
  assertVersion(rollout, payload.version, 'ROLLOUT_VERSION_CONFLICT');
  if (rollout.status !== 'pending_review') throw coded('ROLLOUT_PUBLISH_NOT_ALLOWED');
  if (rollout.createdBy === context.actorUserId || rollout.submittedBy === context.actorUserId) {
    audit(store, context, 'platform:rollout:self_publish_denied', 'platform_rollout', rollout.id, {
      featureKey: rollout.featureKey,
      taskStateV2CapabilityId: rollout.taskStateV2CapabilityId || null
    }, 'denied');
    throw coded('ROLLOUT_SELF_PUBLISH_FORBIDDEN');
  }
  const checked = validatePlatformRollout(store, context, payload);
  if (!checked.ok) return checked;
  rollout.status = 'published';
  rollout.version += 1;
  rollout.publishedAt = now();
  rollout.publishedBy = context.actorUserId;
  rollout.updatedAt = rollout.publishedAt;
  if (rollout.taskStateV2CapabilityId) {
    applyTaskStateV2PilotEnrollment(store, rollout, true);
  }
  audit(store, context, 'platform:rollout:published', 'platform_rollout', rollout.id, {
    version: rollout.version,
    featureKey: rollout.featureKey,
    organizationCount: rollout.organizationIds.length,
    enablesExternalCapability: false,
    taskStateV2CapabilityId: rollout.taskStateV2CapabilityId || null
  });
  return { ok: true, rollout };
}

export function rollbackPlatformRollout(store, context, payload = {}) {
  const rollout = findRollout(store, payload.rolloutId);
  assertVersion(rollout, payload.version, 'ROLLOUT_VERSION_CONFLICT');
  if (rollout.status !== 'published') throw coded('ROLLOUT_ROLLBACK_NOT_ALLOWED');
  rollout.status = 'rolled_back';
  rollout.version += 1;
  rollout.rolledBackAt = now();
  rollout.rolledBackBy = context.actorUserId;
  rollout.rollbackReason = required(payload.reason, 'ROLLBACK_REASON', 300);
  rollout.updatedAt = rollout.rolledBackAt;
  if (rollout.taskStateV2CapabilityId) {
    applyTaskStateV2PilotEnrollment(store, rollout, false);
  }
  audit(store, context, 'platform:rollout:rolled_back', 'platform_rollout', rollout.id, {
    version: rollout.version,
    featureKey: rollout.featureKey,
    taskStateV2CapabilityId: rollout.taskStateV2CapabilityId || null
  });
  return { ok: true, rollout };
}

export function listPlatformOperationsPending(store, context) {
  const values = governance(store);
  const announcementsPendingReview = values.announcements.filter((item) => item.status === 'pending_review').length;
  const rolloutsPendingReview = values.rollouts.filter((item) => item.status === 'pending_review').length;
  const suppliersNeedFollowUp = values.suppliers.filter((item) => !['active', 'terminated'].includes(item.stage)).length;
  const externalAdmissionsPendingReview = (values.admissions || []).filter((item) => item.status === 'pending_review').length;
  const externalPilotsPendingReview = (values.pilots || []).filter((item) => item.status === 'pending_review').length;
  const policyPackagesPendingReview = (values.policyPackages || []).filter((item) => item.status === 'pending_review').length;
  const policyDistributionsNeedFollowUp = (values.distributions || []).filter((item) => ['partial_failure', 'failed'].includes(item.status)).length;
  const summary = {
    announcementsPendingReview,
    rolloutsPendingReview,
    suppliersNeedFollowUp,
    externalAdmissionsPendingReview,
    externalPilotsPendingReview,
    policyPackagesPendingReview,
    policyDistributionsNeedFollowUp,
    total: announcementsPendingReview + rolloutsPendingReview + suppliersNeedFollowUp
      + externalAdmissionsPendingReview + externalPilotsPendingReview
      + policyPackagesPendingReview + policyDistributionsNeedFollowUp
  };
  audit(store, context, 'platform:operations_pending:list', 'platform_operations', null, summary);
  return { ok: true, summary };
}

function governance(store) {
  store.settings = store.settings && typeof store.settings === 'object' ? store.settings : {};
  store.settings.platformOps = store.settings.platformOps && typeof store.settings.platformOps === 'object'
    ? store.settings.platformOps
    : {};
  const target = store.settings.platformOps;
  target.suppliers = Array.isArray(target.suppliers) ? target.suppliers : [];
  target.announcements = Array.isArray(target.announcements) ? target.announcements : [];
  target.rollouts = Array.isArray(target.rollouts) ? target.rollouts : [];
  target.admissions = Array.isArray(target.admissions) ? target.admissions : [];
  target.pilots = Array.isArray(target.pilots) ? target.pilots : [];
  target.policyPackages = Array.isArray(target.policyPackages) ? target.policyPackages : [];
  target.distributions = Array.isArray(target.distributions) ? target.distributions : [];
  return target;
}

function applyTaskStateV2PilotEnrollment(store, rollout, enabled) {
  const organizationId = rollout.organizationIds[0];
  const capabilityId = rollout.taskStateV2CapabilityId;
  store.settings.taskStateV2OrganizationCapabilityWhitelist = (
    store.settings.taskStateV2OrganizationCapabilityWhitelist
    && typeof store.settings.taskStateV2OrganizationCapabilityWhitelist === 'object'
  ) ? store.settings.taskStateV2OrganizationCapabilityWhitelist : {};
  const mapping = store.settings.taskStateV2OrganizationCapabilityWhitelist;
  if (enabled) mapping[organizationId] = [capabilityId];
  else if ((mapping[organizationId] || []).includes(capabilityId)) delete mapping[organizationId];
  store.taskStateV2PilotSettingsMutations = Array.isArray(store.taskStateV2PilotSettingsMutations)
    ? store.taskStateV2PilotSettingsMutations
    : [];
  store.taskStateV2PilotSettingsMutations.push({
    organizationId,
    capabilityId,
    enabled
  });
}

function findSupplier(store, id) {
  const supplier = governance(store).suppliers.find((item) => item.id === String(id || ''));
  if (!supplier) throw coded('SUPPLIER_NOT_FOUND');
  return supplier;
}

function findAnnouncement(store, id) {
  const announcement = governance(store).announcements.find((item) => item.id === String(id || ''));
  if (!announcement) throw coded('ANNOUNCEMENT_NOT_FOUND');
  return announcement;
}

function findRollout(store, id) {
  const rollout = governance(store).rollouts.find((item) => item.id === String(id || ''));
  if (!rollout) throw coded('ROLLOUT_NOT_FOUND');
  return rollout;
}

function validateAudience(store, payload, current = {}, prefix = 'ANNOUNCEMENT') {
  const audienceType = oneOf(payload.audienceType ?? current.audienceType ?? 'all', ['all', 'whitelist'], `${prefix}_AUDIENCE_NOT_ALLOWED`);
  const organizationIds = audienceType === 'all'
    ? []
    : [...new Set((payload.organizationIds ?? current.organizationIds ?? []).map((item) => String(item).trim()).filter(Boolean))];
  if (audienceType === 'whitelist' && !organizationIds.length) throw coded(`${prefix}_AUDIENCE_REQUIRED`);
  for (const organizationId of organizationIds) {
    if (!tenantExists(store, organizationId)) throw coded(`${prefix}_ORGANIZATION_NOT_FOUND`);
  }
  return { audienceType, organizationIds };
}

function tenantExists(store, organizationId) {
  return (store.organizations || []).some((item) => item.id === organizationId && item.id !== 'platform_org');
}

function rejectSecrets(payload) {
  if (containsSecretField(payload)) throw coded('SUPPLIER_SECRET_FIELD_FORBIDDEN');
}

function containsSecretField(value) {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => secretFieldPattern.test(key) || containsSecretField(child));
}

function assertVersion(record, version, code) {
  if (Number(version) !== Number(record.version)) throw coded(code);
}

function oneOf(value, allowed, code) {
  const result = String(value || '');
  if (!allowed.includes(result)) throw coded(code);
  return result;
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

function month(value) {
  const result = String(value || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(result)) throw coded('INVALID_PERIOD_MONTH');
  return result;
}

function integer(value, min, max) {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max) throw coded('INVALID_AMOUNT');
  return result;
}

function audit(store, context, action, resourceType, resourceId, details = {}, result = 'success') {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.auditLogs.unshift({
    id: `audit_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    actorUserId: context.actorUserId,
    sessionId: context.sessionId || null,
    action,
    resourceType,
    resourceId,
    result,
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
