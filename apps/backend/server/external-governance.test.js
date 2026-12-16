import test from 'node:test';
import assert from 'node:assert/strict';
import {
  distributePolicyPackage,
  listExternalGovernance,
  publishExternalAdmission,
  publishExternalPilot,
  publishPolicyPackage,
  rollbackExternalPilot,
  rollbackPolicyDistribution,
  saveExternalAdmissionDraft,
  saveExternalPilotDraft,
  savePolicyPackageDraft,
  submitExternalAdmission,
  submitExternalPilot,
  submitPolicyPackage,
  transitionExternalAdmission,
  validateExternalAdmission
} from './platform/external-governance.js';

const creator = context('platform_creator');
const approver = context('platform_approver');

test('external admission rejects credential fields and disabled providers', () => {
  const store = fixture();
  assert.throws(() => saveExternalAdmissionDraft(store, creator, {
    supplierId: 'supplier_ocr', capabilityId: 'ocr', owner: '平台运营', reviewer: '安全负责人',
    organizationIds: ['tenant_a'], expiresAt: future(), stopConditions: ['识别失败率超阈值'], manualHandoff: '转人工录入',
    evidence: fullEvidence(), apiToken: 'must-never-be-stored'
  }), hasCode('EXTERNAL_SECRET_FIELD_FORBIDDEN'));

  const saved = saveExternalAdmissionDraft(store, { ...creator, capabilityStates: { ocr: 'disabled' } }, admissionInput()).admission;
  const checked = validateExternalAdmission(store, { ...creator, capabilityStates: { ocr: 'disabled' } }, { admissionId: saved.id });
  assert.equal(checked.ok, false);
  assert.ok(checked.issues.some((item) => item.includes('真实可用性')));
  assert.equal(saved.credentialsStored, false);
  assert.equal(saved.accountingWriteAllowed, false);
});

test('external admission requires complete evidence and independent approval', () => {
  const store = fixture();
  const incomplete = admissionInput();
  incomplete.evidence.rollback = { status: 'reviewing', reference: '变更单-7' };
  const draft = saveExternalAdmissionDraft(store, creator, incomplete).admission;
  assert.equal(validateExternalAdmission(store, creator, { admissionId: draft.id }).ok, false);

  const complete = saveExternalAdmissionDraft(store, creator, { ...admissionInput(), admissionId: draft.id }).admission;
  const pending = submitExternalAdmission(store, creator, { admissionId: complete.id, version: complete.version }).admission;
  assert.throws(() => publishExternalAdmission(store, creator, { admissionId: pending.id, version: pending.version }), hasCode('EXTERNAL_ADMISSION_SELF_APPROVAL_FORBIDDEN'));
  const active = publishExternalAdmission(store, approver, { admissionId: pending.id, version: pending.version }).admission;
  assert.equal(active.status, 'active');
  assert.equal(store.settings.platformOps.suppliers[0].stage, 'active');
  const paused = transitionExternalAdmission(store, approver, { admissionId: active.id, version: active.version, status: 'paused', reason: '健康检查异常，立即转人工' }).admission;
  assert.equal(paused.status, 'paused');
});

test('external pilot requires admission scope and supports independent publish and rollback', () => {
  const store = fixture();
  const active = activeAdmission(store);
  assert.throws(() => saveExternalPilotDraft(store, creator, {
    admissionId: active.id, name: 'OCR 受限灰度', organizationIds: ['tenant_b'], owner: '运营', reviewer: '安全',
    expiresAt: future(), stopConditions: ['失败率超阈值'], manualHandoff: '人工录入', rollbackPlan: '关闭并清除灰度绑定'
  }), hasCode('EXTERNAL_PILOT_OUTSIDE_ADMISSION_SCOPE'));
  const draft = saveExternalPilotDraft(store, creator, {
    admissionId: active.id, name: 'OCR 受限灰度', organizationIds: ['tenant_a'], owner: '运营', reviewer: '安全',
    expiresAt: future(), stopConditions: ['失败率超阈值'], manualHandoff: '人工录入', rollbackPlan: '关闭并清除灰度绑定'
  }).pilot;
  const pending = submitExternalPilot(store, creator, { pilotId: draft.id, version: draft.version }).pilot;
  assert.throws(() => publishExternalPilot(store, creator, { pilotId: pending.id, version: pending.version }), hasCode('EXTERNAL_PILOT_SELF_APPROVAL_FORBIDDEN'));
  const published = publishExternalPilot(store, approver, { pilotId: pending.id, version: pending.version }).pilot;
  const rolledBack = rollbackExternalPilot(store, approver, { pilotId: published.id, version: published.version, reason: '验收回滚演练' }).pilot;
  assert.equal(rolledBack.status, 'rolled_back');
  assert.equal(rolledBack.changesAccountingFacts, false);
});

