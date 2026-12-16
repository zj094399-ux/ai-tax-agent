import test from 'node:test';
import assert from 'node:assert/strict';
import {
  listPlatformOperationsPending,
  listPlatformSuppliers,
  publishPlatformAnnouncement,
  publishPlatformRollout,
  recordPlatformSupplierCost,
  rollbackPlatformRollout,
  savePlatformAnnouncementDraft,
  savePlatformRolloutDraft,
  submitPlatformAnnouncement,
  submitPlatformRollout,
  upsertPlatformSupplier,
  validatePlatformRollout
} from './platform/operations-governance.js';
import { createInitialStore, normalizeStore } from './logic.js';
import { initializeWhitelistedTaskStateV2 } from './task-state-v2/runtime.js';

const editor = {
  actorUserId: 'system_editor',
  organizationId: 'platform_org',
  sessionId: 'session_editor',
  capabilityStates: {
    ocr: 'disabled',
    model: 'disabled'
  }
};

const reviewer = {
  ...editor,
  actorUserId: 'system_reviewer',
  sessionId: 'session_reviewer'
};

function store() {
  return {
    settings: { platformOps: {} },
    organizations: [
      { id: 'platform_org', name: '帐灵平台', status: 'active' },
      { id: 'org_a', name: '机构甲', status: 'active' },
      { id: 'org_b', name: '机构乙', status: 'active' }
    ],
    auditLogs: []
  };
}

test('supplier lifecycle and manual cost persist without accepting credentials', () => {
  const state = store();
  const created = upsertPlatformSupplier(state, editor, {
    capabilityId: 'ocr',
    name: '票据识别候选服务',
    stage: 'candidate_evaluation',
    owner: '王运营',
    nextAction: '完成合规评估'
  });

  assert.equal(created.supplier.stage, 'candidate_evaluation');
  assert.equal(listPlatformSuppliers(state, editor).suppliers.length, 1);
  assert.throws(() => upsertPlatformSupplier(state, editor, {
    supplierId: created.supplier.id,
    apiKey: 'must-not-store'
  }), { code: 'SUPPLIER_SECRET_FIELD_FORBIDDEN' });
  assert.equal(JSON.stringify(state.settings).includes('must-not-store'), false);

  const cost = recordPlatformSupplierCost(state, editor, {
    supplierId: created.supplier.id,
    periodMonth: '2026-07',
    amountCents: 12345,
    currency: 'CNY',
    source: '供应商月度对账单'
  });
  assert.equal(cost.record.accountingConfirmed, false);
  assert.equal(cost.record.amountCents, 12345);
  assert.match(cost.record.disclaimer, /非财务确认/);
});

test('supplier cannot be marked formally active unless runtime capability is available', () => {
  const state = store();
  const created = upsertPlatformSupplier(state, editor, {
    capabilityId: 'ocr',
    name: '票据识别候选服务',
    stage: 'production_validation',
    owner: '王运营',
    nextAction: '等待生产验证'
  });
  assert.throws(() => upsertPlatformSupplier(state, editor, {
    supplierId: created.supplier.id,
    stage: 'active'
  }), { code: 'SUPPLIER_CAPABILITY_NOT_AVAILABLE' });
  const availableContext = {
    ...editor,
    capabilityStates: { ...editor.capabilityStates, ocr: 'available' }
  };
  const activated = upsertPlatformSupplier(state, availableContext, {
    supplierId: created.supplier.id,
    stage: 'active'
  });
  assert.equal(activated.supplier.stage, 'active');
});

test('announcement requires valid audience and independent publisher', () => {
  const state = store();
  const draft = savePlatformAnnouncementDraft(state, editor, {
    title: '七月服务维护安排',
    content: '本周六进行例行维护，期间不影响已归档业务资料。',
    audienceType: 'whitelist',
    organizationIds: ['org_a']
  }).announcement;
  assert.equal(draft.status, 'draft');
  assert.throws(() => savePlatformAnnouncementDraft(state, editor, {
    title: '错误范围',
    content: '不能发布给不存在的机构。',
    audienceType: 'whitelist',
    organizationIds: ['org_missing']
  }), { code: 'ANNOUNCEMENT_ORGANIZATION_NOT_FOUND' });
  const submitted = submitPlatformAnnouncement(state, editor, {
    announcementId: draft.id,
    version: draft.version
  }).announcement;
  assert.equal(submitted.status, 'pending_review');
  assert.throws(() => publishPlatformAnnouncement(state, editor, {
    announcementId: draft.id,
    version: submitted.version
  }), { code: 'ANNOUNCEMENT_SELF_PUBLISH_FORBIDDEN' });
  const published = publishPlatformAnnouncement(state, reviewer, {
    announcementId: draft.id,
    version: submitted.version
  }).announcement;
  assert.equal(published.status, 'published');
  assert.equal(published.publishedBy, reviewer.actorUserId);
});

