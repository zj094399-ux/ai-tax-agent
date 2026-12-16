import crypto from 'node:crypto';
import { PERMISSIONS } from '../db/statuses.js';
import { appendAuthorizationAudit, hasPermission } from '../security/access-context.js';

export const ANNUAL_TASK_TYPES = Object.freeze([
  'enterprise_income_tax_settlement',
  'annual_business_report',
  'annual_closing'
]);

const FEEDBACK_OUTCOMES = Object.freeze(['adopted', 'modified', 'rejected', 'proven_wrong']);
const CHANNEL_STATES = Object.freeze(['manual', 'available', 'disabled']);
const REQUIRED_CONTROLS = Object.freeze({
  humanReview: true,
  authorization: true,
  receipt: true,
  independentReview: true,
  auditTrail: true
});
const sensitiveKeyPattern = /(id.?card|identity|tax.?id|bank|account.?number|payroll|salary|chat.?raw|credential|password|token|secret)/i;
const sensitiveValuePatterns = [
  /\b\d{15,18}[0-9Xx]?\b/,
  /\b\d{16,19}\b/,
  /\b1[3-9]\d{9}\b/,
  /\b[A-Z0-9]{18,20}\b/i
];

export function listProfessionalGovernance(store, context) {
  assertRead(context);
  const state = governance(store);
  audit(store, context, 'professional_governance:list', 'professional_governance', null, {
    industryPackCount: state.industryKnowledgePacks.length,
    annualTaskCount: state.annualTaskTemplates.length,
    sopCount: state.institutionSops.length,
    riskCaseCount: state.riskCases.length
  });
  return {
    ok: true,
    industryKnowledgePacks: sorted(state.industryKnowledgePacks),
    annualTaskTemplates: sorted(state.annualTaskTemplates),
    institutionSops: sorted(state.institutionSops),
    riskCases: sorted(state.riskCases),
    quality: buildQuality(store, state)
  };
}

export function saveIndustryKnowledgePackDraft(store, context, input = {}) {
  assertEdit(context);
  const state = governance(store);
  const current = findOptional(state.industryKnowledgePacks, input.packId, 'PROFESSIONAL_PACK_NOT_FOUND');
  assertEditable(current);
  const knowledgeSourceIds = ids(input.knowledgeSourceIds, 50);
  if (!knowledgeSourceIds.length) throw coded('PROFESSIONAL_KNOWLEDGE_REQUIRED');
  for (const sourceId of knowledgeSourceIds) assertUsableKnowledge(store, context, sourceId, input.asOf);
  const timestamp = now();
  const pack = {
    id: current?.id || newId('industry_pack'),
    organizationId: context.organizationId,
    name: required(input.name ?? current?.name, 'PROFESSIONAL_PACK_NAME', 160),
    industries: textList(input.industries ?? current?.industries, 20, 100),
    region: required(input.region ?? current?.region, 'PROFESSIONAL_REGION', 100),
    taxTypes: textList(input.taxTypes ?? current?.taxTypes, 20, 80),
    enterpriseTypes: textList(input.enterpriseTypes ?? current?.enterpriseTypes, 20, 80),
    knowledgeSourceIds,
    status: 'draft',
    version: Number(current?.version || 0) + 1,
    createdBy: current?.createdBy || context.actorUserId,
    createdAt: current?.createdAt || timestamp,
    updatedBy: context.actorUserId,
    updatedAt: timestamp
  };
  replaceOrPrepend(state.industryKnowledgePacks, current, pack);
  audit(store, context, current ? 'professional_pack:draft_updated' : 'professional_pack:draft_created', 'industry_knowledge_pack', pack.id, {
    version: pack.version,
    knowledgeSourceCount: pack.knowledgeSourceIds.length
  });
  return { ok: true, pack };
}

export function submitIndustryKnowledgePack(store, context, input = {}) {
  return submit(governance(store).industryKnowledgePacks, store, context, input.packId, input.version, 'PROFESSIONAL_PACK_NOT_FOUND', 'professional_pack:submitted', 'industry_knowledge_pack', 'pack');
}

