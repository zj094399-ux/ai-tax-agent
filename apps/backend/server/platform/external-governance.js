import crypto from 'node:crypto';

const CAPABILITIES = new Set(['model', 'ocr', 'object_storage', 'enterprise_messaging', 'payment', 'tax_interface']);
const REQUIRED_EVIDENCE = Object.freeze(['security', 'privacy', 'cost', 'capacity', 'healthCheck', 'degradation', 'rollback', 'manualHandoff']);
const secretFieldPattern = /(api.?key|secret|token|credential|password|private.?key|access.?key)/i;
const ADMISSION_STATUSES = Object.freeze(['draft', 'pending_review', 'active', 'paused', 'terminated']);
const POLICY_STATUSES = Object.freeze(['draft', 'pending_review', 'published', 'deprecated']);

export function listExternalGovernance(store, context) {
  const state = governance(store);
  audit(store, context, 'platform:external_governance:list', 'external_governance', null, {
    admissionCount: state.admissions.length,
    pilotCount: state.pilots.length,
    policyCount: state.policyPackages.length,
    distributionCount: state.distributions.length
  });
  return {
    ok: true,
    admissions: sorted(state.admissions).map((item) => withCapabilityState(item, context)),
    pilots: sorted(state.pilots),
    policyPackages: sorted(state.policyPackages),
    distributions: sorted(state.distributions),
    admissionStatuses: ADMISSION_STATUSES,
    policyStatuses: POLICY_STATUSES,
    safety: {
      credentialsStored: false,
      externalCallsExecuted: false,
      accountingFactsAccessible: false,
      institutionSopOverwriteAllowed: false
    }
  };
}

export function saveExternalAdmissionDraft(store, context, input = {}) {
  rejectSecrets(input);
  const state = governance(store);
  const current = optional(state.admissions, input.admissionId, 'EXTERNAL_ADMISSION_NOT_FOUND');
  editable(current, ['draft', 'paused']);
  const capabilityId = enumValue(input.capabilityId ?? current?.capabilityId, [...CAPABILITIES], 'EXTERNAL_CAPABILITY_NOT_ALLOWED');
  const supplier = supplierOf(store, input.supplierId ?? current?.supplierId);
  if (supplier.capabilityId !== capabilityId) throw coded('EXTERNAL_SUPPLIER_CAPABILITY_MISMATCH');
  const timestamp = now();
  const admission = {
    id: current?.id || id('external_admission'),
    supplierId: supplier.id,
    supplierName: supplier.name,
    capabilityId,
    owner: required(input.owner ?? current?.owner, 'EXTERNAL_OWNER', 100),
    reviewer: required(input.reviewer ?? current?.reviewer, 'EXTERNAL_REVIEWER', 100),
    evidence: evidence(input.evidence ?? current?.evidence),
    realProviderVerified: input.realProviderVerified === true,
    organizationIds: organizationIds(store, input.organizationIds ?? current?.organizationIds),
    expiresAt: futureDate(input.expiresAt ?? current?.expiresAt, 'EXTERNAL_EXPIRES_AT'),
    stopConditions: list(input.stopConditions ?? current?.stopConditions, 20, 200),
    manualHandoff: required(input.manualHandoff ?? current?.manualHandoff, 'EXTERNAL_MANUAL_HANDOFF', 500),
    status: 'draft',
    version: Number(current?.version || 0) + 1,
    createdBy: current?.createdBy || context.actorUserId,
    createdAt: current?.createdAt || timestamp,
    updatedBy: context.actorUserId,
    updatedAt: timestamp,
    credentialsStored: false,
    externalCallsExecuted: false,
    accountingWriteAllowed: false
  };
  replace(state.admissions, current, admission);
  audit(store, context, current ? 'platform:external_admission:draft_updated' : 'platform:external_admission:draft_created', 'external_admission', admission.id, {
    capabilityId, version: admission.version, organizationCount: admission.organizationIds.length
  });
  return { ok: true, admission: withCapabilityState(admission, context) };
}

