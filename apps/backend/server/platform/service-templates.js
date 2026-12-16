import crypto from 'node:crypto';

const STANDARD_OBJECTIVE_VERSION = 'service-objective-v2';

const STANDARD_SERVICE_TEMPLATES = Object.freeze([
  standard('customer-agent', '新客户承接', 'customer',
    '完成客户基本情况了解、服务范围确认和承接风险提示，需要决定时交由机构负责人确认。',
    ['客户提出服务需求'], ['了解客户情况', '选择服务内容', '提示承接风险', '负责人确认是否承接'], ['客户情况摘要', '建议服务清单', '风险提示']),
  standard('contract-onboarding', '合同签订与建档', 'customer_maintenance',
    '完成服务项目、价格、期限和双方约定的整理，生成待确认合同并建立客户档案。',
    ['客户确认合作意向'], ['选择服务项目', '确认价格与期限', '生成合同草稿', '双方确认', '建立客户档案'], ['合同草稿', '客户档案', '服务清单']),
  standard('opening-handover', '初次交接与建账', 'bookkeeping',
    '完成初次资料清点、期初数据核对和建账准备，差异事项由负责人确认。',
    ['合同生效并开始交接'], ['生成交接清单', '清点资料', '核对期初数据', '登记未完事项', '负责人确认'], ['交接清单', '期初核对结果', '未完事项']),
  standard('material-collection', '月度资料归集', 'customer',
    '按约定收集当期资料，自动检查缺失内容并提醒客户补充。',
    ['进入当期资料收集期'], ['发送资料清单', '接收客户资料', '检查完整性', '提醒补充', '确认收齐'], ['资料清单', '缺失资料提示', '交接记录']),
  standard('invoice-agent', '发票申请与开具', 'invoice',
    '完成开票资料核对和开票草稿准备，正式开票前必须由授权人员确认。',
    ['客户提交开票申请'], ['核对交易资料', '检查开票信息', '生成开票草稿', '授权人员确认', '记录开票结果'], ['开票资料清单', '开票草稿', '办理结果']),
  standard('document-flow', '票据与流水整理', 'bookkeeping',
    '完成发票、票据和银行流水归集匹配，无法判断的内容进入待处理清单。',
    ['当期资料已上传'], ['归集票据与流水', '自动匹配', '识别重复和缺失', '整理异常事项', '负责人确认'], ['票据清单', '流水匹配结果', '异常事项']),
  standard('bookkeeping-agent', '月度记账与结账', 'bookkeeping',
    '完成凭证草稿、账务核对和结账准备，正式入账和结账前由授权人员确认。',
    ['当期资料已收齐'], ['生成凭证草稿', '核对往来与余额', '完成计提结转', '复核差异', '授权确认入账与结账'], ['凭证草稿', '核对结果', '财务报表草稿']),
  standard('vat-filing', '增值税及附加申报', 'tax',
    '完成增值税及附加税费申报资料准备和差异检查，正式申报前由授权人员确认。',
    ['进入申报期'], ['准备申报资料', '核对账税数据', '生成申报草稿', '检查差异', '授权确认申报'], ['申报草稿', '差异说明', '风险提示']),
  standard('individual-tax-filing', '个人所得税申报', 'tax',
    '完成人员与收入资料核对并生成个人所得税申报草稿，正式申报前由授权人员确认。',
    ['进入个人所得税申报期'], ['核对人员信息', '核对收入扣除', '生成申报草稿', '检查异常', '授权确认申报'], ['人员核对结果', '申报草稿', '异常提示']),
  standard('income-tax-prepayment', '企业所得税预缴', 'tax',
    '完成企业所得税预缴数据准备、账税差异说明和申报草稿，正式申报前由授权人员确认。',
    ['进入企业所得税预缴期'], ['准备财务数据', '核对优惠条件', '计算预缴草稿', '说明差异', '授权确认申报'], ['预缴草稿', '差异说明', '资料清单']),
  standard('tax-payment-receipt', '税费缴纳与回执', 'tax',
    '核对应缴信息并准备缴款，正式扣款前由客户或机构授权人员确认，完成后保存回执。',
    ['申报结果已确认'], ['核对应缴金额', '提示账户准备', '取得缴款授权', '执行缴款', '保存结果回执'], ['应缴清单', '授权记录', '缴款回执']),
  standard('monthly-report', '月度财税报告', 'customer_maintenance',
    '汇总当期工作、异常事项和下期安排，形成客户可读的月度服务报告。',
    ['当期主要工作完成'], ['汇总办理结果', '整理异常事项', '生成服务报告', '负责人确认', '发送客户'], ['月度服务报告', '客户待办', '下期计划']),
  standard('risk-agent', '财税风险检查', 'risk',
    '汇总账税差异、异常证据和处理建议，不自动替代机构人员作出重大风险结论。',
    ['发现异常或进入定期检查'], ['收集风险信号', '核对依据', '划分风险等级', '生成处理建议', '负责人确认'], ['风险清单', '证据摘要', '处理建议']),
  standard('annual-filing', '年度汇算与年报', 'tax',
    '完成年度资料归集、差异检查和申报草稿，正式提交前由授权人员确认。',
    ['进入年度办理期'], ['归集年度资料', '核对账税差异', '生成年度草稿', '复核风险事项', '授权确认提交'], ['年度资料清单', '申报草稿', '差异说明']),
  standard('archive-handover', '会计档案归档与移交', 'bookkeeping',
    '完成会计资料整理、清册生成和交接确认，保证档案可查和交接有据。',
    ['当期或年度服务完成'], ['整理会计资料', '生成档案清册', '检查完整性', '双方确认交接', '保存交接记录'], ['档案清册', '交接记录', '缺失说明']),
  standard('service-termination', '服务变更与终止交接', 'customer_maintenance',
    '完成服务变化确认、未完事项清点和资料交接，避免遗漏后续办理事项。',
    ['客户提出变更或终止'], ['确认变化内容', '清点未完事项', '核对账税状态', '准备交接资料', '双方确认完成'], ['变更确认', '未完事项', '交接清单'])
]);

