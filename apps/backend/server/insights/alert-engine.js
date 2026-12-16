import crypto from 'node:crypto';

const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

export class AlertEngine {
  evaluate(store, context, { businessObject = null, referenceDate = new Date() } = {}) {
    ensureCollections(store);
    const objects = scoped(store.businessObjects, context);
    const tasks = scoped(store.taxTasks, context);
    const drafts = [];
    const invoiceChange = monthOverMonth(objects, 'invoice', referenceDate);
    if (invoiceChange !== null && invoiceChange < -10) {
      drafts.push({
        ruleCode: 'INVOICE_MONTH_OVER_MONTH_DROP',
        level: 'warning',
        title: '开票业务量环比下降',
        message: `帐灵平台内开票结果数量环比下降 ${Math.abs(invoiceChange)}%，请核对需求是否遗漏。`,
        sourceType: 'business_trend',
        relatedId: context.enterpriseId
      });
    }
    for (const object of objects.filter((item) => {
      return item.type === 'tax_filing'
        && !['approved', 'completed'].includes(item.status)
        && ageHours(item.createdAt, referenceDate) > 72;
    })) {
      drafts.push({
        ruleCode: 'TAX_FILING_DELAYED',
        level: 'critical',
        title: '申报事项延迟超过 3 天',
        message: '申报结果仍未完成运营审核，请立即核对所属期和申报资料。',
        sourceType: 'business_object',
        relatedId: object.id
      });
    }
    for (const object of objects.filter((item) => item.type === 'risk' && item.payload?.riskLevel === 'high')) {
      drafts.push({
        ruleCode: 'HIGH_RISK_REVIEW_REQUIRED',
        level: 'critical',
        title: '高风险事项需要人工复核',
        message: 'AI 检测到高风险信号。该提示不是正式结论，必须由财税运营人员复核。',
        sourceType: 'business_object',
        relatedId: object.id
      });
    }
    for (const task of tasks.filter((item) => item.status !== 'done' && ageHours(item.createdAt, referenceDate) > 24)) {
      drafts.push({
        ruleCode: 'OPERATOR_TASK_BACKLOG',
        level: 'warning',
        title: '运营任务积压超过 24 小时',
        message: '该任务尚未完成处理，请运营人员确认资料和下一步动作。',
        sourceType: 'tax_task',
        relatedId: task.id
      });
    }
    if (businessObject?.type === 'risk' && businessObject.payload?.riskLevel === 'high'
      && !drafts.some((item) => item.relatedId === businessObject.id)) {
      drafts.push({
        ruleCode: 'HIGH_RISK_REVIEW_REQUIRED',
        level: 'critical',
        title: '高风险事项需要人工复核',
        message: 'AI 检测到高风险信号。该提示不是正式结论，必须由财税运营人员复核。',
        sourceType: 'business_object',
        relatedId: businessObject.id
      });
    }
    return drafts.map((draft) => upsertAlert(store, context, draft));
  }
}

export function listBusinessAlertsForContext(store, context) {
  return scoped(store.businessAlerts, context);
}

export function transitionBusinessAlert(store, context, payload) {
  ensureCollections(store);
  const alert = store.businessAlerts.find((item) => item.id === payload.alertId
    && item.organizationId === context.organizationId
    && context.allowedEnterpriseIds.includes(item.enterpriseId));
  if (!alert) throw codedError('BUSINESS_ALERT_NOT_FOUND');
  if (!['acknowledged', 'closed'].includes(payload.action)) throw codedError('BUSINESS_ALERT_ACTION_INVALID');
  alert.status = payload.action;
  alert.updatedAt = now();
  alert.handledBy = context.actorUserId;
  return { ok: true, alert };
}

function upsertAlert(store, context, draft) {
  const existing = store.businessAlerts.find((item) => item.organizationId === context.organizationId
    && item.enterpriseId === context.enterpriseId
    && item.ruleCode === draft.ruleCode
    && item.relatedId === draft.relatedId
    && item.status !== 'closed');
  if (existing) {
    existing.level = draft.level;
    existing.title = draft.title;
    existing.message = draft.message;
    existing.updatedAt = now();
    return existing;
  }
  const alert = {
    id: newId('business_alert'),
    organizationId: context.organizationId,
    enterpriseId: context.enterpriseId,
    ruleCode: draft.ruleCode,
    level: draft.level,
    title: draft.title,
    message: draft.message,
    sourceType: draft.sourceType,
    relatedId: draft.relatedId,
    status: 'open',
    handledBy: null,
    createdAt: now(),
    updatedAt: now()
  };
  store.businessAlerts.unshift(alert);
  return alert;
}

function monthOverMonth(objects, type, referenceDate) {
  const current = countMonth(objects, type, referenceDate, 0);
  const previous = countMonth(objects, type, referenceDate, -1);
  if (!previous) return null;
  return Math.round(((current - previous) / previous) * 100);
}

function countMonth(objects, type, referenceDate, offset) {
  const target = new Date(Date.UTC(referenceDate.getUTCFullYear(), referenceDate.getUTCMonth() + offset, 1));
  return objects.filter((item) => {
    const date = new Date(item.createdAt);
    return item.type === type
      && date.getUTCFullYear() === target.getUTCFullYear()
      && date.getUTCMonth() === target.getUTCMonth();
  }).length;
}

function ageHours(value, referenceDate) {
  return (referenceDate.getTime() - new Date(value).getTime()) / 3600000;
}

function scoped(items = [], context) {
  return items.filter((item) => item.organizationId === context.organizationId
    && context.allowedEnterpriseIds.includes(item.enterpriseId));
}

function ensureCollections(store) {
  store.businessAlerts = Array.isArray(store.businessAlerts) ? store.businessAlerts : [];
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