export function validateExternalAdmission(store, context, input = {}) {
  const admission = find(governance(store).admissions, input.admissionId, 'EXTERNAL_ADMISSION_NOT_FOUND');
  const issues = admissionIssues(store, context, admission);
  audit(store, context, 'platform:external_admission:validated', 'external_admission', admission.id, {
    ok: issues.length === 0, issueCount: issues.length
  }, issues.length ? 'denied' : 'success');
  return { ok: issues.length === 0, admission: withCapabilityState(admission, context), issues };
}

export function submitExternalAdmission(store, context, input = {}) {
  const admission = find(governance(store).admissions, input.admissionId, 'EXTERNAL_ADMISSION_NOT_FOUND');
  version(admission, input.version, 'EXTERNAL_ADMISSION_VERSION_CONFLICT');
  if (admission.status !== 'draft') throw coded('EXTERNAL_ADMISSION_SUBMIT_NOT_ALLOWED');
  const checked = validateExternalAdmission(store, context, input);
  if (!checked.ok) return checked;
  admission.status = 'pending_review';
  admission.version += 1;
  admission.submittedBy = context.actorUserId;
  admission.submittedAt = now();
  admission.updatedAt = admission.submittedAt;
  audit(store, context, 'platform:external_admission:submitted', 'external_admission', admission.id, { version: admission.version });
  return { ok: true, admission: withCapabilityState(admission, context) };
}

export function publishExternalAdmission(store, context, input = {}) {
  const admission = find(governance(store).admissions, input.admissionId, 'EXTERNAL_ADMISSION_NOT_FOUND');
  version(admission, input.version, 'EXTERNAL_ADMISSION_VERSION_CONFLICT');
  if (admission.status !== 'pending_review') throw coded('EXTERNAL_ADMISSION_PUBLISH_NOT_ALLOWED');
  if (admission.createdBy === context.actorUserId || admission.submittedBy === context.actorUserId) {
    throw coded('EXTERNAL_ADMISSION_SELF_APPROVAL_FORBIDDEN');
  }
  const issues = admissionIssues(store, context, admission);
  if (issues.length) return { ok: false, admission: withCapabilityState(admission, context), issues };
  admission.status = 'active';
  admission.version += 1;
  admission.approvedBy = context.actorUserId;
  admission.approvedAt = now();
  admission.updatedAt = admission.approvedAt;
  const supplier = supplierOf(store, admission.supplierId);
  supplier.stage = 'active';
  supplier.updatedAt = admission.updatedAt;
  audit(store, context, 'platform:external_admission:activated', 'external_admission', admission.id, {
    version: admission.version, capabilityId: admission.capabilityId, organizationCount: admission.organizationIds.length
  });
  return { ok: true, admission: withCapabilityState(admission, context) };
}

export function transitionExternalAdmission(store, context, input = {}) {
  const admission = find(governance(store).admissions, input.admissionId, 'EXTERNAL_ADMISSION_NOT_FOUND');
  version(admission, input.version, 'EXTERNAL_ADMISSION_VERSION_CONFLICT');
  const nextStatus = enumValue(input.status, ['paused', 'terminated'], 'EXTERNAL_ADMISSION_TRANSITION_NOT_ALLOWED');
  if (admission.status !== 'active' && !(admission.status === 'paused' && nextStatus === 'terminated')) {
    throw coded('EXTERNAL_ADMISSION_TRANSITION_NOT_ALLOWED');
  }
  admission.status = nextStatus;
  admission.version += 1;
  admission.transitionReason = required(input.reason, 'EXTERNAL_TRANSITION_REASON', 500);
  admission.updatedAt = now();
  admission.updatedBy = context.actorUserId;
  const supplier = supplierOf(store, admission.supplierId);
  supplier.stage = nextStatus;
  supplier.updatedAt = admission.updatedAt;
  audit(store, context, `platform:external_admission:${nextStatus}`, 'external_admission', admission.id, {
    version: admission.version, reason: admission.transitionReason
  });
  return { ok: true, admission: withCapabilityState(admission, context) };
}