export function publishIndustryKnowledgePack(store, context, input = {}) {
  assertPublish(context);
  const pack = find(governance(store).industryKnowledgePacks, input.packId, 'PROFESSIONAL_PACK_NOT_FOUND');
  assertPublishable(pack, context, input.version);
  for (const sourceId of pack.knowledgeSourceIds) assertUsableKnowledge(store, context, sourceId, input.asOf);
  publish(pack, context);
  audit(store, context, 'professional_pack:published', 'industry_knowledge_pack', pack.id, { version: pack.version });
  return { ok: true, pack };
}

export function saveAnnualTaskTemplateDraft(store, context, input = {}) {
  assertEdit(context);
  const state = governance(store);
  const current = findOptional(state.annualTaskTemplates, input.templateId, 'PROFESSIONAL_ANNUAL_TASK_NOT_FOUND');
  assertEditable(current);
  const taskType = enumText(input.taskType ?? current?.taskType, ANNUAL_TASK_TYPES, 'PROFESSIONAL_ANNUAL_TASK_TYPE');
  const responsibleRole = required(input.responsibleRole ?? current?.responsibleRole, 'PROFESSIONAL_RESPONSIBLE_ROLE', 100);
  const reviewerRole = required(input.reviewerRole ?? current?.reviewerRole, 'PROFESSIONAL_REVIEWER_ROLE', 100);
  const materialChecklist = textList(input.materialChecklist ?? current?.materialChecklist, 50, 160);
  if (!materialChecklist.length) throw coded('PROFESSIONAL_MATERIAL_CHECKLIST_REQUIRED');
  const timestamp = now();
  const template = {
    id: current?.id || newId('annual_task'),
    organizationId: context.organizationId,
    taskType,
    name: required(input.name ?? current?.name, 'PROFESSIONAL_ANNUAL_TASK_NAME', 160),
    responsibleRole,
    reviewerRole,
    applicableEnterpriseTypes: textList(input.applicableEnterpriseTypes ?? current?.applicableEnterpriseTypes, 20, 80),
    industries: textList(input.industries ?? current?.industries, 20, 100),
    materialChecklist,
    safeSteps: annualSafeSteps(taskType),
    executionMode: 'planning_only',
    externalExecutionAllowed: false,
    accountingWriteAllowed: false,
    mandatoryControls: structuredClone(REQUIRED_CONTROLS),
    status: 'draft',
    version: Number(current?.version || 0) + 1,
    createdBy: current?.createdBy || context.actorUserId,
    createdAt: current?.createdAt || timestamp,
    updatedBy: context.actorUserId,
    updatedAt: timestamp
  };
  replaceOrPrepend(state.annualTaskTemplates, current, template);
  audit(store, context, current ? 'professional_annual_task:draft_updated' : 'professional_annual_task:draft_created', 'annual_task_template', template.id, {
    version: template.version,
    taskType
  });
  return { ok: true, template };
}

export function submitAnnualTaskTemplate(store, context, input = {}) {
  return submit(governance(store).annualTaskTemplates, store, context, input.templateId, input.version, 'PROFESSIONAL_ANNUAL_TASK_NOT_FOUND', 'professional_annual_task:submitted', 'annual_task_template', 'template');
}

export function publishAnnualTaskTemplate(store, context, input = {}) {
  assertPublish(context);
  const template = find(governance(store).annualTaskTemplates, input.templateId, 'PROFESSIONAL_ANNUAL_TASK_NOT_FOUND');
  assertPublishable(template, context, input.version);
  assertRequiredControls(template.mandatoryControls);
  publish(template, context);
  audit(store, context, 'professional_annual_task:published', 'annual_task_template', template.id, { version: template.version });
  return { ok: true, template };
}