test('rollout supports only approved features, independent publishing and rollback', () => {
  const state = store();
  assert.throws(() => savePlatformRolloutDraft(state, editor, {
    featureKey: 'disable_human_review',
    name: '绕过人工审核',
    audienceType: 'all'
  }), { code: 'ROLLOUT_FEATURE_NOT_ALLOWED' });
  const draft = savePlatformRolloutDraft(state, editor, {
    featureKey: 'knowledge_suggestions',
    name: '知识建议灰度',
    audienceType: 'whitelist',
    organizationIds: ['org_a'],
    reason: '验证通用知识建议的可理解性'
  }).rollout;
  assert.equal(validatePlatformRollout(state, editor, {
    rolloutId: draft.id
  }).ok, true);
  const submitted = submitPlatformRollout(state, editor, {
    rolloutId: draft.id,
    version: draft.version
  }).rollout;
  assert.throws(() => publishPlatformRollout(state, editor, {
    rolloutId: draft.id,
    version: submitted.version
  }), { code: 'ROLLOUT_SELF_PUBLISH_FORBIDDEN' });
  assert.equal(
    state.auditLogs.some((item) => (
      item.action === 'platform:rollout:self_publish_denied'
      && item.result === 'denied'
    )),
    true
  );
  const published = publishPlatformRollout(state, reviewer, {
    rolloutId: draft.id,
    version: submitted.version
  }).rollout;
  assert.equal(published.status, 'published');
  assert.equal(published.enablesExternalCapability, false);
  const rolledBack = rollbackPlatformRollout(state, reviewer, {
    rolloutId: draft.id,
    version: published.version,
    reason: '灰度验证结束'
  }).rollout;
  assert.equal(rolledBack.status, 'rolled_back');
});

test('task state V2 pilot rollout is limited to one tenant and one capability with reversible runtime scope', () => {
  const state = store();
  const draft = savePlatformRolloutDraft(state, editor, {
    featureKey: 'task_state_v2_bookkeeping_preparation',
    name: '机构甲做账准备状态试点',
    audienceType: 'whitelist',
    organizationIds: ['org_a'],
    reason: '只验证新任务状态双写和人工核验'
  }).rollout;
  assert.equal(draft.taskStateV2CapabilityId, 'bookkeeping_preparation');
  assert.equal(validatePlatformRollout(state, editor, { rolloutId: draft.id }).ok, true);

  const submitted = submitPlatformRollout(state, editor, {
    rolloutId: draft.id,
    version: draft.version
  }).rollout;
  const published = publishPlatformRollout(state, reviewer, {
    rolloutId: draft.id,
    version: submitted.version
  }).rollout;
  assert.deepEqual(
    state.settings.taskStateV2OrganizationCapabilityWhitelist,
    { org_a: ['bookkeeping_preparation'] }
  );
  assert.deepEqual(state.taskStateV2PilotSettingsMutations, [{
    organizationId: 'org_a',
    capabilityId: 'bookkeeping_preparation',
    enabled: true
  }]);

  const selectedTask = { id: 'task_a', organizationId: 'org_a', type: 'bookkeeping' };
  const otherTenantTask = { id: 'task_b', organizationId: 'org_b', type: 'bookkeeping' };
  const otherCapabilityTask = { id: 'task_c', organizationId: 'org_a', type: 'invoice' };
  initializeWhitelistedTaskStateV2(selectedTask, { store: state });
  initializeWhitelistedTaskStateV2(otherTenantTask, { store: state });
  initializeWhitelistedTaskStateV2(otherCapabilityTask, { store: state });
  assert.equal(selectedTask.stateModelVersion, 'v2');
  assert.equal(otherTenantTask.stateModelVersion, undefined);
  assert.equal(otherCapabilityTask.stateModelVersion, undefined);

  const duplicate = savePlatformRolloutDraft(state, editor, {
    featureKey: 'task_state_v2_invoice_processing',
    name: '机构甲开票办理状态试点',
    audienceType: 'whitelist',
    organizationIds: ['org_a'],
    reason: '不允许同时开放第二项'
  }).rollout;
  assert.equal(validatePlatformRollout(state, editor, { rolloutId: duplicate.id }).ok, false);

  const allTenants = savePlatformRolloutDraft(state, editor, {
    featureKey: 'task_state_v2_customer_service',
    name: '错误的全机构试点',
    audienceType: 'all',
    reason: '必须被安全校验拒绝'
  }).rollout;
  assert.equal(validatePlatformRollout(state, editor, { rolloutId: allTenants.id }).ok, false);
  assert.equal(
    state.auditLogs.some((item) => (
      item.action === 'platform:rollout:validated'
      && item.resourceId === allTenants.id
      && item.result === 'denied'
    )),
    true
  );

  const globalState = store();
  globalState.settings.taskStateV2CapabilityWhitelist = ['customer_service'];
  const blockedByGlobal = savePlatformRolloutDraft(globalState, editor, {
    featureKey: 'task_state_v2_customer_service',
    name: '与全局配置冲突的试点',
    audienceType: 'whitelist',
    organizationIds: ['org_a'],
    reason: '全局白名单非空时必须拒绝'
  }).rollout;
  assert.equal(
    validatePlatformRollout(globalState, editor, { rolloutId: blockedByGlobal.id }).issues
      .includes('V2 全局白名单必须保持为空'),
    true
  );

  rollbackPlatformRollout(state, reviewer, {
    rolloutId: published.id,
    version: published.version,
    reason: '内部状态对照结束'
  });
  assert.deepEqual(state.settings.taskStateV2OrganizationCapabilityWhitelist, {});
  assert.deepEqual(state.taskStateV2PilotSettingsMutations.at(-1), {
    organizationId: 'org_a',
    capabilityId: 'bookkeeping_preparation',
    enabled: false
  });
  const afterRollback = { id: 'task_after', organizationId: 'org_a', type: 'bookkeeping' };
  initializeWhitelistedTaskStateV2(afterRollback, { store: state });
  assert.equal(afterRollback.stateModelVersion, undefined);
  assert.equal(selectedTask.stateModelVersion, 'v2');
});

