import crypto from 'node:crypto';
import { PERMISSIONS } from '../db/statuses.js';
import {
  appendAuthorizationAudit,
  canAccessEnterprise,
  hasPermission
} from '../security/access-context.js';
import { createOcrProvider } from '../providers/ocr-provider.js';
import { buildManualHandoffAuditDetails } from '../manual-handoff/audit.js';
import { recordProviderInvocations } from '../billing/credits.js';

const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

export function createBookkeepingDocument(store, context, payload) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.BOOKKEEPING_CREATE);
  const enterpriseId = payload.enterpriseId || context.enterpriseId;
  assertScope(store, context, enterpriseId);
  const attachment = payload.attachment || {};
  const attachmentId = requiredText(payload.attachmentId || attachment.id, 'ATTACHMENT_ID', 160);
  const duplicate = store.bookkeepingDocuments.find((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === enterpriseId
      && item.attachmentId === attachmentId;
  });
  if (duplicate) return { ok: true, duplicate: true, document: duplicate };
  const timestamp = now();
  const document = {
    id: newId('bookkeeping_document'),
    organizationId: context.organizationId,
    enterpriseId,
    sessionId: payload.sessionId || context.sessionId || null,
    attachmentId,
    fileName: cleanText(payload.fileName || attachment.name || '未命名票据', 160),
    mimeType: cleanText(payload.mimeType || attachment.mimeType || '', 120),
    documentType: normalizeDocumentType(payload.documentType || payload.uploadType || payload.materialType),
    status: 'uploaded',
    ocrResultId: null,
    voucherDraftId: null,
    createdBy: context.actorUserId,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  store.bookkeepingDocuments.unshift(document);
  appendAudit(store, context, document, 'bookkeeping_document', 'bookkeeping:document_uploaded');
  return { ok: true, duplicate: false, document };
}

export async function runBookkeepingOcr(store, context, payload, {
  ocrProvider,
  attachmentContentResolver,
  env = process.env
} = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.BOOKKEEPING_OCR_RUN);
  const document = findScopedDocument(store, context, payload.documentId);
  const existing = document.ocrResultId
    ? store.bookkeepingOcrResults.find((item) => item.id === document.ocrResultId)
    : null;
  if (existing && payload.force !== true) {
    const voucher = store.voucherDrafts.find((item) => item.id === document.voucherDraftId) || null;
    return { ok: true, duplicate: true, document, ocrResult: existing, voucherDraft: voucher };
  }
  document.status = 'ocr_processing';
  document.updatedAt = now();
  const provider = ocrProvider || createOcrProvider({
    env,
    localRecognizer: async () => localOcr(document, payload)
  });
  const providerStatus = typeof provider.status === 'function' ? provider.status() : null;
  const taskId = String(payload.taskId || '').trim();
  if (providerStatus?.configured && providerStatus.simulation !== true) {
    assertProviderTask(store, context, document, taskId);
  }
  const contentBase64 = await resolveOcrContent(store, document, payload, attachmentContentResolver);
  const providerResult = await provider.recognize({
    taskId,
    documentId: document.id,
    organizationId: document.organizationId,
    enterpriseId: document.enterpriseId,
    attachmentId: document.attachmentId,
    fileName: document.fileName,
    mimeType: document.mimeType,
    ...(contentBase64 ? { contentBase64 } : {})
  });
  if (
    providerResult?.externalApiCalled === true
    && Array.isArray(providerResult.providerInvocations)
    && providerResult.providerInvocations.length > 0
  ) {
    recordProviderInvocations(store, {
      ...context,
      enterpriseId: document.enterpriseId,
      providerRuntimeTrusted: true
    }, {
      taskId,
      enterpriseId: document.enterpriseId,
      invocations: providerResult.providerInvocations || []
    });
  }
  const deferred = providerResult?.status === 'needs_manual_review'
    || providerResult?.errorCode === 'OCR_PROVIDER_NOT_CONFIGURED'
    || (providerResult?.simulation === true && String(env.NODE_ENV || '').toLowerCase() === 'production');
  const ocrResult = normalizeProviderOcrResult(document, providerResult);
  store.bookkeepingOcrResults.unshift(ocrResult);
  document.ocrResultId = ocrResult.id;
  document.status = deferred
    ? 'ocr_pending_manual'
    : ocrResult.status === 'failed'
      ? 'ocr_failed'
      : 'ocr_succeeded';
  document.updatedAt = now();
  const voucherDraft = deferred || ocrResult.status === 'failed'
    ? null
    : createVoucherDraftFromOcr(store, context, document, ocrResult);
  const auditAction = deferred
    ? 'bookkeeping:ocr_deferred'
    : ocrResult.status === 'failed'
      ? 'bookkeeping:ocr_failed'
      : 'bookkeeping:ocr_succeeded';
  const manualHandoff = deferred ? buildManualHandoffAuditDetails({
    operatorId: context.actorUserId,
    reasonCode: providerResult?.errorCode || (providerResult?.simulation
      ? 'LOCAL_OCR_SIMULATION_FORBIDDEN'
      : 'OCR_MANUAL_REVIEW_REQUIRED'),
    reason: providerResult?.errorCode || 'OCR 结果需要人工复核',
    requestType: 'ocr',
    requestId: context.requestId || '',
    resourceId: document.id,
    summary: `documentType=${document.documentType};attachmentId=${document.attachmentId}`,
    occurredAt: document.updatedAt,
    finalStatus: 'pending_manual'
  }) : {};
  appendAudit(store, context, document, 'bookkeeping_document', auditAction, {
    ocrResultId: ocrResult.id,
    voucherDraftId: voucherDraft?.id || null,
    provider: ocrResult.provider,
    confidenceBasisPoints: ocrResult.confidenceBasisPoints,
    ...manualHandoff
  }, deferred || ocrResult.status === 'failed' ? 'failed' : 'success');
  return { ok: !deferred && ocrResult.status !== 'failed', document, ocrResult, voucherDraft };
}

