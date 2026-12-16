import test from 'node:test';
import assert from 'node:assert/strict';
import {
  listProfessionalGovernance,
  publishAnnualTaskTemplate,
  publishIndustryKnowledgePack,
  publishInstitutionSop,
  publishRiskCase,
  recordProfessionalFeedback,
  saveAnnualTaskTemplateDraft,
  saveIndustryKnowledgePackDraft,
  saveInstitutionSopDraft,
  saveRiskCaseDraft,
  submitAnnualTaskTemplate,
  submitIndustryKnowledgePack,
  submitInstitutionSop,
  submitRiskCase,
  validateInstitutionSop
} from './professional-governance/service.js';
import { PostgresConfigurationService } from './configuration/postgres-service.js';
import { normalizeStore } from './logic.js';

const editor = context('editor', ['knowledge.edit', 'knowledge.publish', 'conversation.read']);
const publisher = context('publisher', ['knowledge.publish', 'conversation.read']);

test('industry pack only publishes current tenant knowledge with effective scope', () => {
  const store = fixtureStore();
  const draft = saveIndustryKnowledgePackDraft(store, editor, {
    name: '餐饮业月结风险知识包',
    industries: ['餐饮业'],
    region: '浙江省',
    taxTypes: ['增值税'],
    knowledgeSourceIds: ['knowledge_current']
  }).pack;
  const submitted = submitIndustryKnowledgePack(store, editor, {
    packId: draft.id,
    version: draft.version
  }).pack;
  const published = publishIndustryKnowledgePack(store, editor, {
    packId: draft.id,
    version: submitted.version
  }).pack;
  assert.equal(published.status, 'published');
  assert.equal(published.publishedBy, editor.actorUserId);
  assert.deepEqual(published.knowledgeSourceIds, ['knowledge_current']);

  for (const sourceId of ['knowledge_draft', 'knowledge_expired', 'knowledge_future', 'knowledge_other_tenant']) {
    assert.throws(() => saveIndustryKnowledgePackDraft(store, editor, {
      name: `非法知识包-${sourceId}`,
      industries: ['餐饮业'],
      region: '浙江省',
      taxTypes: ['增值税'],
      knowledgeSourceIds: [sourceId]
    }), { code: 'PROFESSIONAL_KNOWLEDGE_NOT_USABLE' });
  }
});

test('annual task templates stay planning-only and support a single authorized role', () => {
  const store = fixtureStore();
  const draft = saveAnnualTaskTemplateDraft(store, editor, {
    taskType: 'enterprise_income_tax_settlement',
    name: '企业所得税年度汇算准备',
    responsibleRole: 'filing_accountant',
    reviewerRole: 'reviewer',
    applicableEnterpriseTypes: ['一般纳税人'],
    materialChecklist: ['年度财务报表', '纳税调整资料']
  }).template;
  assert.equal(draft.executionMode, 'planning_only');
  assert.equal(draft.externalExecutionAllowed, false);
  assert.equal(draft.accountingWriteAllowed, false);
  assert.equal(draft.mandatoryControls.independentReview, true);
  const submitted = submitAnnualTaskTemplate(store, editor, {
    templateId: draft.id,
    version: draft.version
  }).template;
  const published = publishAnnualTaskTemplate(store, publisher, {
    templateId: draft.id,
    version: submitted.version
  }).template;
  assert.equal(published.status, 'published');

  const singlePersonDraft = saveAnnualTaskTemplateDraft(store, editor, {
    taskType: 'annual_closing',
    name: '单人机构年度结账',
    responsibleRole: 'reviewer',
    reviewerRole: 'reviewer',
    materialChecklist: ['年度账簿']
  }).template;
  const singlePersonSubmitted = submitAnnualTaskTemplate(store, editor, {
    templateId: singlePersonDraft.id,
    version: singlePersonDraft.version
  }).template;
  const singlePersonPublished = publishAnnualTaskTemplate(store, editor, {
    templateId: singlePersonDraft.id,
    version: singlePersonSubmitted.version
  }).template;
  assert.equal(singlePersonPublished.status, 'published');
});