export function saveExternalPilotDraft(store, context, input = {}) {
  rejectSecrets(input);
  const state = governance(store);
  const current = optional(state.pilots, input.pilotId, 'EXTERNAL_PILOT_NOT_FOUND');
  editable(current, ['draft', 'rolled_back']);
  const admission = find(state.admissions, input.admissionId ?? current?.admissionId, 'EXTERNAL_ADMISSION_NOT_FOUND');
  if (admission.status !== 'active') throw coded('EXTERNAL_ADMISSION_NOT_ACTIVE');
  const ids = organizationIds(store, input.organizationIds ?? current?.organizationIds);
  const admissionScope = new Set(admission.organizationIds);
  if (ids.some((organizationId) => !admissionScope.has(organizationId))) throw coded('EXTERNAL_PILOT_OUTSIDE_ADMISSION_SCOPE');
  const timestamp = now();
  const pilot = {
    id: current?.id || id('external_pilot'),
    admissionId: admission.id,
    capabilityId: admission.capabilityId,
    name: required(input.name ?? current?.name, 'EXTERNAL_PILOT_NAME', 160),
    organizationIds: ids,
    owner: required(input.owner ?? current?.owner, 'EXTERNAL_OWNER', 100),
    reviewer: required(input.reviewer ?? current?.reviewer, 'EXTERNAL_REVIEWER', 100),
    expiresAt: futureDate(input.expiresAt ?? current?.expiresAt, 'EXTERNAL_PILOT_EXPIRES_AT'),
    stopConditions: list(input.stopConditions ?? current?.stopConditions, 20, 200),
    manualHandoff: required(input.manualHandoff ?? current?.manualHandoff, 'EXTERNAL_MANUAL_HANDOFF', 500),
    rollbackPlan: required(input.rollbackPlan ?? current?.rollbackPlan, 'EXTERNAL_ROLLBACK_PLAN', 500),
    status: 'draft',
    version: Number(current?.version || 0) + 1,
    createdBy: current?.createdBy || context.actorUserId,
    createdAt: current?.createdAt || timestamp,
    updatedBy: context.actorUserId,
    updatedAt: timestamp,
    changesAccountingFacts: false
  };
  replace(state.pilots, current, pilot);
  audit(store, context, current ? 'platform:external_pilot:draft_updated' : 'platform:external_pilot:draft_created', 'external_pilot', pilot.id, {
    version: pilot.version, organizationCount: pilot.organizationIds.length
  });
  return { ok: true, pilot };
}

export function submitExternalPilot(store, context, input = {}) {
  const pilot = find(governance(store).pilots, input.pilotId, 'EXTERNAL_PILOT_NOT_FOUND');
  version(pilot, input.version, 'EXTERNAL_PILOT_VERSION_CONFLICT');
  if (pilot.status !== 'draft') throw coded('EXTERNAL_PILOT_SUBMIT_NOT_ALLOWED');
  const issues = pilotIssues(store, pilot);
  if (issues.length) return { ok: false, pilot, issues };
  pilot.status = 'pending_review';
  pilot.version += 1;
  pilot.submittedBy = context.actorUserId;
  pilot.submittedAt = now();
  pilot.updatedAt = pilot.submittedAt;
  audit(store, context, 'platform:external_pilot:submitted', 'external_pilot', pilot.id, { version: pilot.version });
  return { ok: true, pilot };
}

export function publishExternalPilot(store, context, input = {}) {
  const pilot = find(governance(store).pilots, input.pilotId, 'EXTERNAL_PILOT_NOT_FOUND');
  version(pilot, input.version, 'EXTERNAL_PILOT_VERSION_CONFLICT');
  if (pilot.status !== 'pending_review') throw coded('EXTERNAL_PILOT_PUBLISH_NOT_ALLOWED');
  if (pilot.createdBy === context.actorUserId || pilot.submittedBy === context.actorUserId) throw coded('EXTERNAL_PILOT_SELF_APPROVAL_FORBIDDEN');
  const issues = pilotIssues(store, pilot);
  if (issues.length) return { ok: false, pilot, issues };
  pilot.status = 'published';
  pilot.version += 1;
  pilot.publishedBy = context.actorUserId;
  pilot.publishedAt = now();
  pilot.updatedAt = pilot.publishedAt;
  audit(store, context, 'platform:external_pilot:published', 'external_pilot', pilot.id, {
    version: pilot.version, organizationCount: pilot.organizationIds.length
  });
  return { ok: true, pilot };
}