function assertProviderTask(store, context, document, taskId) {
  if (!taskId) throw codedError('T81_PROVIDER_COST_TASK_REQUIRED');
  const task = (store.taxTasks || []).find((item) => (
    item.id === taskId
    && item.organizationId === context.organizationId
    && item.enterpriseId === document.enterpriseId
  ));
  if (!task) throw codedError('T81_PROVIDER_COST_TASK_NOT_FOUND');
}

async function resolveOcrContent(store, document, payload, attachmentContentResolver) {
  const inline = String(payload.contentBase64 || '').trim();
  if (inline) return inline;
  if (typeof attachmentContentResolver !== 'function') return '';
  const attachment = (store.chatAttachments || []).find((item) => (
    item.id === document.attachmentId
    && item.organizationId === document.organizationId
    && item.enterpriseId === document.enterpriseId
  ));
  if (!attachment) return '';
  const stored = await attachmentContentResolver(attachment);
  return Buffer.isBuffer(stored?.buffer) && stored.buffer.length
    ? stored.buffer.toString('base64')
    : '';
}

export function reviewVoucherDraft(store, context, payload) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.BOOKKEEPING_VOUCHER_REVIEW);
  const voucher = findScopedVoucher(store, context, payload.voucherDraftId);
  if (!['draft', 'pending_review'].includes(voucher.status)) {
    throw codedError('VOUCHER_REVIEW_NOT_ALLOWED');
  }
  assertVersion(voucher, payload.version);
  const before = snapshotVoucher(voucher);
  if (payload.patch && typeof payload.patch === 'object') applyVoucherPatch(voucher, payload.patch);
  voucher.status = payload.decision === 'reject' ? 'rejected' : 'approved';
  voucher.reviewedBy = context.actorUserId;
  voucher.reviewedAt = now();
  voucher.reviewComment = cleanText(payload.comment || '', 500);
  voucher.version += 1;
  voucher.updatedAt = now();
  const document = store.bookkeepingDocuments.find((item) => item.id === voucher.documentId);
  if (document) {
    document.status = 'reviewed';
    document.updatedAt = now();
  }
  appendVoucherEvent(store, context, voucher, voucher.status === 'approved'
    ? 'voucher:approved'
    : 'voucher:rejected', before, snapshotVoucher(voucher));
  appendAudit(store, context, voucher, 'voucher_draft', voucher.status === 'approved'
    ? 'bookkeeping:voucher_approved'
    : 'bookkeeping:voucher_rejected', {
    documentId: voucher.documentId,
    amountCents: voucher.amountCents
  });
  return { ok: true, voucherDraft: voucher, document };
}