const STANDARD_BY_ID = new Map(STANDARD_SERVICE_TEMPLATES.map((item) => [item.id, item]));

export function listPlatformServiceTemplates(store, context) {
  audit(store, context, 'platform:service_templates:list', 'service_template', null);
  const saved = templateMap(store);
  const standardTemplates = STANDARD_SERVICE_TEMPLATES.map((definition) => normalize(definition, saved[definition.id]));
  const customTemplates = Object.values(saved)
    .filter((item) => item?.custom === true && !STANDARD_BY_ID.has(item.id))
    .map((item) => normalize(customDefinition(store, item), item));
  return { ok: true, templates: [...standardTemplates, ...customTemplates] };
}

export function createPlatformServiceTemplate(store, context, payload = {}) {
  const base = requireDefinition(store, payload.baseTemplateId);
  const name = requiredText(payload.name, 'SERVICE_TEMPLATE_NAME_REQUIRED', 80);
  const id = `service-template-${crypto.randomUUID()}`;
  const template = normalize(base, {
    ...payload.template,
    id,
    name,
    custom: true,
    baseTemplateId: base.id,
    status: 'draft',
    draftVersion: 1,
    createdAt: now(),
    createdBy: context.actorUserId,
    updatedAt: now(),
    updatedBy: context.actorUserId
  });
  templateMap(store, true)[id] = template;
  audit(store, context, 'platform:service_template:created', 'service_template', id, { baseTemplateId: base.id });
  return { ok: true, template };
}

export function importPlatformServiceTemplates(store, context, payload = {}) {
  if (!Array.isArray(payload.items) || !payload.items.length || payload.items.length > 50) {
    throw coded('SERVICE_TEMPLATE_IMPORT_INVALID');
  }
  const created = payload.items.map((item) => createPlatformServiceTemplate(store, context, item).template);
  audit(store, context, 'platform:service_templates:imported', 'service_template', null, { count: created.length });
  return { ok: true, created, createdCount: created.length };
}

export function savePlatformServiceTemplateDraft(store, context, payload = {}) {
  const definition = requireDefinition(store, payload.templateId);
  const current = templateMap(store)[definition.id];
  const template = normalize(definition, {
    ...current,
    ...payload.template,
    id: definition.id,
    name: current?.custom ? current.name : definition.name,
    custom: current?.custom === true,
    baseTemplateId: current?.baseTemplateId || null,
    status: 'draft',
    previousPublished: current?.status === 'published'
      ? { ...current, previousPublished: null }
      : current?.previousPublished || null,
    draftVersion: Number(current?.draftVersion || 0) + 1,
    updatedAt: now(),
    updatedBy: context.actorUserId
  });
  templateMap(store, true)[definition.id] = template;
  audit(store, context, 'platform:service_template:draft_saved', 'service_template', definition.id, {
    draftVersion: template.draftVersion
  });
  return { ok: true, template };
}

export function validatePlatformServiceTemplate(store, context, payload = {}) {
  const definition = requireDefinition(store, payload.templateId);
  const template = normalize(definition, { ...templateMap(store)[definition.id], ...payload.template });
  const issues = validationIssues(template);
  audit(store, context, 'platform:service_template:validated', 'service_template', definition.id, {
    ok: issues.length === 0,
    issueCount: issues.length
  });
  return { ok: issues.length === 0, template, issues };
}

export function testPlatformServiceTemplate(store, context, payload = {}) {
  const checked = validatePlatformServiceTemplate(store, context, payload);
  if (!checked.ok) return { ...checked, productionCall: false };
  const result = {
    status: '待确认',
    summary: `${checked.template.name}已完成检查`,
    nextStep: '只生成任务草稿，不发起对外操作。',
    productionCall: false
  };
  audit(store, context, 'platform:service_template:test_run', 'service_template', checked.template.id, {
    productionCall: false
  });
  return { ok: true, template: checked.template, result, productionCall: false };
}