test('institution SOP validates immutable safety controls before controlled publishing', () => {
  const store = fixtureStore();
  const draft = saveInstitutionSopDraft(store, editor, {
    name: '月度资料与审核制度',
    materialChecklist: ['银行流水', '销项发票', '费用票据'],
    reminderCadenceDays: [3, 7, 12],
    responsibleRole: 'accounting_operator',
    reviewerRole: 'reviewer',
    reviewThreshold: '全部任务至少一级复核',
    communicationTemplate: '请补充本期缺失资料。',
    knowledgeSourceIds: ['knowledge_current'],
    channelState: 'manual'
  }).sop;
  assert.equal(validateInstitutionSop(store, editor, { sopId: draft.id }).ok, true);
  const submitted = submitInstitutionSop(store, editor, {
    sopId: draft.id,
    version: draft.version
  }).sop;
  const published = publishInstitutionSop(store, publisher, {
    sopId: draft.id,
    version: submitted.version
  }).sop;
  assert.deepEqual(published.mandatoryControls, {
    humanReview: true,
    authorization: true,
    receipt: true,
    independentReview: true,
    auditTrail: true
  });
  assert.equal(published.channelState, 'manual');

  const singlePersonSop = saveInstitutionSopDraft(store, editor, {
    name: '单人机构月度服务制度',
    materialChecklist: ['银行流水'],
    reminderCadenceDays: [3, 7],
    responsibleRole: 'organization_admin',
    reviewerRole: 'organization_admin',
    reviewThreshold: '风险动作执行前确认',
    communicationTemplate: '请补充本期缺失资料。',
    knowledgeSourceIds: ['knowledge_current'],
    channelState: 'manual'
  }).sop;
  assert.equal(validateInstitutionSop(store, editor, { sopId: singlePersonSop.id }).ok, true);
});

test('risk case rejects sensitive identifiers and keeps an explicit confirmation step', () => {
  const store = fixtureStore();
  assert.throws(() => saveRiskCaseDraft(store, editor, {
    title: '包含敏感数据的案例',
    industry: '零售业',
    region: '浙江省',
    summary: '客户身份证号 330102199001011234 未脱敏。',
    evidenceSummary: '来源为内部复核记录。',
    handlingGuidance: '转人工复核。',
    deidentificationAttested: true
  }), { code: 'PROFESSIONAL_SENSITIVE_DATA_FORBIDDEN' });

  const draft = saveRiskCaseDraft(store, editor, {
    title: '长期零申报但流水异常',
    industry: '零售业',
    region: '浙江省',
    summary: '某零售客户长期零申报，但匿名聚合流水明显变化。',
    evidenceSummary: '匿名聚合趋势和任务异常记录。',
    handlingGuidance: '由主办会计核对资料，必要时升级主管复核。',
    deidentificationAttested: true
  }).riskCase;
  const submitted = submitRiskCase(store, editor, {
    riskCaseId: draft.id,
    version: draft.version
  }).riskCase;
  const published = publishRiskCase(store, editor, {
    riskCaseId: draft.id,
    version: submitted.version
  }).riskCase;
  assert.equal(published.status, 'published');
  assert.equal(published.publishedBy, editor.actorUserId);
});

test('professional feedback aggregates real records but never mutates rules', () => {
  const store = fixtureStore();
  recordProfessionalFeedback(store, editor, {
    resourceType: 'knowledge_pack',
    resourceId: 'pack_a',
    outcome: 'adopted'
  });
  recordProfessionalFeedback(store, editor, {
    resourceType: 'knowledge_pack',
    resourceId: 'pack_a',
    outcome: 'modified',
    note: '人工调整了适用说明。'
  });
  recordProfessionalFeedback(store, editor, {
    resourceType: 'risk_case',
    resourceId: 'risk_a',
    outcome: 'proven_wrong',
    note: '人工复查后证明不适用。',
    evidenceRef: 'audit:review-001'
  });
  const result = listProfessionalGovernance(store, editor);
  assert.equal(result.quality.dataAvailable, true);
  assert.deepEqual(result.quality.outcomes, {
    adopted: 1,
    modified: 1,
    rejected: 0,
    provenWrong: 1
  });
  assert.equal(result.quality.automaticRuleChanges, 0);

  const empty = listProfessionalGovernance(fixtureStore(), editor);
  assert.equal(empty.quality.dataAvailable, true);
  assert.equal(empty.quality.feedbackDataAvailable, false);
  assert.equal(empty.quality.message, '暂无可统计的人工反馈');
});