export function listBookkeepingForContext(store, context) {
  ensureCollections(store);
  const scoped = (item) => item.organizationId === context.organizationId
    && context.allowedEnterpriseIds.includes(item.enterpriseId);
  return {
    documents: store.bookkeepingDocuments.filter(scoped),
    ocrResults: store.bookkeepingOcrResults.filter(scoped),
    voucherDrafts: store.voucherDrafts.filter(scoped),
    voucherDraftEvents: store.voucherDraftEvents.filter(scoped)
  };
}

export function getBookkeepingLedger(store, context, payload = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.BOOKKEEPING_CREATE);
  const scope = accountingScope(store, context, payload);
  const vouchers = postedVouchers(store, context, scope);
  const accountMap = new Map();
  for (const voucher of vouchers) {
    addLedgerLine(accountMap, voucher.debitAccount, voucher.amountCents, 0, voucher);
    if (voucher.taxAmountCents > 0) {
      addLedgerLine(accountMap, '应交税费/待认证进项税额', voucher.taxAmountCents, 0, voucher);
    }
    addLedgerLine(accountMap, voucher.creditAccount, 0, voucher.amountCents + voucher.taxAmountCents, voucher);
  }
  const balances = [...accountMap.values()].sort((left, right) => left.account.localeCompare(right.account, 'zh-CN'));
  const totalDebitCents = balances.reduce((total, item) => total + item.debitCents, 0);
  const totalCreditCents = balances.reduce((total, item) => total + item.creditCents, 0);
  return {
    ok: true,
    enterpriseId: scope.enterpriseId,
    period: scope.period,
    totalDebitCents,
    totalCreditCents,
    balanced: totalDebitCents === totalCreditCents,
    balances,
    generalLedger: balances.map((item) => ({
      account: item.account,
      debitCents: item.debitCents,
      creditCents: item.creditCents,
      balanceCents: item.balanceCents,
      direction: item.balanceCents >= 0 ? 'debit' : 'credit'
    })),
    detailLedger: balances.flatMap((item) => item.entries)
  };
}

export function generateFinancialReports(store, context, payload = {}) {
  const ledger = getBookkeepingLedger(store, context, payload);
  const sum = (matcher, field) => ledger.balances
    .filter((item) => matcher(item.account))
    .reduce((total, item) => total + Math.abs(Number(item[field] || 0)), 0);
  const bank = balanceFor(ledger, '银行存款');
  const receivable = balanceFor(ledger, '应收账款/应付账款');
  const payableTax = Math.abs(balanceFor(ledger, '应交税费/待认证进项税额'));
  const revenue = sum((account) => /主营业务收入|收入/.test(account), 'creditCents');
  const expenses = sum((account) => /管理费用|费用|成本|工资/.test(account), 'debitCents');
  const profit = revenue - expenses;
  const assets = Math.max(0, bank) + Math.max(0, receivable) + payableTax;
  const liabilities = Math.max(0, -receivable);
  const equity = assets - liabilities;
  return {
    ok: true,
    enterpriseId: ledger.enterpriseId,
    period: ledger.period,
    balanceSheet: [
      reportLine('流动资产合计', assets),
      reportLine('货币资金', Math.max(0, bank)),
      reportLine('应收账款', Math.max(0, receivable)),
      reportLine('资产总计', assets),
      reportLine('负债合计', liabilities),
      reportLine('所有者权益合计', equity)
    ],
    incomeStatement: [
      reportLine('一、营业收入', revenue),
      reportLine('减:营业成本及费用', expenses),
      reportLine('二、营业利润', profit),
      reportLine('四、净利润', profit)
    ]
  };
}