export function saveInstitutionSopDraft(store, context, input = {}) {
  assertEdit(context);
  const state = governance(store);
  const current = findOptional(state.institutionSops, input.sopId, 'PROFESSIONAL_SOP_NOT_FOUND');
  assertEditable(current);
  const responsibleRole = required(input.responsibleRole ?? current?.responsibleRole, 'PROFESSIONAL_RESPONSIBLE_ROLE', 100);
  const reviewerRole = required(input.reviewerRole ?? current?.reviewerRole, 'PROFESSIONAL_REVIEWER_ROLE', 100);
  const timestamp = now();
  const sop = {
    id: current?.id || newId('institution_sop'),
    organizationId: context.organizationId,
    name: required(input.name ?? current?.name, 'PROFESSIONAL_SOP_NAME', 160),
    materialChecklist: textList(input.materialChecklist ?? current?.materialChecklist, 50, 160),
    reminderCadenceDays: dayList(input.reminderCadenceDays ?? current?.reminderCadenceDays),
    responsibleRole,
    reviewerRole,
    reviewThreshold: required(input.reviewThreshold ?? current?.reviewThreshold, 'PROFESSIONAL_REVIEW_THRESHOLD', 300),
    communicationTemplate: required(input.communicationTemplate ?? current?.communicationTemplate, 'PROFESSIONAL_COMMUNICATION_TEMPLATE', 1000),
    knowledgeSourceIds: ids(input.knowledgeSourceIds ?? current?.knowledgeSourceIds, 50),
    channelState: enumText(input.channelState ?? current?.channelState ?? 'manual', CHANNEL_STATES, 'PROFESSIONAL_CHANNEL_STATE'),
    mandatoryControls: structuredClone(REQUIRED_CONTROLS),
    status: 'draft',
    version: Number(current?.version || 0) + 1,
    createdBy: current?.createdBy || context.actorUserId,
    createdAt: current?.createdAt || timestamp,
    updatedBy: context.actorUserId,
    updatedAt: timestamp
  };
  replaceOrPrepend(state.institutionSops, current, sop);
  audit(store, context, current ? 'professional_sop:draft_updated' : 'professional_sop:draft_created', 'institution_sop', sop.id, { version: sop.version });
  return { ok: true, sop };
}

export function validateInstitutionSop(store, context, input = {}) {
  assertRead(context);
  const sop = find(governance(store).institutionSops, input.sopId, 'PROFESSIONAL_SOP_NOT_FOUND');
  const issues = [];
  if (!sop.materialChecklist.length) issues.push('资料清单不能为空');
  if (!sop.reminderCadenceDays.length) issues.push('提醒节奏不能为空');
  if (sop.channelState === 'disabled') issues.push('沟通渠道不可用，请改为人工办理或先完成渠道验证');
  try { assertRequiredControls(sop.mandatoryControls); } catch { issues.push('必要的确认、授权、回执和办理记录不可删除'); }
  for (const sourceId of sop.knowledgeSourceIds) {
    try { assertUsableKnowledge(store, context, sourceId, input.asOf); } catch { issues.push('引用知识必须已发布、已生效且属于当前机构'); }
  }
  audit(store, context, 'professional_sop:validated', 'institution_sop', sop.id, { ok: issues.length === 0, issueCount: issues.length }, issues.length ? 'denied' : 'success');
  return { ok: issues.length === 0, sop, issues };
}

export function submitInstitutionSop(store, context, input = {}) {
  assertEdit(context);
  const checked = validateInstitutionSop(store, context, input);
  if (!checked.ok) return checked;
  return submit(governance(store).institutionSops, store, context, input.sopId, input.version, 'PROFESSIONAL_SOP_NOT_FOUND', 'professional_sop:submitted', 'institution_sop', 'sop');
}

export function publishInstitutionSop(store, context, input = {}) {
  assertPublish(context);
  const checked = validateInstitutionSop(store, context, input);
  if (!checked.ok) return checked;
  const sop = checked.sop;
  assertPublishable(sop, context, input.version);
  publish(sop, context);
  audit(store, context, 'professional_sop:published', 'institution_sop', sop.id, { version: sop.version });
  return { ok: true, sop };
}