export function rollbackExternalPilot(store, context, input = {}) {
  const pilot = find(governance(store).pilots, input.pilotId, 'EXTERNAL_PILOT_NOT_FOUND');
  version(pilot, input.version, 'EXTERNAL_PILOT_VERSION_CONFLICT');
  if (pilot.status !== 'published') throw coded('EXTERNAL_PILOT_ROLLBACK_NOT_ALLOWED');
  pilot.status = 'rolled_back';
  pilot.version += 1;
  pilot.rollbackReason = required(input.reason, 'EXTERNAL_ROLLBACK_REASON', 500);
  pilot.rolledBackBy = context.actorUserId;
  pilot.rolledBackAt = now();
  pilot.updatedAt = pilot.rolledBackAt;
  audit(store, context, 'platform:external_pilot:rolled_back', 'external_pilot', pilot.id, { version: pilot.version });
  return { ok: true, pilot };
}

export function savePolicyPackageDraft(store, context, input = {}) {
  rejectSecrets(input);
  const state = governance(store);
  const current = optional(state.policyPackages, input.policyId, 'POLICY_PACKAGE_NOT_FOUND');
  editable(current, ['draft', 'deprecated']);
  const timestamp = now();
  const policy = {
    id: current?.id || id('policy_package'),
    name: required(input.name ?? current?.name, 'POLICY_PACKAGE_NAME', 160),
    source: required(input.source ?? current?.source, 'POLICY_PACKAGE_SOURCE', 500),
    region: required(input.region ?? current?.region, 'POLICY_PACKAGE_REGION', 100),
    taxTypes: list(input.taxTypes ?? current?.taxTypes, 20, 80),
    industries: list(input.industries ?? current?.industries, 20, 100),
    effectiveFrom: date(input.effectiveFrom ?? current?.effectiveFrom, 'POLICY_PACKAGE_EFFECTIVE_FROM'),
    expiresAt: date(input.expiresAt ?? current?.expiresAt, 'POLICY_PACKAGE_EXPIRES_AT'),
    versionLabel: required(input.versionLabel ?? current?.versionLabel, 'POLICY_PACKAGE_VERSION_LABEL', 80),
    impactAnalysis: required(input.impactAnalysis ?? current?.impactAnalysis, 'POLICY_PACKAGE_IMPACT', 1200),
    eligibleOrganizationIds: organizationIds(store, input.eligibleOrganizationIds ?? current?.eligibleOrganizationIds),
    contentSummary: required(input.contentSummary ?? current?.contentSummary, 'POLICY_PACKAGE_SUMMARY', 2000),
    status: 'draft',
    version: Number(current?.version || 0) + 1,
    createdBy: current?.createdBy || context.actorUserId,
    createdAt: current?.createdAt || timestamp,
    updatedBy: context.actorUserId,
    updatedAt: timestamp,
    customerAccountingIncluded: false,
    institutionSopOverwriteAllowed: false
  };
  if (policy.expiresAt <= policy.effectiveFrom) throw coded('POLICY_PACKAGE_DATE_RANGE_INVALID');
  replace(state.policyPackages, current, policy);
  audit(store, context, current ? 'platform:policy_package:draft_updated' : 'platform:policy_package:draft_created', 'policy_package', policy.id, {
    version: policy.version, organizationCount: policy.eligibleOrganizationIds.length
  });
  return { ok: true, policy };
}