export function closeBookkeepingPeriod(store, context, payload = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.BOOKKEEPING_VOUCHER_REVIEW);
  const scope = accountingScope(store, context, payload);
  const ledger = getBookkeepingLedger(store, context, scope);
  const pendingVouchers = (store.voucherDrafts || []).filter((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === scope.enterpriseId
      && voucherPeriod(item) === scope.period
      && item.status !== 'approved';
  });
  const checks = [
    periodCheck('voucher_posted', '凭证已复核过账', pendingVouchers.length === 0, pendingVouchers.length ? `${pendingVouchers.length} 张凭证待复核` : '全部凭证已过账'),
    periodCheck('ledger_balanced', '借贷平衡', ledger.balanced, '按已过账凭证汇总'),
    periodCheck('reports_generated', '报表已生成', ledger.balances.length > 0, '资产负债表与利润表可生成'),
    periodCheck('period_context', '账套与期间已锁定', Boolean(scope.enterpriseId && scope.period), `${scope.enterpriseId} · ${scope.period}`)
  ];
  const canClose = checks.every((item) => item.status === 'pass');
  if (!canClose && payload.force !== true) {
    return { ok: false, enterpriseId: scope.enterpriseId, period: scope.period, status: 'blocked', checks };
  }
  const timestamp = now();
  const existing = store.bookkeepingPeriodClosings.find((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === scope.enterpriseId
      && item.period === scope.period;
  });
  const closing = existing || {
    id: newId('bookkeeping_closing'),
    organizationId: context.organizationId,
    enterpriseId: scope.enterpriseId,
    period: scope.period,
    createdAt: timestamp
  };
  closing.status = 'closed';
  closing.closedBy = context.actorUserId;
  closing.closedAt = timestamp;
  closing.checks = checks;
  closing.updatedAt = timestamp;
  if (!existing) store.bookkeepingPeriodClosings.unshift(closing);
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: scope.enterpriseId,
    action: 'bookkeeping:period_closed',
    resourceType: 'bookkeeping_period_closing',
    resourceId: closing.id,
    result: 'success',
    details: { period: scope.period, checkCodes: checks.map((item) => item.code) }
  });
  return { ok: true, enterpriseId: scope.enterpriseId, period: scope.period, status: 'closed', checks, closing };
}

export async function processBookkeepingAttachment(store, context, payload, options = {}) {
  const created = createBookkeepingDocument(store, context, payload);
  const ocr = await runBookkeepingOcr(store, context, {
    ...payload,
    documentId: created.document.id
  }, options);
  return { ...ocr, duplicate: created.duplicate };
}

function normalizeProviderOcrResult(document, result = {}) {
  return {
    id: result.id || newId('bookkeeping_ocr'),
    documentId: document.id,
    organizationId: document.organizationId,
    enterpriseId: document.enterpriseId,
    provider: cleanText(result.provider || 'disabled', 120),
    status: result.status === 'needs_manual_review' ? 'needs_review' : result.status || 'failed',
    confidenceBasisPoints: nonNegativeInteger(result.confidenceBasisPoints || 0, 'OCR_CONFIDENCE'),
    extractedFields: result.extractedFields && typeof result.extractedFields === 'object'
      ? result.extractedFields
      : {},
    lineItems: Array.isArray(result.lineItems) ? result.lineItems.slice(0, 50) : [],
    errorCode: result.errorCode ? cleanText(result.errorCode, 120) : null,
    simulation: result.simulation === true,
    externalApiCalled: result.externalApiCalled === true,
    createdAt: result.createdAt || now()
  };
}

