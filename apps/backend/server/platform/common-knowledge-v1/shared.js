const DEFAULT_REGIONS = Object.freeze(['全国']);
const DEFAULT_INDUSTRIES = Object.freeze(['通用']);
const DEFAULT_ENTERPRISE_TYPES = Object.freeze(['通用']);
const DEFAULT_ACCOUNTING_FRAMEWORKS = Object.freeze(['通用']);

function freezeList(value, fallback = []) {
  const list = Array.isArray(value) && value.length > 0 ? value : fallback;
  return Object.freeze(list.map((item) => String(item).trim()).filter(Boolean));
}

function requiredText(value, field, topicCode) {
  const normalized = String(value || '').trim();
  if (!normalized) {
    throw new Error(`T79_KNOWLEDGE_${field.toUpperCase()}_REQUIRED:${topicCode || 'unknown'}`);
  }
  return normalized;
}

function normalizeSourceType(value) {
  return {
    official_accounting_standard: 'professional_standard',
    official_tax_policy: 'official_guidance',
    official_tax_announcement: 'official_guidance'
  }[value] || value;
}

function labeledSentence(label, value) {
  const normalized = String(value || '').trim();
  const terminal = /[。！？；]$/u.test(normalized) ? '' : '。';
  return `${label}：${normalized}${terminal}`;
}

function normalizeEntry(config, entry) {
  const topicCode = requiredText(entry.topicCode, 'topic_code');
  const domain = requiredText(config.domain, 'domain', topicCode);
  const source = {
    ...(config.defaultSource || {}),
    ...(entry.sourceDetails || {}),
    ...Object.fromEntries(
      ['source', 'sourceTitle', 'sourceType', 'sourceUri', 'sourceLocator', 'effectiveFrom']
        .filter((field) => entry[field] !== undefined)
        .map((field) => [field, entry[field]])
    )
  };
  const requiredMaterials = freezeList(entry.requiredMaterials);
  const allowedOutputs = freezeList(entry.allowedOutputs, [
    '资料缺口清单',
    '引用来源的判断草稿',
    '待人工确认事项'
  ]);
  const prohibitedActions = freezeList(entry.prohibitedActions, [
    '把推测当作客户事实',
    '代替责任人员作最终专业结论',
    '未经授权执行正式财税动作'
  ]);
  const humanConfirmationScenarios = freezeList(entry.humanConfirmationScenarios);
  const questionPatterns = freezeList(entry.questionPatterns);
  const scope = requiredText(entry.scope, 'scope', topicCode);
  const guidance = requiredText(entry.guidance, 'guidance', topicCode);

  return Object.freeze({
    seedKey: `t79-v1:${domain}:${topicCode}`,
    topicCode,
    domain,
    title: requiredText(entry.title, 'title', topicCode),
    summary: requiredText(entry.summary, 'summary', topicCode),
    answer: [
      labeledSentence('适用场景', scope),
      labeledSentence('判断要点', guidance),
      labeledSentence('必核资料', requiredMaterials.join('、')),
      labeledSentence('允许输出', allowedOutputs.join('、')),
      labeledSentence('禁止事项', prohibitedActions.join('、')),
      labeledSentence('人工确认', humanConfirmationScenarios.join('；')),
      '资料不足、来源冲突或适用条件不明时，只能列出缺口、引用依据并转交责任人员，不得把推测写成事实。'
    ].join(''),
    source: requiredText(source.source, 'source', topicCode),
    sourceTitle: requiredText(source.sourceTitle || source.source, 'source_title', topicCode),
    sourceType: requiredText(normalizeSourceType(source.sourceType), 'source_type', topicCode),
    sourceUri: requiredText(source.sourceUri, 'source_uri', topicCode),
    sourceLocator: requiredText(source.sourceLocator, 'source_locator', topicCode),
    category: requiredText(entry.category || config.category, 'category', topicCode),
    knowledgeType: String(entry.knowledgeType || 'business_rule'),
    questionPatterns,
    keywords: freezeList(entry.keywords),
    requiredMaterials,
    allowedOutputs,
    prohibitedActions,
    regions: freezeList(entry.regions, DEFAULT_REGIONS),
    taxTypes: freezeList(entry.taxTypes, config.defaultTaxTypes || ['通用']),
    industries: freezeList(entry.industries, DEFAULT_INDUSTRIES),
    enterpriseTypes: freezeList(entry.enterpriseTypes, DEFAULT_ENTERPRISE_TYPES),
    accountingFrameworks: freezeList(entry.accountingFrameworks, DEFAULT_ACCOUNTING_FRAMEWORKS),
    effectiveFrom: requiredText(
      entry.effectiveFrom || source.effectiveFrom || '2026-07-30T00:00:00.000Z',
      'effective_from',
      topicCode
    ),
    expiresAt: entry.expiresAt || null,
    allowedCapabilityIds: freezeList(entry.capabilities, config.defaultCapabilities || []),
    humanConfirmationRequired: true,
    humanConfirmationScenarios,
    riskLevel: String(entry.riskLevel || config.defaultRiskLevel || 'medium'),
    responsibleRole: String(entry.responsibleRole || config.defaultResponsibleRole || '主办会计'),
    handoffRole: String(entry.handoffRole || config.defaultHandoffRole || '财税主管'),
    sourceStatus: String(entry.sourceStatus || 'current_pending_human_verification'),
    sourceCheckedAt: String(entry.sourceCheckedAt || '2026-07-30T00:00:00.000Z'),
    reviewDueAt: String(entry.reviewDueAt || '2026-10-31T00:00:00.000Z'),
    requiresProfessionalReview: true,
    requiresIndependentReview: true,
    conflictPriority: String(entry.conflictPriority || '现行中央规则优先；地区规则仅在明确适用地区时覆盖；机构制度不得突破安全边界'),
    missingFactResponse: String(
      entry.missingFactResponse || '列出缺失资料和影响，保持任务待补充或转人工，不生成最终结论。'
    ),
    changeSummary: String(entry.changeSummary || 'T79 详细知识包首版草稿，待专业审核与独立复核。')
  });
}

export function defineKnowledgeEntries(config) {
  const entries = Array.isArray(config?.entries) ? config.entries : [];
  return Object.freeze(entries.map((entry) => normalizeEntry(config, entry)));
}