test('regional policy distribution is scoped, idempotent, partial-failure aware and reversible', () => {
  const store = fixture();
  const draft = savePolicyPackageDraft(store, creator, {
    name: '浙江增值税口径', source: '税务机关公开政策文件', region: '浙江', taxTypes: ['增值税'], industries: ['现代服务'],
    effectiveFrom: past(), expiresAt: future(), versionLabel: '2026.1', impactAnalysis: '只更新建议依据，不覆盖机构制度',
    eligibleOrganizationIds: ['tenant_a', 'tenant_b'], contentSummary: '浙江地区政策适用说明'
  }).policy;
  const pending = submitPolicyPackage(store, creator, { policyId: draft.id, version: draft.version }).policy;
  assert.throws(() => publishPolicyPackage(store, creator, { policyId: pending.id, version: pending.version }), hasCode('POLICY_PACKAGE_SELF_APPROVAL_FORBIDDEN'));
  const published = publishPolicyPackage(store, approver, { policyId: pending.id, version: pending.version }).policy;
  assert.throws(() => distributePolicyPackage(store, approver, { policyId: published.id, organizationIds: ['tenant_c'], idempotencyKey: 'outside', batchSize: 50, retryLimit: 1 }), hasCode('POLICY_DISTRIBUTION_OUTSIDE_SCOPE'));
  const first = distributePolicyPackage(store, approver, { policyId: published.id, organizationIds: ['tenant_a', 'tenant_b'], idempotencyKey: 'policy-2026-1', batchSize: 50, retryLimit: 1 });
  assert.equal(first.distribution.status, 'partial_failure');
  assert.equal(first.distribution.externalCallsExecuted, false);
  assert.equal(first.distribution.institutionSopOverwriteAllowed, false);
  const replay = distributePolicyPackage(store, approver, { policyId: published.id, organizationIds: ['tenant_a'], idempotencyKey: 'policy-2026-1', batchSize: 10, retryLimit: 0 });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.distribution.id, first.distribution.id);
  const rolledBack = rollbackPolicyDistribution(store, approver, { distributionId: first.distribution.id, reason: '政策口径需重新复核' }).distribution;
  assert.equal(rolledBack.status, 'rolled_back');
});

test('external governance list is aggregate configuration only', () => {
  const store = fixture();
  const result = listExternalGovernance(store, creator);
  const serialized = JSON.stringify(result);
  assert.equal(result.safety.credentialsStored, false);
  assert.equal(result.safety.externalCallsExecuted, false);
  assert.equal(result.safety.accountingFactsAccessible, false);
  assert.doesNotMatch(serialized, /voucher|ledger|taxpayerIdentifier|bankAccount|chatRaw/i);
});

test('policy distribution keeps one hundred institutions bounded and idempotent without external calls', async () => {
  const store = fixture();
  const organizationIds = Array.from({ length: 120 }, (_, index) => `scale_tenant_${index + 1}`);
  store.organizations.push(...organizationIds.map((id) => ({ id, status: 'active' })));
  const draft = savePolicyPackageDraft(store, creator, {
    name: '规模化政策验收', source: '公开政策文件', region: '浙江', taxTypes: ['增值税'], industries: [],
    effectiveFrom: past(), expiresAt: future(), versionLabel: 'scale-1', impactAnalysis: '只分发政策引用',
    eligibleOrganizationIds: organizationIds, contentSummary: '合成匿名规模验收'
  }).policy;
  const pending = submitPolicyPackage(store, creator, { policyId: draft.id, version: draft.version }).policy;
  const published = publishPolicyPackage(store, approver, { policyId: pending.id, version: pending.version }).policy;
  const targets = organizationIds.slice(0, 100);
  const [first, replay] = await Promise.all([
    Promise.resolve().then(() => distributePolicyPackage(store, approver, { policyId: published.id, organizationIds: targets, idempotencyKey: 'scale-idempotent', batchSize: 25, retryLimit: 2 })),
    Promise.resolve().then(() => distributePolicyPackage(store, approver, { policyId: published.id, organizationIds: targets, idempotencyKey: 'scale-idempotent', batchSize: 25, retryLimit: 2 }))
  ]);
  assert.equal(first.distribution.results.length, 100);
  assert.equal(replay.distribution.id, first.distribution.id);
  assert.equal([first.idempotentReplay, replay.idempotentReplay].filter(Boolean).length, 1);
  assert.equal(first.distribution.externalCallsExecuted, false);
});

function activeAdmission(store) {
  const draft = saveExternalAdmissionDraft(store, creator, admissionInput()).admission;
  const pending = submitExternalAdmission(store, creator, { admissionId: draft.id, version: draft.version }).admission;
  return publishExternalAdmission(store, approver, { admissionId: pending.id, version: pending.version }).admission;
}
function admissionInput() {
  return {
    supplierId: 'supplier_ocr', capabilityId: 'ocr', owner: '平台运营', reviewer: '安全负责人',
    evidence: fullEvidence(), realProviderVerified: true, organizationIds: ['tenant_a'], expiresAt: future(),
    stopConditions: ['失败率超阈值', '返回数据异常'], manualHandoff: '转人工识别并保留原始资料'
  };
}
function fullEvidence() {
  return Object.fromEntries(['security', 'privacy', 'cost', 'capacity', 'healthCheck', 'degradation', 'rollback', 'manualHandoff']
    .map((key) => [key, { status: 'verified', reference: `evidence://${key}`, verifiedBy: '独立验证人', verifiedAt: new Date().toISOString() }]));
}
function fixture() {
  return {
    organizations: [
      { id: 'platform_org', status: 'active' },
      { id: 'tenant_a', status: 'active' },
      { id: 'tenant_b', status: 'paused' },
      { id: 'tenant_c', status: 'active' }
    ],
    settings: { platformOps: { suppliers: [{ id: 'supplier_ocr', name: 'OCR 候选服务方', capabilityId: 'ocr', stage: 'production_validation', updatedAt: new Date().toISOString() }] } },
    auditLogs: []
  };
}
function context(actorUserId) { return { actorUserId, organizationId: 'platform_org', sessionId: `session_${actorUserId}`, capabilityStates: { ocr: 'available' } }; }
function future() { return new Date(Date.now() + 30 * 86400_000).toISOString(); }
function past() { return new Date(Date.now() - 86400_000).toISOString(); }
function hasCode(code) { return (error) => error?.code === code; }