export function saveRiskCaseDraft(store, context, input = {}) {
  assertEdit(context);
  assertNoSensitiveData(input);
  if (input.deidentificationAttested !== true) throw coded('PROFESSIONAL_DEIDENTIFICATION_REQUIRED');
  const state = governance(store);
  const current = findOptional(state.riskCases, input.riskCaseId, 'PROFESSIONAL_RISK_CASE_NOT_FOUND');
  assertEditable(current);
  const timestamp = now();
  const riskCase = {
    id: current?.id || newId('risk_case'),
    organizationId: context.organizationId,
    title: required(input.title ?? current?.title, 'PROFESSIONAL_RISK_CASE_TITLE', 160),
    industry: required(input.industry ?? current?.industry, 'PROFESSIONAL_INDUSTRY', 100),
    region: required(input.region ?? current?.region, 'PROFESSIONAL_REGION', 100),
    taxTypes: textList(input.taxTypes ?? current?.taxTypes, 20, 80),
    summary: required(input.summary ?? current?.summary, 'PROFESSIONAL_RISK_CASE_SUMMARY', 1200),
    evidenceSummary: required(input.evidenceSummary ?? current?.evidenceSummary, 'PROFESSIONAL_RISK_CASE_EVIDENCE', 800),
    handlingGuidance: required(input.handlingGuidance ?? current?.handlingGuidance, 'PROFESSIONAL_RISK_CASE_GUIDANCE', 1200),
    deidentificationAttested: true,
    containsCustomerRawData: false,
    status: 'draft',
    version: Number(current?.version || 0) + 1,
    createdBy: current?.createdBy || context.actorUserId,
    createdAt: current?.createdAt || timestamp,
    updatedBy: context.actorUserId,
    updatedAt: timestamp
  };
  assertNoSensitiveData(riskCase);
  replaceOrPrepend(state.riskCases, current, riskCase);
  audit(store, context, current ? 'professional_risk_case:draft_updated' : 'professional_risk_case:draft_created', 'professional_risk_case', riskCase.id, { version: riskCase.version });
  return { ok: true, riskCase };
}

export function submitRiskCase(store, context, input = {}) {
  const riskCase = find(governance(store).riskCases, input.riskCaseId, 'PROFESSIONAL_RISK_CASE_NOT_FOUND');
  assertNoSensitiveData(riskCase);
  return submit(governance(store).riskCases, store, context, input.riskCaseId, input.version, 'PROFESSIONAL_RISK_CASE_NOT_FOUND', 'professional_risk_case:submitted', 'professional_risk_case', 'riskCase');
}

export function publishRiskCase(store, context, input = {}) {
  assertPublish(context);
  const riskCase = find(governance(store).riskCases, input.riskCaseId, 'PROFESSIONAL_RISK_CASE_NOT_FOUND');
  assertPublishable(riskCase, context, input.version);
  assertNoSensitiveData(riskCase);
  if (!riskCase.deidentificationAttested) throw coded('PROFESSIONAL_DEIDENTIFICATION_REQUIRED');
  publish(riskCase, context);
  audit(store, context, 'professional_risk_case:published', 'professional_risk_case', riskCase.id, { version: riskCase.version });
  return { ok: true, riskCase };
}

export function recordProfessionalFeedback(store, context, input = {}) {
  assertRead(context);
  const state = governance(store);
  const outcome = enumText(input.outcome, FEEDBACK_OUTCOMES, 'PROFESSIONAL_FEEDBACK_OUTCOME');
  const evidenceRef = clean(input.evidenceRef, 200);
  if (outcome === 'proven_wrong' && !evidenceRef) throw coded('PROFESSIONAL_FEEDBACK_EVIDENCE_REQUIRED');
  const feedback = {
    id: newId('professional_feedback'),
    organizationId: context.organizationId,
    resourceType: enumText(input.resourceType, ['knowledge_pack', 'annual_task', 'institution_sop', 'risk_case'], 'PROFESSIONAL_FEEDBACK_RESOURCE_TYPE'),
    resourceId: required(input.resourceId, 'PROFESSIONAL_FEEDBACK_RESOURCE_ID', 160),
    outcome,
    note: clean(input.note, 500),
    evidenceRef,
    automaticRuleChange: false,
    recordedBy: context.actorUserId,
    recordedAt: now()
  };
  state.feedback.unshift(feedback);
  audit(store, context, 'professional_feedback:recorded', 'professional_feedback', feedback.id, {
    resourceType: feedback.resourceType,
    resourceId: feedback.resourceId,
    outcome,
    automaticRuleChange: false
  });
  return { ok: true, feedback };
}