export function submitPolicyPackage(store, context, input = {}) {
  const policy = find(governance(store).policyPackages, input.policyId, 'POLICY_PACKAGE_NOT_FOUND');
  version(policy, input.version, 'POLICY_PACKAGE_VERSION_CONFLICT');
  if (policy.status !== 'draft') throw coded('POLICY_PACKAGE_SUBMIT_NOT_ALLOWED');
  policy.status = 'pending_review';
  policy.version += 1;
  policy.submittedBy = context.actorUserId;
  policy.submittedAt = now();
  policy.updatedAt = policy.submittedAt;
  audit(store, context, 'platform:policy_package:submitted', 'policy_package', policy.id, { version: policy.version });
  return { ok: true, policy };
}

export function publishPolicyPackage(store, context, input = {}) {
  const policy = find(governance(store).policyPackages, input.policyId, 'POLICY_PACKAGE_NOT_FOUND');
  version(policy, input.version, 'POLICY_PACKAGE_VERSION_CONFLICT');
  if (policy.status !== 'pending_review') throw coded('POLICY_PACKAGE_PUBLISH_NOT_ALLOWED');
  if (policy.createdBy === context.actorUserId || policy.submittedBy === context.actorUserId) throw coded('POLICY_PACKAGE_SELF_APPROVAL_FORBIDDEN');
  policy.status = 'published';
  policy.version += 1;
  policy.publishedBy = context.actorUserId;
  policy.publishedAt = now();
  policy.updatedAt = policy.publishedAt;
  audit(store, context, 'platform:policy_package:published', 'policy_package', policy.id, { version: policy.version });
  return { ok: true, policy };
}

export function distributePolicyPackage(store, context, input = {}) {
  const state = governance(store);
  const key = required(input.idempotencyKey, 'POLICY_DISTRIBUTION_IDEMPOTENCY_KEY', 160);
  const existing = state.distributions.find((item) => item.idempotencyKey === key);
  if (existing) return { ok: true, distribution: existing, idempotentReplay: true };
  const policy = find(state.policyPackages, input.policyId, 'POLICY_PACKAGE_NOT_FOUND');
  if (policy.status !== 'published') throw coded('POLICY_PACKAGE_NOT_PUBLISHED');
  const timestamp = Date.now();
  if (new Date(policy.effectiveFrom).getTime() > timestamp || new Date(policy.expiresAt).getTime() <= timestamp) throw coded('POLICY_PACKAGE_NOT_EFFECTIVE');
  const targetIds = organizationIds(store, input.organizationIds);
  const eligible = new Set(policy.eligibleOrganizationIds);
  if (targetIds.some((organizationId) => !eligible.has(organizationId))) throw coded('POLICY_DISTRIBUTION_OUTSIDE_SCOPE');
  const batchSize = integer(input.batchSize ?? 50, 1, 100);
  const retryLimit = integer(input.retryLimit ?? 2, 0, 3);
  const results = targetIds.map((organizationId) => distributionResult(store, organizationId));
  const distribution = {
    id: id('policy_distribution'),
    idempotencyKey: key,
    policyId: policy.id,
    policyVersion: policy.version,
    organizationIds: targetIds,
    batchSize,
    retryLimit,
    attempt: 1,
    status: distributionStatus(results),
    results,
    createdBy: context.actorUserId,
    createdAt: now(),
    updatedAt: now(),
    externalCallsExecuted: false,
    institutionSopOverwriteAllowed: false
  };
  state.distributions.unshift(distribution);
  audit(store, context, 'platform:policy_package:distributed', 'policy_distribution', distribution.id, {
    status: distribution.status, successCount: results.filter((item) => item.status === 'applied').length,
    failureCount: results.filter((item) => item.status === 'failed').length
  });
  return { ok: true, distribution, idempotentReplay: false };
}

export function retryPolicyDistribution(store, context, input = {}) {
  const distribution = find(governance(store).distributions, input.distributionId, 'POLICY_DISTRIBUTION_NOT_FOUND');
  if (distribution.status !== 'partial_failure' && distribution.status !== 'failed') throw coded('POLICY_DISTRIBUTION_RETRY_NOT_ALLOWED');
  if (distribution.attempt > distribution.retryLimit) throw coded('POLICY_DISTRIBUTION_RETRY_LIMIT_REACHED');
  distribution.attempt += 1;
  distribution.results = distribution.results.map((item) => item.status === 'failed' ? distributionResult(store, item.organizationId) : item);
  distribution.status = distributionStatus(distribution.results);
  distribution.updatedAt = now();
  audit(store, context, 'platform:policy_distribution:retried', 'policy_distribution', distribution.id, {
    attempt: distribution.attempt, status: distribution.status
  });
  return { ok: true, distribution };
}