function createVoucherDraftFromOcr(store, context, document, ocrResult) {
  const fields = ocrResult.extractedFields || {};
  const amountCents = nonNegativeInteger(fields.amountCents || 0, 'AMOUNT_CENTS');
  const taxAmountCents = nonNegativeInteger(fields.taxAmountCents || 0, 'TAX_AMOUNT_CENTS');
  const voucher = {
    id: newId('voucher_draft'),
    organizationId: document.organizationId,
    enterpriseId: document.enterpriseId,
    documentId: document.id,
    ocrResultId: ocrResult.id,
    status: 'pending_review',
    title: voucherTitle(document, fields),
    summary: voucherSummary(document, fields),
    debitAccount: debitAccountFor(document.documentType, fields),
    creditAccount: creditAccountFor(document.documentType),
    amountCents,
    taxAmountCents,
    currency: 'CNY',
    occurredAt: fields.invoiceDate || fields.transactionDate || null,
    reviewedBy: null,
    reviewedAt: null,
    reviewComment: '',
    version: 1,
    createdBy: context.actorUserId,
    createdAt: now(),
    updatedAt: now()
  };
  store.voucherDrafts.unshift(voucher);
  document.voucherDraftId = voucher.id;
  document.status = 'voucher_generated';
  document.updatedAt = now();
  appendVoucherEvent(store, context, voucher, 'voucher:draft_generated', null, snapshotVoucher(voucher));
  return voucher;
}

function localOcr(document, payload) {
  const supplied = normalizeSuppliedFields(payload.extractedFields || payload.ocrFields || {});
  const inferred = inferFields(document, payload);
  const fields = {
    documentType: document.documentType,
    sourceFileName: document.fileName,
    ...inferred,
    ...supplied
  };
  const amountCents = nonNegativeInteger(fields.amountCents || 0, 'AMOUNT_CENTS');
  const confidenceBasisPoints = amountCents > 0 ? 8600 : 6200;
  return {
    id: newId('bookkeeping_ocr'),
    documentId: document.id,
    organizationId: document.organizationId,
    enterpriseId: document.enterpriseId,
    provider: 'local_deterministic_ocr_v1',
    status: amountCents > 0 ? 'succeeded' : 'needs_review',
    confidenceBasisPoints,
    extractedFields: fields,
    lineItems: Array.isArray(payload.lineItems) ? payload.lineItems.slice(0, 50) : [],
    errorCode: null,
    createdAt: now()
  };
}

function inferFields(document, payload) {
  const text = `${document.fileName} ${payload.note || ''} ${payload.message || ''}`;
  const amountMatch = text.match(/(?:金额|合计|报销|流水|¥|￥)\s*(\d+(?:\.\d{1,2})?)/);
  const dateMatch = text.match(/(20\d{2}[-年./](?:0?[1-9]|1[0-2])[-月./](?:0?[1-9]|[12]\d|3[01]))/);
  const counterpartyMatch = text.match(/(?:供应商|客户|对方|商户)[:：\s]*([\u4e00-\u9fa5A-Za-z0-9（）()]{2,40})/);
  return {
    amountCents: amountMatch ? moneyToCents(amountMatch[1]) : defaultAmountFor(document.documentType),
    taxAmountCents: 0,
    counterpartyName: counterpartyMatch?.[1] || defaultCounterparty(document.documentType),
    invoiceDate: dateMatch ? normalizeDate(dateMatch[1]) : new Date().toISOString().slice(0, 10),
    confidenceBasisPoints: amountMatch ? 8800 : 6200
  };
}

function normalizeSuppliedFields(fields) {
  const result = {};
  if (fields.amountCents !== undefined) result.amountCents = nonNegativeInteger(fields.amountCents, 'AMOUNT_CENTS');
  if (fields.amount !== undefined) result.amountCents = moneyToCents(fields.amount);
  if (fields.taxAmountCents !== undefined) result.taxAmountCents = nonNegativeInteger(fields.taxAmountCents, 'TAX_AMOUNT_CENTS');
  if (fields.taxAmount !== undefined) result.taxAmountCents = moneyToCents(fields.taxAmount);
  if (fields.counterpartyName !== undefined) result.counterpartyName = cleanText(fields.counterpartyName, 120);
  if (fields.invoiceNumber !== undefined) result.invoiceNumber = cleanText(fields.invoiceNumber, 80);
  if (fields.invoiceDate !== undefined) result.invoiceDate = normalizeDate(fields.invoiceDate);
  if (fields.transactionDate !== undefined) result.transactionDate = normalizeDate(fields.transactionDate);
  return result;
}