function buildQuality(store, state) {
  const counts = { adopted: 0, modified: 0, rejected: 0, provenWrong: 0 };
  for (const item of state.feedback) {
    if (item.outcome === 'proven_wrong') counts.provenWrong += 1;
    else if (Object.hasOwn(counts, item.outcome)) counts[item.outcome] += 1;
  }
  const knowledge = currentKnowledgeStats(store);
  const dataAvailable = state.feedback.length > 0 || knowledge.total > 0;
  return {
    dataAvailable,
    feedbackDataAvailable: state.feedback.length > 0,
    message: state.feedback.length ? '统计来自已保存的知识与人工反馈记录' : '暂无可统计的人工反馈',
    knowledge,
    feedbackCount: state.feedback.length,
    outcomes: counts,
    automaticRuleChanges: 0,
    serviceQuality: {
      dataAvailable: false,
      message: '当前配置库不保存客户正式账务或服务明细，服务质量请使用机构经营聚合数据。'
    }
  };
}

function currentKnowledgeStats(store) {
  const sources = Array.isArray(store.knowledgeSources) ? store.knowledgeSources : [];
  let current = 0;
  let expired = 0;
  let unpublished = 0;
  for (const source of sources) {
    const version = (store.knowledgeSourceVersions || []).find((item) => item.knowledgeVersionId === source.publishedVersionId);
    if (source.status !== 'published' || !version || version.status !== 'published') unpublished += 1;
    else if (version.expiresAt && new Date(version.expiresAt).getTime() < Date.now()) expired += 1;
    else if (version.effectiveFrom && new Date(version.effectiveFrom).getTime() > Date.now()) unpublished += 1;
    else current += 1;
  }
  return {
    total: sources.length,
    current,
    expired,
    unpublished,
    sourceCoverageBasisPoints: sources.length ? Math.round((current / sources.length) * 10_000) : 0
  };
}

function submit(records, store, context, id, version, missingCode, action, resourceType, resultKey) {
  assertEdit(context);
  const record = find(records, id, missingCode);
  assertVersion(record, version);
  if (record.status !== 'draft') throw coded('PROFESSIONAL_SUBMIT_NOT_ALLOWED');
  record.status = 'pending_review';
  record.version += 1;
  record.submittedBy = context.actorUserId;
  record.submittedAt = now();
  record.updatedAt = record.submittedAt;
  audit(store, context, action, resourceType, record.id, { version: record.version });
  return { ok: true, [resultKey]: record };
}

function publish(record, context) {
  record.status = 'published';
  record.version += 1;
  record.publishedBy = context.actorUserId;
  record.publishedAt = now();
  record.updatedAt = record.publishedAt;
}

function assertPublishable(record, context, version) {
  assertVersion(record, version);
  if (record.status !== 'pending_review') throw coded('PROFESSIONAL_PUBLISH_NOT_ALLOWED');
}

function assertUsableKnowledge(store, context, sourceId, asOf) {
  const source = (store.knowledgeSources || []).find((item) => item.knowledgeSourceId === sourceId);
  const version = source && (store.knowledgeSourceVersions || []).find((item) => item.knowledgeVersionId === source.publishedVersionId);
  const timestamp = asOf ? new Date(asOf).getTime() : Date.now();
  const validTime = Number.isFinite(timestamp);
  const usable = source
    && source.organizationId === context.organizationId
    && source.status === 'published'
    && version?.status === 'published'
    && validTime
    && (!version.effectiveFrom || new Date(version.effectiveFrom).getTime() <= timestamp)
    && (!version.expiresAt || new Date(version.expiresAt).getTime() >= timestamp);
  if (!usable) throw coded('PROFESSIONAL_KNOWLEDGE_NOT_USABLE');
  return { source, version };
}

function assertRequiredControls(value) {
  if (!value || Object.entries(REQUIRED_CONTROLS).some(([key, expected]) => value[key] !== expected)) {
    throw coded('PROFESSIONAL_MANDATORY_CONTROL_REQUIRED');
  }
}

function assertNoSensitiveData(value) {
  if (containsSensitive(value)) throw coded('PROFESSIONAL_SENSITIVE_DATA_FORBIDDEN');
}

function containsSensitive(value) {
  if (typeof value === 'string') return sensitiveValuePatterns.some((pattern) => pattern.test(value));
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => sensitiveKeyPattern.test(key) || containsSensitive(child));
}