export function rollbackPolicyDistribution(store, context, input = {}) {
  const distribution = find(governance(store).distributions, input.distributionId, 'POLICY_DISTRIBUTION_NOT_FOUND');
  if (distribution.status === 'rolled_back') return { ok: true, distribution, idempotentReplay: true };
  distribution.rollbackReason = required(input.reason, 'POLICY_DISTRIBUTION_ROLLBACK_REASON', 500);
  distribution.results = distribution.results.map((item) => item.status === 'applied' ? { ...item, status: 'rolled_back', updatedAt: now() } : item);
  distribution.status = 'rolled_back';
  distribution.rolledBackBy = context.actorUserId;
  distribution.rolledBackAt = now();
  distribution.updatedAt = distribution.rolledBackAt;
  audit(store, context, 'platform:policy_distribution:rolled_back', 'policy_distribution', distribution.id, {
    reason: distribution.rollbackReason
  });
  return { ok: true, distribution, idempotentReplay: false };
}

function admissionIssues(store, context, admission) {
  const issues = [];
  if (context.capabilityStates?.[admission.capabilityId] !== 'available') issues.push('外部服务尚未完成真实可用性验证');
  if (!admission.realProviderVerified) issues.push('真实服务方验证未完成');
  for (const key of REQUIRED_EVIDENCE) if (admission.evidence[key]?.status !== 'verified' || !admission.evidence[key]?.reference) issues.push(`${key} 证据未完成`);
  if (!admission.organizationIds.length) issues.push('机构白名单不能为空');
  if (!admission.stopConditions.length) issues.push('停止条件不能为空');
  if (!admission.manualHandoff) issues.push('人工接管方式不能为空');
  if (new Date(admission.expiresAt).getTime() <= Date.now()) issues.push('准入有效期已过期');
  try { supplierOf(store, admission.supplierId); } catch { issues.push('供应商不存在'); }
  return issues;
}

function pilotIssues(store, pilot) {
  const issues = [];
  const admission = governance(store).admissions.find((item) => item.id === pilot.admissionId);
  if (!admission || admission.status !== 'active') issues.push('关联准入未正式启用');
  if (!pilot.organizationIds.length) issues.push('灰度白名单不能为空');
  if (!pilot.stopConditions.length) issues.push('停止条件不能为空');
  if (!pilot.manualHandoff) issues.push('人工接管方式不能为空');
  if (!pilot.rollbackPlan) issues.push('回滚方案不能为空');
  if (new Date(pilot.expiresAt).getTime() <= Date.now()) issues.push('灰度有效期已过期');
  return issues;
}

function governance(store) {
  store.settings = store.settings && typeof store.settings === 'object' ? store.settings : {};
  store.settings.platformOps = store.settings.platformOps && typeof store.settings.platformOps === 'object' ? store.settings.platformOps : {};
  const state = store.settings.platformOps;
  state.suppliers = Array.isArray(state.suppliers) ? state.suppliers : [];
  state.admissions = Array.isArray(state.admissions) ? state.admissions : [];
  state.pilots = Array.isArray(state.pilots) ? state.pilots : [];
  state.policyPackages = Array.isArray(state.policyPackages) ? state.policyPackages : [];
  state.distributions = Array.isArray(state.distributions) ? state.distributions : [];
  return state;
}

function evidence(value) {
  const result = {};
  for (const key of REQUIRED_EVIDENCE) {
    const item = value?.[key] || {};
    result[key] = {
      status: enumValue(item.status || 'missing', ['missing', 'reviewing', 'verified'], 'EXTERNAL_EVIDENCE_STATUS_NOT_ALLOWED'),
      reference: text(item.reference, 300),
      verifiedBy: text(item.verifiedBy, 100),
      verifiedAt: item.verifiedAt ? date(item.verifiedAt, 'EXTERNAL_EVIDENCE_DATE') : null
    };
  }
  return result;
}

