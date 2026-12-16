import crypto from 'node:crypto';

const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

export class BusinessInsightEngine {
  analyze(store, context, { businessObject = null } = {}) {
    ensureCollections(store);
    const objects = scoped(store.businessObjects, context);
    const tasks = scoped(store.taxTasks, context);
    const generated = [];
    if (businessObject) {
      generated.push(upsertInsight(store, context, insightForObject(businessObject)));
    }
    generated.push(upsertInsight(store, context, efficiencyInsight(objects, tasks)));
    const trend = invoiceTrendInsight(objects);
    if (trend) generated.push(upsertInsight(store, context, trend));
    return uniqueById(generated);
  }
}

export function listInsightsForContext(store, context) {
  return scoped(store.businessInsights, context);
}

export function buildEnterpriseInsightMetrics(store, context, referenceDate = new Date()) {
  const objects = scoped(store.businessObjects, context);
  const tasks = scoped(store.taxTasks, context);
  const monthObjects = objects.filter((item) => sameMonth(item.createdAt, referenceDate));
  const invoiceObjects = monthObjects.filter((item) => item.type === 'invoice');
  const taxObjects = monthObjects.filter((item) => item.type === 'tax_filing');
  const completedTax = taxObjects.filter((item) => ['approved', 'completed'].includes(item.status)).length;
  const completedObjects = monthObjects.filter((item) => ['approved', 'completed'].includes(item.status)).length;
  const riskObjects = monthObjects.filter((item) => item.type === 'risk');
  const pendingTasks = tasks.filter((item) => item.status !== 'done').length;
  return {
    monthInvoiceCount: invoiceObjects.length,
    monthTaxCompletionRate: taxObjects.length ? Math.round((completedTax / taxObjects.length) * 100) : 0,
    riskCount: riskObjects.length,
    aiTaskCount: monthObjects.length,
    pendingOperatorTaskCount: pendingTasks,
    aiCompletionRate: monthObjects.length
      ? Math.round((completedObjects / monthObjects.length) * 100)
      : 0,
    riskLevel: riskLevel(riskObjects),
    monthOverMonthInvoiceChange: periodChange(objects, 'invoice', referenceDate, 'month'),
    yearOverYearInvoiceChange: periodChange(objects, 'invoice', referenceDate, 'year'),
    trends: {
      invoice: dailySeries(objects, 'invoice', referenceDate),
      tax: dailySeries(objects, 'tax_filing', referenceDate),
      risk: dailySeries(objects, 'risk', referenceDate)
    }
  };
}

function insightForObject(object) {
  const labels = {
    invoice: ['开票需求已进入运营流程', 'AI 已识别开票事项并生成可追踪结果，当前仍需运营人员核对开票资料。', ['补充完整开票资料', '等待运营审核后再执行']],
    tax_filing: ['申报事项已建立跟踪', '申报结果已生成，但申报口径、所属期和税种仍需运营人员复核。', ['确认申报所属期', '核对税种和资料完整性']],
    bookkeeping: ['做账资料已进入整理流程', 'AI 已生成做账结果对象，运营人员将核对流水、票据和凭证资料。', ['补充缺失票据', '核对银行流水完整性']],
    customer_acceptance: ['客户承接事项已建立', '承接范围、责任分配与交接资料已进入可追踪的服务流程。', ['核对委托范围', '完成交接清单确认']],
    monthly_service: ['月度服务事项已建立', '本期服务计划、资料清单和提醒记录已进入运营跟踪。', ['确认所属期', '核对资料完整性']],
    employee_transfer: ['责任转移事项已建立', '当前与未来责任、权限回收和接收确认已进入受控跟踪。', ['核对待转移任务', '确认权限回收记录']],
    customer_pause: ['客户暂停或终止事项已建立', '未结事项、资料移交和归档证据已进入受控服务流程。', ['盘点未结事项', '确认移交与归档记录']],
    risk: ['检测到需要人工复核的风险事项', '该结果是 AI 风险提示，不是正式财税结论，必须由财税运营人员复核。', ['优先完成风险复核', '保存复核依据和处理记录']]
  };
  const [title, explanation, suggestedActions] = labels[object.type] || labels.risk;
  return {
    key: `object:${object.id}`,
    type: object.type === 'risk' ? 'risk' : 'efficiency',
    title,
    explanation,
    severity: object.type === 'risk' ? riskSeverity(object) : 'low',
    suggestedActions,
    relatedBusinessObjects: [object.id]
  };
}