test('PostgreSQL configuration service persists professional governance in authenticated tenant settings', async () => {
  const store = fixtureStore();
  store.organizations = [{ id: 'tenant_a', status: 'active' }];
  store.enterprises = [];
  store.userEnterpriseAccess = [];
  const repository = {
    latest: null,
    audits: [],
    async loadControlPlane() { return structuredClone(this.latest || store); },
    async persistControlPlane(_before, after) { this.latest = structuredClone(after); },
    async appendAudits(audits) { this.audits.push(...audits); }
  };
  const authService = {
    async authenticate() {
      return {
        actor: {
          id: 'editor',
          organizationId: 'tenant_a',
          status: 'active',
          roles: ['organization_admin'],
          permissions: ['knowledge.edit', 'knowledge.publish', 'conversation.read'],
          mustChangePassword: false
        },
        session: { id: 'session_editor', authenticationLevel: 'full' }
      };
    }
  };
  const service = new PostgresConfigurationService(repository, authService);
  const saved = await service.execute('token', 'saveAnnualTaskTemplate', {
    taskType: 'annual_business_report',
    name: '工商年报资料准备',
    responsibleRole: 'client_service',
    reviewerRole: 'reviewer',
    materialChecklist: ['年度公示资料']
  });
  assert.equal(saved.template.organizationId, 'tenant_a');
  assert.equal(repository.latest.settings.professionalGovernance.annualTaskTemplates.length, 1);
  const listed = await service.execute('token', 'listProfessionalGovernance', {});
  assert.equal(listed.annualTaskTemplates.length, 1);
});

test('store normalization preserves professional governance without changing accounting schema', () => {
  const state = normalizeStore({
    settings: {
      professionalGovernance: {
        annualTaskTemplates: [{ id: 'annual_saved', status: 'draft' }]
      }
    }
  });
  assert.equal(state.settings.professionalGovernance.annualTaskTemplates[0].id, 'annual_saved');
});

function fixtureStore() {
  const now = Date.now();
  return {
    settings: {},
    knowledgeSources: [
      source('knowledge_current', 'tenant_a', 'published', 'version_current'),
      source('knowledge_draft', 'tenant_a', 'draft', 'version_draft'),
      source('knowledge_expired', 'tenant_a', 'published', 'version_expired'),
      source('knowledge_future', 'tenant_a', 'published', 'version_future'),
      source('knowledge_other_tenant', 'tenant_b', 'published', 'version_other')
    ],
    knowledgeSourceVersions: [
      version('version_current', 'knowledge_current', 'tenant_a', 'published', new Date(now - 86_400_000), new Date(now + 86_400_000)),
      version('version_draft', 'knowledge_draft', 'tenant_a', 'draft', null, null),
      version('version_expired', 'knowledge_expired', 'tenant_a', 'published', new Date(now - 172_800_000), new Date(now - 86_400_000)),
      version('version_future', 'knowledge_future', 'tenant_a', 'published', new Date(now + 86_400_000), null),
      version('version_other', 'knowledge_other_tenant', 'tenant_b', 'published', null, null)
    ],
    auditLogs: []
  };
}

function source(id, organizationId, status, publishedVersionId) {
  return {
    knowledgeSourceId: id,
    organizationId,
    tenantId: organizationId,
    status,
    publishedVersionId,
    sourceType: 'tax_policy',
    scope: 'tenant'
  };
}

function version(id, knowledgeSourceId, organizationId, status, effectiveFrom, expiresAt) {
  return {
    knowledgeVersionId: id,
    knowledgeSourceId,
    organizationId,
    status,
    effectiveFrom: effectiveFrom?.toISOString() || null,
    expiresAt: expiresAt?.toISOString() || null,
    allowedCapabilityIds: ['bookkeeping_preparation', 'risk_monitoring']
  };
}

function context(actorUserId, permissions) {
  return {
    organizationId: 'tenant_a',
    actorUserId,
    sessionId: `session_${actorUserId}`,
    permissions,
    allowedEnterpriseIds: []
  };
}