test('dashboard pending items are derived from governance records', () => {
  const state = store();
  const announcement = savePlatformAnnouncementDraft(state, editor, {
    title: '待审核公告',
    content: '公告内容。',
    audienceType: 'all'
  }).announcement;
  submitPlatformAnnouncement(state, editor, {
    announcementId: announcement.id,
    version: announcement.version
  });
  const rollout = savePlatformRolloutDraft(state, editor, {
    featureKey: 'knowledge_suggestions',
    name: '待审核灰度',
    audienceType: 'all',
    reason: '验证'
  }).rollout;
  submitPlatformRollout(state, editor, {
    rolloutId: rollout.id,
    version: rollout.version
  });
  upsertPlatformSupplier(state, editor, {
    capabilityId: 'model',
    name: '智能处理候选服务',
    stage: 'candidate_evaluation',
    owner: '李运营',
    nextAction: '完成候选评估'
  });

  const pending = listPlatformOperationsPending(state, editor);
  assert.deepEqual(pending.summary, {
    announcementsPendingReview: 1,
    rolloutsPendingReview: 1,
    suppliersNeedFollowUp: 1,
    externalAdmissionsPendingReview: 0,
    externalPilotsPendingReview: 0,
    policyPackagesPendingReview: 0,
    policyDistributionsNeedFollowUp: 0,
    total: 3
  });
});

test('platform governance settings survive store normalization without schema changes', () => {
  const state = createInitialStore();
  state.settings.platformOps.suppliers = [{ id: 'supplier_saved', costs: [] }];
  state.settings.platformOps.announcements = [{ id: 'announcement_saved', status: 'draft' }];
  state.settings.platformOps.rollouts = [{ id: 'rollout_saved', status: 'draft' }];
  state.settings.taskStateV2OrganizationCapabilityWhitelist = {
    org_a: ['bookkeeping_preparation']
  };

  const normalized = normalizeStore(structuredClone(state));

  assert.equal(normalized.settings.platformOps.suppliers[0].id, 'supplier_saved');
  assert.equal(normalized.settings.platformOps.announcements[0].id, 'announcement_saved');
  assert.equal(normalized.settings.platformOps.rollouts[0].id, 'rollout_saved');
  assert.deepEqual(normalized.settings.taskStateV2OrganizationCapabilityWhitelist, {
    org_a: ['bookkeeping_preparation']
  });
});