function applyVoucherPatch(voucher, patch) {
  if (patch.title !== undefined) voucher.title = requiredText(patch.title, 'TITLE', 160);
  if (patch.summary !== undefined) voucher.summary = requiredText(patch.summary, 'SUMMARY', 300);
  if (patch.debitAccount !== undefined) voucher.debitAccount = requiredText(patch.debitAccount, 'DEBIT_ACCOUNT', 120);
  if (patch.creditAccount !== undefined) voucher.creditAccount = requiredText(patch.creditAccount, 'CREDIT_ACCOUNT', 120);
  if (patch.amountCents !== undefined) voucher.amountCents = nonNegativeInteger(patch.amountCents, 'AMOUNT_CENTS');
  if (patch.amount !== undefined) voucher.amountCents = moneyToCents(patch.amount);
  if (patch.taxAmountCents !== undefined) voucher.taxAmountCents = nonNegativeInteger(patch.taxAmountCents, 'TAX_AMOUNT_CENTS');
  if (patch.taxAmount !== undefined) voucher.taxAmountCents = moneyToCents(patch.taxAmount);
  if (patch.occurredAt !== undefined) voucher.occurredAt = normalizeDate(patch.occurredAt);
}

function accountingScope(store, context, payload = {}) {
  const enterpriseId = payload.enterpriseId || context.enterpriseId;
  assertScope(store, context, enterpriseId);
  return {
    enterpriseId,
    period: normalizePeriod(payload.period || new Date().toISOString().slice(0, 7))
  };
}

function postedVouchers(store, context, scope) {
  return (store.voucherDrafts || []).filter((item) => {
    return item.organizationId === context.organizationId
      && item.enterpriseId === scope.enterpriseId
      && item.status === 'approved'
      && voucherPeriod(item) === scope.period;
  });
}

function addLedgerLine(accountMap, account, debitCents, creditCents, voucher) {
  const key = account || '未分类科目';
  const row = accountMap.get(key) || {
    account: key,
    debitCents: 0,
    creditCents: 0,
    balanceCents: 0,
    entries: []
  };
  row.debitCents += debitCents;
  row.creditCents += creditCents;
  row.balanceCents = row.debitCents - row.creditCents;
  row.entries.push({
    voucherDraftId: voucher.id,
    account: key,
    occurredAt: voucher.occurredAt,
    summary: voucher.summary,
    debitCents,
    creditCents,
    balanceCents: row.balanceCents
  });
  accountMap.set(key, row);
}

function balanceFor(ledger, account) {
  return ledger.balances.find((item) => item.account === account)?.balanceCents || 0;
}

function reportLine(item, amountCents) {
  return { item, amountCents: Number(amountCents || 0) };
}

function periodCheck(code, label, passed, detail) {
  return { code, label, status: passed ? 'pass' : 'block', detail };
}

function voucherPeriod(voucher) {
  return String(voucher.occurredAt || voucher.createdAt || '').slice(0, 7);
}

function normalizePeriod(value) {
  const text = String(value || '').trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(text)) throw codedError('INVALID_PERIOD');
  return text;
}

function voucherTitle(document, fields) {
  if (document.documentType === 'bank_statement') return '银行流水凭证草稿';
  if (document.documentType === 'payroll') return '工资薪金凭证草稿';
  if (document.documentType === 'invoice') return '发票凭证草稿';
  return `${fields.counterpartyName || '业务资料'}凭证草稿`;
}

function voucherSummary(document, fields) {
  return `${document.fileName} 已完成结构化识别，生成待审核凭证草稿。对方：${fields.counterpartyName || '待补充'}。`;
}

function debitAccountFor(type) {
  if (type === 'bank_statement') return '银行存款';
  if (type === 'payroll') return '管理费用-工资';
  if (type === 'invoice') return '管理费用-办公费';
  return '管理费用-其他';
}

function creditAccountFor(type) {
  if (type === 'bank_statement') return '应收账款/应付账款';
  if (type === 'payroll') return '应付职工薪酬';
  return '银行存款';
}

function defaultCounterparty(type) {
  if (type === 'bank_statement') return '银行流水对方户名待核对';
  if (type === 'payroll') return '员工工资表';
  return '票据交易对方待核对';
}

function defaultAmountFor(type) {
  return type === 'payroll' ? 100000 : 0;
}