function governance(store) {
  store.settings = store.settings && typeof store.settings === 'object' ? store.settings : {};
  const target = store.settings.professionalGovernance = store.settings.professionalGovernance && typeof store.settings.professionalGovernance === 'object'
    ? store.settings.professionalGovernance
    : {};
  target.industryKnowledgePacks = Array.isArray(target.industryKnowledgePacks) ? target.industryKnowledgePacks : [];
  target.annualTaskTemplates = Array.isArray(target.annualTaskTemplates) ? target.annualTaskTemplates : [];
  target.institutionSops = Array.isArray(target.institutionSops) ? target.institutionSops : [];
  target.riskCases = Array.isArray(target.riskCases) ? target.riskCases : [];
  target.feedback = Array.isArray(target.feedback) ? target.feedback : [];
  return target;
}

function annualSafeSteps(taskType) {
  const labels = {
    enterprise_income_tax_settlement: '汇算资料与申报草稿',
    annual_business_report: '工商年报资料与填报草稿',
    annual_closing: '年度结账资料与检查清单'
  };
  return ['生成年度计划', '收集并核对资料', `准备${labels[taskType]}`, '办理前确认', '人工授权办理', '上传并确认回执', '归档'];
}

function assertRead(context) {
  if (!hasPermission(context, PERMISSIONS.CONVERSATION_READ)
    && !hasPermission(context, PERMISSIONS.KNOWLEDGE_EDIT)
    && !hasPermission(context, PERMISSIONS.KNOWLEDGE_PUBLISH)) throw coded('PERMISSION_DENIED');
}

function assertEdit(context) {
  if (!hasPermission(context, PERMISSIONS.KNOWLEDGE_EDIT)) throw coded('PERMISSION_DENIED');
}

function assertPublish(context) {
  if (!hasPermission(context, PERMISSIONS.KNOWLEDGE_PUBLISH)) throw coded('PERMISSION_DENIED');
}

function audit(store, context, action, resourceType, resourceId, details = {}, result = 'success') {
  appendAuthorizationAudit(store, {
    context,
    action,
    resourceType,
    resourceId,
    result,
    details
  });
}

function replaceOrPrepend(records, current, next) {
  if (current) Object.assign(current, next);
  else records.unshift(next);
}

function findOptional(records, id, code) {
  if (!id) return null;
  return find(records, id, code);
}

function find(records, id, code) {
  const result = records.find((item) => item.id === String(id || ''));
  if (!result) throw coded(code);
  return result;
}

function assertEditable(record) {
  if (record && !['draft', 'deprecated'].includes(record.status)) throw coded('PROFESSIONAL_RECORD_NOT_EDITABLE');
}

function assertVersion(record, version) {
  if (!Number.isInteger(Number(version)) || Number(version) !== Number(record.version)) throw coded('PROFESSIONAL_VERSION_CONFLICT');
}

function sorted(values) {
  return [...values].sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
}

function dayList(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(/[\s,，、]+/);
  const days = [...new Set(values.map(Number).filter((item) => Number.isInteger(item) && item >= 1 && item <= 31))].sort((a, b) => a - b);
  if (!days.length || days.length > 12) throw coded('PROFESSIONAL_REMINDER_CADENCE_REQUIRED');
  return days;
}

function ids(value, maxItems) {
  const values = Array.isArray(value) ? value : String(value || '').split(/[\s,，、]+/);
  return [...new Set(values.map((item) => clean(item, 160)).filter(Boolean))].slice(0, maxItems);
}

function textList(value, maxItems, maxLength) {
  const values = Array.isArray(value) ? value : String(value || '').split(/[\n,，、]+/);
  return [...new Set(values.map((item) => clean(item, maxLength)).filter(Boolean))].slice(0, maxItems);
}

function enumText(value, allowed, field) {
  const result = required(value, field, 120);
  if (!allowed.includes(result)) throw coded(`INVALID_${field}`);
  return result;
}

function required(value, field, maxLength) {
  const result = clean(value, maxLength);
  if (!result) throw coded(`REQUIRED_${field}`);
  return result;
}

function clean(value, maxLength) {
  const result = String(value || '').trim();
  if (result.length > maxLength) throw coded('FIELD_TOO_LONG');
  return result;
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function now() {
  return new Date().toISOString();
}

function coded(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