function supplierOf(store, supplierId) {
  const supplier = governance(store).suppliers.find((item) => item.id === String(supplierId || ''));
  if (!supplier) throw coded('SUPPLIER_NOT_FOUND');
  return supplier;
}
function organizationIds(store, value) {
  const values = [...new Set((Array.isArray(value) ? value : []).map((item) => String(item).trim()).filter(Boolean))];
  if (!values.length) throw coded('EXTERNAL_ORGANIZATION_WHITELIST_REQUIRED');
  for (const organizationId of values) {
    if (!(store.organizations || []).some((item) => item.id === organizationId && item.id !== 'platform_org')) throw coded('EXTERNAL_ORGANIZATION_NOT_FOUND');
  }
  return values;
}
function distributionResult(store, organizationId) {
  const organization = (store.organizations || []).find((item) => item.id === organizationId);
  return organization?.status === 'active'
    ? { organizationId, status: 'applied', reason: '', updatedAt: now() }
    : { organizationId, status: 'failed', reason: '机构当前未启用', updatedAt: now() };
}
function distributionStatus(results) {
  const success = results.filter((item) => item.status === 'applied').length;
  if (success === results.length) return 'completed';
  if (success === 0) return 'failed';
  return 'partial_failure';
}
function rejectSecrets(value) { if (containsSecret(value)) throw coded('EXTERNAL_SECRET_FIELD_FORBIDDEN'); }
function containsSecret(value) { return Boolean(value && typeof value === 'object' && Object.entries(value).some(([key, child]) => secretFieldPattern.test(key) || containsSecret(child))); }
function withCapabilityState(item, context) { return { ...item, capabilityState: context.capabilityStates?.[item.capabilityId] || 'disabled' }; }
function sorted(items) { return [...items].sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt))); }
function replace(items, current, next) { if (current) Object.assign(current, next); else items.unshift(next); }
function editable(current, statuses) { if (current && !statuses.includes(current.status)) throw coded('EXTERNAL_RECORD_NOT_EDITABLE'); }
function optional(items, value, code) { if (!value) return null; return find(items, value, code); }
function find(items, value, code) { const item = items.find((entry) => entry.id === String(value || '')); if (!item) throw coded(code); return item; }
function version(item, expected, code) { if (Number(expected) !== Number(item.version)) throw coded(code); }
function enumValue(value, allowed, code) { const result = String(value || ''); if (!allowed.includes(result)) throw coded(code); return result; }
function required(value, code, max) { const result = text(value, max); if (!result) throw coded(`REQUIRED_${code}`); return result; }
function text(value, max) { const result = String(value || '').trim(); if (result.length > max) throw coded('FIELD_TOO_LONG'); return result; }
function list(value, maxItems, maxLength) { const result = [...new Set((Array.isArray(value) ? value : []).map((item) => text(item, maxLength)).filter(Boolean))]; if (result.length > maxItems) throw coded('TOO_MANY_ITEMS'); return result; }
function date(value, code) { const result = String(value || ''); if (!result || !Number.isFinite(new Date(result).getTime())) throw coded(code); return new Date(result).toISOString(); }
function futureDate(value, code) { const result = date(value, code); if (new Date(result).getTime() <= Date.now()) throw coded(code); return result; }
function integer(value, min, max) { const result = Number(value); if (!Number.isInteger(result) || result < min || result > max) throw coded('INVALID_INTEGER'); return result; }
function id(prefix) { return `${prefix}_${crypto.randomUUID()}`; }
function now() { return new Date().toISOString(); }
function coded(code) { const error = new Error(code); error.code = code; return error; }
function audit(store, context, action, resourceType, resourceId, details = {}, result = 'success') {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.auditLogs.unshift({ id: id('audit'), organizationId: context.organizationId, actorUserId: context.actorUserId, sessionId: context.sessionId || null, action, resourceType, resourceId, result, details, createdAt: now() });
}