function normalizeDocumentType(value) {
  const text = String(value || '').toLowerCase();
  if (['invoice', 'receipt'].includes(text)) return 'invoice';
  if (['bank', 'bank_statement', 'statement'].includes(text)) return 'bank_statement';
  if (['payroll', 'salary'].includes(text)) return 'payroll';
  if (['contract'].includes(text)) return 'contract';
  if (['other'].includes(text)) return 'other';
  return 'receipt';
}

function findScopedDocument(store, context, documentId) {
  const document = store.bookkeepingDocuments.find((item) => item.id === documentId);
  if (!document || document.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, document.enterpriseId)) {
    throw codedError('BOOKKEEPING_DOCUMENT_NOT_FOUND');
  }
  return document;
}

function findScopedVoucher(store, context, voucherDraftId) {
  const voucher = store.voucherDrafts.find((item) => item.id === voucherDraftId);
  if (!voucher || voucher.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, voucher.enterpriseId)) {
    throw codedError('VOUCHER_DRAFT_NOT_FOUND');
  }
  return voucher;
}

function assertScope(store, context, enterpriseId) {
  if (!canAccessEnterprise(store, context, enterpriseId)) throw codedError('ENTERPRISE_NOT_FOUND');
}

function assertPermission(context, permission) {
  if (!hasPermission(context, permission)) throw codedError('PERMISSION_DENIED');
}

function assertVersion(voucher, version) {
  if (!Number.isInteger(Number(version)) || Number(version) !== voucher.version) {
    throw codedError('VOUCHER_VERSION_CONFLICT');
  }
}

function appendVoucherEvent(store, context, voucher, action, before, after) {
  store.voucherDraftEvents.unshift({
    id: newId('voucher_draft_event'),
    voucherDraftId: voucher.id,
    organizationId: voucher.organizationId,
    enterpriseId: voucher.enterpriseId,
    actorUserId: context.actorUserId,
    action,
    before,
    after,
    createdAt: now()
  });
}

function appendAudit(store, context, resource, resourceType, action, details = {}, result = 'success') {
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: resource.enterpriseId,
    action,
    resourceType,
    resourceId: resource.id,
    result,
    details
  });
}

function snapshotVoucher(voucher) {
  return {
    status: voucher.status,
    title: voucher.title,
    debitAccount: voucher.debitAccount,
    creditAccount: voucher.creditAccount,
    amountCents: voucher.amountCents,
    taxAmountCents: voucher.taxAmountCents,
    version: voucher.version
  };
}

function ensureCollections(store) {
  store.bookkeepingDocuments = Array.isArray(store.bookkeepingDocuments) ? store.bookkeepingDocuments : [];
  store.bookkeepingOcrResults = Array.isArray(store.bookkeepingOcrResults) ? store.bookkeepingOcrResults : [];
  store.voucherDrafts = Array.isArray(store.voucherDrafts) ? store.voucherDrafts : [];
  store.voucherDraftEvents = Array.isArray(store.voucherDraftEvents) ? store.voucherDraftEvents : [];
  store.bookkeepingPeriodClosings = Array.isArray(store.bookkeepingPeriodClosings) ? store.bookkeepingPeriodClosings : [];
}

function cleanText(value, maxLength) {
  const text = String(value || '').trim();
  if (text.length > maxLength) throw codedError('FIELD_TOO_LONG');
  return text;
}

function requiredText(value, field, maxLength) {
  const text = cleanText(value, maxLength);
  if (!text) throw codedError(`REQUIRED_${field}`);
  return text;
}

function normalizeDate(value) {
  const text = String(value || '').trim().replace(/[年月./]/g, '-').replace(/日$/, '');
  if (!/^\d{4}-\d{1,2}-\d{1,2}$/.test(text)) throw codedError('INVALID_DATE');
  const [year, month, day] = text.split('-');
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

function moneyToCents(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw codedError('INVALID_MONEY');
  const [whole, fraction = ''] = text.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > 100000000000) {
    throw codedError('MONEY_OUT_OF_RANGE');
  }
  return cents;
}

function nonNegativeInteger(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw codedError(`INVALID_${field}`);
  return number;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