function efficiencyInsight(objects, tasks) {
  const finished = objects.filter((item) => ['approved', 'completed'].includes(item.status)).length;
  const rate = objects.length ? Math.round((finished / objects.length) * 100) : 0;
  const pending = tasks.filter((item) => item.status !== 'done').length;
  return {
    key: 'efficiency:current',
    type: 'efficiency',
    title: `AI 业务处理完成率 ${rate}%`,
    explanation: objects.length
      ? `平台内共有 ${objects.length} 个业务结果，${finished} 个已通过审核或完成，运营待处理任务 ${pending} 个。`
      : '当前尚无可分析的业务结果。',
    severity: pending > 5 ? 'medium' : 'low',
    suggestedActions: pending ? ['优先处理最早创建的运营任务'] : ['保持当前审核节奏'],
    relatedBusinessObjects: objects.slice(0, 20).map((item) => item.id)
  };
}

function invoiceTrendInsight(objects) {
  const change = periodChange(objects, 'invoice', new Date(), 'month');
  if (change === null) return null;
  return {
    key: 'trend:invoice:month',
    type: 'trend',
    title: `本月开票业务量${change >= 0 ? '上升' : '下降'} ${Math.abs(change)}%`,
    explanation: '该趋势基于帐灵平台内开票结果数量计算，不代表税控系统真实开票金额。',
    severity: change < -10 ? 'medium' : 'low',
    suggestedActions: change < -10
      ? ['核对客户开票需求是否遗漏', '优先处理待审核开票任务']
      : ['持续关注开票任务完成情况'],
    relatedBusinessObjects: objects.filter((item) => item.type === 'invoice').slice(0, 20).map((item) => item.id)
  };
}

function upsertInsight(store, context, draft) {
  const existing = store.businessInsights.find((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === context.enterpriseId
      && item.insightKey === draft.key;
  });
  const timestamp = now();
  if (existing) {
    Object.assign(existing, {
      type: draft.type,
      title: draft.title,
      explanation: draft.explanation,
      severity: draft.severity,
      suggestedActions: draft.suggestedActions,
      relatedBusinessObjects: draft.relatedBusinessObjects,
      createdAt: timestamp
    });
    return existing;
  }
  const insight = {
    id: newId('business_insight'),
    organizationId: context.organizationId,
    enterpriseId: context.enterpriseId,
    insightKey: draft.key,
    type: draft.type,
    title: draft.title,
    explanation: draft.explanation,
    severity: draft.severity,
    suggestedActions: draft.suggestedActions,
    relatedBusinessObjects: draft.relatedBusinessObjects,
    createdAt: timestamp
  };
  store.businessInsights.unshift(insight);
  return insight;
}

function dailySeries(objects, type, referenceDate) {
  const year = referenceDate.getUTCFullYear();
  const month = referenceDate.getUTCMonth();
  const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const counts = new Map();
  for (const item of objects.filter((entry) => entry.type === type && sameMonth(entry.createdAt, referenceDate))) {
    const day = new Date(item.createdAt).getUTCDate();
    counts.set(day, (counts.get(day) || 0) + 1);
  }
  return Array.from({ length: days }, (_, index) => ({
    label: String(index + 1),
    value: counts.get(index + 1) || 0
  }));
}

function periodChange(objects, type, referenceDate, mode) {
  const current = objects.filter((item) => item.type === type && inPeriod(item.createdAt, referenceDate, mode, 0)).length;
  const previous = objects.filter((item) => item.type === type && inPeriod(item.createdAt, referenceDate, mode, -1)).length;
  if (!previous) return null;
  return Math.round(((current - previous) / previous) * 100);
}

function inPeriod(value, referenceDate, mode, offset) {
  const date = new Date(value);
  if (mode === 'year') {
    return date.getUTCFullYear() === referenceDate.getUTCFullYear() + offset
      && date.getUTCMonth() === referenceDate.getUTCMonth();
  }
  const target = new Date(Date.UTC(referenceDate.getUTCFullYear(), referenceDate.getUTCMonth() + offset, 1));
  return date.getUTCFullYear() === target.getUTCFullYear() && date.getUTCMonth() === target.getUTCMonth();
}

function sameMonth(value, referenceDate) {
  return inPeriod(value, referenceDate, 'month', 0);
}

function riskLevel(riskObjects) {
  if (riskObjects.some((item) => item.payload?.riskLevel === 'high')) return 'high';
  if (riskObjects.length) return 'medium';
  return 'low';
}

function riskSeverity(object) {
  return object.payload?.riskLevel === 'high' ? 'high' : 'medium';
}

function scoped(items = [], context) {
  return items.filter((item) => item.organizationId === context.organizationId
    && context.allowedEnterpriseIds.includes(item.enterpriseId));
}

function ensureCollections(store) {
  store.businessInsights = Array.isArray(store.businessInsights) ? store.businessInsights : [];
}

function uniqueById(items) {
  return [...new Map(items.map((item) => [item.id, item])).values()];
}