export function publishPlatformServiceTemplate(store, context, payload = {}) {
  const checked = validatePlatformServiceTemplate(store, context, payload);
  if (!checked.ok) return checked;
  const current = templateMap(store)[checked.template.id];
  const published = {
    ...checked.template,
    status: 'published',
    publishedVersion: Number(current?.publishedVersion || 0) + 1,
    publishedAt: now(),
    publishedBy: context.actorUserId,
    previousPublished: current?.status === 'published'
      ? { ...current, previousPublished: null }
      : current?.previousPublished || null
  };
  templateMap(store, true)[published.id] = published;
  audit(store, context, 'platform:service_template:published', 'service_template', published.id, {
    publishedVersion: published.publishedVersion,
    humanReviewRequired: true
  });
  return { ok: true, template: published };
}

export function rollbackPlatformServiceTemplate(store, context, payload = {}) {
  const definition = requireDefinition(store, payload.templateId);
  const current = templateMap(store)[definition.id];
  if (!current?.previousPublished) {
    return { ok: false, error: 'NO_PREVIOUS_VERSION', message: '暂无可恢复的已发布内容' };
  }
  const restored = {
    ...current.previousPublished,
    status: 'published',
    rolledBackAt: now(),
    rolledBackBy: context.actorUserId,
    previousPublished: { ...current, previousPublished: null }
  };
  templateMap(store, true)[definition.id] = restored;
  audit(store, context, 'platform:service_template:rolled_back', 'service_template', definition.id, {
    publishedVersion: restored.publishedVersion
  });
  return { ok: true, template: restored };
}

function standard(id, name, serviceType, objective, triggerConditions, steps, outputRequirements) {
  return Object.freeze({
    id,
    name,
    serviceType,
    objective,
    objectiveVersion: STANDARD_OBJECTIVE_VERSION,
    triggerConditions: Object.freeze(triggerConditions),
    steps: Object.freeze(steps),
    reviewRules: Object.freeze(['影响客户的正式执行动作必须由负责人确认。']),
    outputRequirements: Object.freeze(outputRequirements),
    fallbackPolicy: '资料不足、判断不确定或外部服务不可用时，保留当前进度并转人工处理。',
    humanReviewRequired: true,
    status: 'draft'
  });
}

function normalize(definition, value = {}) {
  return {
    ...definition,
    ...value,
    id: String(value.id || definition.id),
    name: value.custom ? requiredText(value.name, 'SERVICE_TEMPLATE_NAME_REQUIRED', 80) : definition.name,
    serviceType: definition.serviceType,
    objective: definition.objective,
    objectiveVersion: definition.objectiveVersion,
    triggerConditions: lines(value.triggerConditions || definition.triggerConditions),
    steps: lines(value.steps || definition.steps),
    reviewRules: lines(value.reviewRules || definition.reviewRules),
    outputRequirements: lines(value.outputRequirements || definition.outputRequirements),
    fallbackPolicy: text(value.fallbackPolicy || definition.fallbackPolicy, 500),
    humanReviewRequired: true,
    custom: value.custom === true,
    status: value.status || 'draft'
  };
}

function customDefinition(store, current) {
  const base = STANDARD_BY_ID.get(current.baseTemplateId);
  if (!base) throw coded('PLATFORM_SERVICE_TEMPLATE_NOT_FOUND');
  return { ...base, id: current.id, name: current.name };
}

function requireDefinition(store, id) {
  const key = String(id || '');
  const standardDefinition = STANDARD_BY_ID.get(key);
  if (standardDefinition) return standardDefinition;
  const current = templateMap(store)[key];
  if (current?.custom === true) return customDefinition(store, current);
  throw coded('PLATFORM_SERVICE_TEMPLATE_NOT_FOUND');
}

function validationIssues(template) {
  const issues = [];
  if (!template.objective) issues.push('缺少服务目标');
  if (!template.triggerConditions.length) issues.push('至少选择一个适用条件');
  if (template.steps.length < 3) issues.push('办理步骤至少三步');
  if (!template.reviewRules.length) issues.push('必须保留执行前确认');
  if (!template.humanReviewRequired) issues.push('执行前确认不可关闭');
  return issues;
}

function templateMap(store, create = false) {
  store.settings = store.settings && typeof store.settings === 'object' ? store.settings : {};
  store.settings.platformOps = store.settings.platformOps && typeof store.settings.platformOps === 'object'
    ? store.settings.platformOps
    : {};
  if (create && !store.settings.platformOps.serviceTemplates) store.settings.platformOps.serviceTemplates = {};
  return store.settings.platformOps.serviceTemplates || {};
}

function lines(value) {
  const source = Array.isArray(value) ? value : String(value || '').split(/\r?\n|，|,/);
  return source.map((item) => text(item, 300)).filter(Boolean).slice(0, 30);
}

function requiredText(value, code, max) {
  const result = text(value, max);
  if (!result) throw coded(code);
  return result;
}

function text(value, max) {
  const result = String(value || '').trim();
  if (result.length > max) throw coded('FIELD_TOO_LONG');
  return result;
}

function audit(store, context, action, resourceType, resourceId, details = {}) {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.auditLogs.unshift({
    id: `audit_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    actorUserId: context.actorUserId,
    sessionId: context.sessionId || null,
    action,
    resourceType,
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
