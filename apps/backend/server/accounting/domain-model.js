export const ACCOUNTING_DOMAIN_MODEL_VERSION = '2026-07-07.p7-03-01.accounting-domain-model.v1';

export const ACCOUNT_BOOK_STATUS = Object.freeze({
  ACTIVE: 'active',
  SUSPENDED: 'suspended',
  ARCHIVED: 'archived'
});

export const ACCOUNTING_PERIOD_STATUS = Object.freeze({
  OPEN: 'open',
  CLOSING: 'closing',
  CLOSED: 'closed',
  LOCKED: 'locked'
});

export const ACCOUNTING_DOCUMENT_STATUS = Object.freeze({
  UPLOADED: 'uploaded',
  RECOGNIZED: 'recognized',
  NEEDS_REVIEW: 'needs_review',
  LINKED: 'linked',
  ARCHIVED: 'archived'
});

export const VOUCHER_DRAFT_STATUS = Object.freeze({
  DRAFT: 'draft',
  PENDING_REVIEW: 'pending_review',
  APPROVED: 'approved',
  REJECTED: 'rejected'
});

export const VOUCHER_ENTRY_STATUS = Object.freeze({
  POSTED: 'posted',
  REVERSED: 'reversed',
  VOIDED: 'voided'
});

export const FINANCIAL_STATEMENT_STATUS = Object.freeze({
  DRAFT: 'draft',
  PENDING_REVIEW: 'pending_review',
  CONFIRMED: 'confirmed',
  ARCHIVED: 'archived'
});

export const FILING_PREPARATION_STATUS = Object.freeze({
  DRAFT: 'draft',
  READY_FOR_REVIEW: 'ready_for_review',
  REVIEWED: 'reviewed',
  FILED_EXTERNALLY: 'filed_externally',
  RECEIPT_ARCHIVED: 'receipt_archived'
});

export const ACCOUNT_CATEGORIES = Object.freeze({
  ASSET: 'asset',
  LIABILITY: 'liability',
  EQUITY: 'equity',
  REVENUE: 'revenue',
  COST: 'cost',
  EXPENSE: 'expense'
});

export function createAccountingScope(input = {}) {
  const tenantId = requiredText(input.tenantId || input.organizationId, 'TENANT_ID', 80);
  return deepFreeze({
    tenantId,
    organizationId: cleanText(input.organizationId || tenantId, 80),
    accountBookId: requiredText(input.accountBookId, 'ACCOUNT_BOOK_ID', 80),
    enterpriseId: requiredText(input.enterpriseId, 'ENTERPRISE_ID', 80)
  });
}

export function createAccountBook(input = {}) {
  const scope = createAccountingScope(input);
  return deepFreeze({
    ...scope,
    name: requiredText(input.name || '客户账套', 'ACCOUNT_BOOK_NAME', 120),
    accountingStandard: cleanText(input.accountingStandard || 'small_business_accounting_standard', 80),
    baseCurrency: cleanText(input.baseCurrency || 'CNY', 12),
    status: enumValue(input.status || ACCOUNT_BOOK_STATUS.ACTIVE, ACCOUNT_BOOK_STATUS, 'ACCOUNT_BOOK_STATUS'),
    openedPeriod: input.openedPeriod ? normalizePeriod(input.openedPeriod) : null,
    currentPeriod: input.currentPeriod ? normalizePeriod(input.currentPeriod) : null,
    createdAt: optionalIsoTime(input.createdAt),
    updatedAt: optionalIsoTime(input.updatedAt),
    modelVersion: ACCOUNTING_DOMAIN_MODEL_VERSION
  });
}

export function createAccountingPeriod(input = {}) {
  const scope = createAccountingScope(input);
  return deepFreeze({
    ...scope,
    period: normalizePeriod(input.period),
    status: enumValue(input.status || ACCOUNTING_PERIOD_STATUS.OPEN, ACCOUNTING_PERIOD_STATUS, 'ACCOUNTING_PERIOD_STATUS'),
    closedBy: cleanText(input.closedBy || '', 80),
    closedAt: input.closedAt ? normalizeIsoTime(input.closedAt, 'CLOSED_AT') : null,
    lockedAt: input.lockedAt ? normalizeIsoTime(input.lockedAt, 'LOCKED_AT') : null,
    modelVersion: ACCOUNTING_DOMAIN_MODEL_VERSION
  });
}

export function createAccountSubject(input = {}) {
  const scope = createAccountingScope(input);
  const accountCode = requiredText(input.accountCode, 'ACCOUNT_CODE', 40);
  const category = enumValue(input.category || inferAccountCategory(accountCode), ACCOUNT_CATEGORIES, 'ACCOUNT_CATEGORY');
  return deepFreeze({
    ...scope,
    accountCode,
    accountName: requiredText(input.accountName, 'ACCOUNT_NAME', 120),
    category,
    normalBalance: enumText(input.normalBalance || normalBalanceForCategory(category), ['debit', 'credit'], 'NORMAL_BALANCE'),
    parentAccountCode: cleanText(input.parentAccountCode || '', 40),
    isEnabled: input.isEnabled !== false,
    editableByAccountant: input.editableByAccountant !== false,
    modelVersion: ACCOUNTING_DOMAIN_MODEL_VERSION
  });
}

export function createChartOfAccounts(input = {}) {
  const scope = createAccountingScope(input);
  const subjects = Array.isArray(input.subjects)
    ? input.subjects.map((subject) => createAccountSubject({ ...scope, ...subject }))
    : [];
  return deepFreeze({
    ...scope,
    chartId: requiredText(input.chartId || `${scope.accountBookId}_chart`, 'CHART_ID', 100),
    standard: cleanText(input.standard || 'small_business_accounting_standard', 80),
    subjects,
    modelVersion: ACCOUNTING_DOMAIN_MODEL_VERSION
  });
}

export function createAccountingDocument(input = {}) {
  const scope = createAccountingScope(input);
  return deepFreeze({
    ...scope,
    documentId: requiredText(input.documentId || input.id, 'DOCUMENT_ID', 100),
    sourceType: enumText(input.sourceType || 'upload', ['upload', 'conversation', 'integration', 'manual'], 'DOCUMENT_SOURCE_TYPE'),
    documentType: enumText(input.documentType || 'other', ['invoice', 'bank_statement', 'payroll', 'contract', 'receipt', 'other'], 'DOCUMENT_TYPE'),
    fileName: cleanText(input.fileName || '', 180),
    attachmentId: cleanText(input.attachmentId || '', 120),
    period: input.period ? normalizePeriod(input.period) : null,
    status: enumValue(input.status || ACCOUNTING_DOCUMENT_STATUS.UPLOADED, ACCOUNTING_DOCUMENT_STATUS, 'ACCOUNTING_DOCUMENT_STATUS'),
    uploadedBy: cleanText(input.uploadedBy || '', 80),
    uploadedAt: optionalIsoTime(input.uploadedAt),
    modelVersion: ACCOUNTING_DOMAIN_MODEL_VERSION
  });
}

export function createOcrResult(input = {}) {
  const scope = createAccountingScope(input);
  return deepFreeze({
    ...scope,
    ocrResultId: requiredText(input.ocrResultId || input.id, 'OCR_RESULT_ID', 100),
    documentId: requiredText(input.documentId, 'DOCUMENT_ID', 100),
    provider: cleanText(input.provider || 'local_mock', 80),
    status: enumText(input.status || 'succeeded', ['succeeded', 'needs_review', 'failed'], 'OCR_STATUS'),
    confidenceBasisPoints: basisPoints(input.confidenceBasisPoints ?? 0, 'OCR_CONFIDENCE'),
    extractedFields: safePlainObject(input.extractedFields || {}, 'EXTRACTED_FIELDS'),
    errorCode: cleanText(input.errorCode || '', 80),
    createdAt: optionalIsoTime(input.createdAt),
    modelVersion: ACCOUNTING_DOMAIN_MODEL_VERSION
  });
}

export function createVoucherDraft(input = {}) {
  const scope = createAccountingScope(input);
  const lines = normalizeVoucherLines(input.lines || []);
  const totals = voucherTotals(lines);
  if (!totals.balanced) throw codedError('VOUCHER_DRAFT_NOT_BALANCED');
  return deepFreeze({
    ...scope,
    voucherDraftId: requiredText(input.voucherDraftId || input.id, 'VOUCHER_DRAFT_ID', 100),
    period: normalizePeriod(input.period),
    occurredAt: normalizeDate(input.occurredAt),
    summary: requiredText(input.summary, 'SUMMARY', 240),
    status: enumValue(input.status || VOUCHER_DRAFT_STATUS.DRAFT, VOUCHER_DRAFT_STATUS, 'VOUCHER_DRAFT_STATUS'),
    reviewStatus: cleanText(input.reviewStatus || 'not_submitted', 40),
    sourceDocumentIds: normalizeIdList(input.sourceDocumentIds || []),
    aiArtifactId: cleanText(input.aiArtifactId || '', 100),
    generatedBy: cleanText(input.generatedBy || '', 80),
    reviewedBy: cleanText(input.reviewedBy || '', 80),
    lines,
    totals,
    modelVersion: ACCOUNTING_DOMAIN_MODEL_VERSION
  });
}

export function createVoucherEntry(input = {}) {
  const scope = createAccountingScope(input);
  const lines = normalizeVoucherLines(input.lines || []);
  const totals = voucherTotals(lines);
  if (!totals.balanced) throw codedError('VOUCHER_ENTRY_NOT_BALANCED');
  return deepFreeze({
    ...scope,
    voucherEntryId: requiredText(input.voucherEntryId || input.id, 'VOUCHER_ENTRY_ID', 100),
    voucherDraftId: cleanText(input.voucherDraftId || '', 100),
    period: normalizePeriod(input.period),
    occurredAt: normalizeDate(input.occurredAt),
    voucherNo: requiredText(input.voucherNo, 'VOUCHER_NO', 60),
    summary: requiredText(input.summary, 'SUMMARY', 240),
    status: enumValue(input.status || VOUCHER_ENTRY_STATUS.POSTED, VOUCHER_ENTRY_STATUS, 'VOUCHER_ENTRY_STATUS'),
    postedBy: requiredText(input.postedBy, 'POSTED_BY', 80),
    postedAt: optionalIsoTime(input.postedAt),
    sourceDocumentIds: normalizeIdList(input.sourceDocumentIds || []),
    lines,
    totals,
    modelVersion: ACCOUNTING_DOMAIN_MODEL_VERSION
  });
}

export function createLedgerEntry(input = {}) {
  const scope = createAccountingScope(input);
  return deepFreeze({
    ...scope,
    ledgerEntryId: requiredText(input.ledgerEntryId || input.id, 'LEDGER_ENTRY_ID', 100),
    voucherEntryId: requiredText(input.voucherEntryId, 'VOUCHER_ENTRY_ID', 100),
    period: normalizePeriod(input.period),
    occurredAt: normalizeDate(input.occurredAt),
    accountCode: requiredText(input.accountCode, 'ACCOUNT_CODE', 40),
    accountName: requiredText(input.accountName, 'ACCOUNT_NAME', 120),
    debitCents: nonNegativeIntegerCents(input.debitCents || 0, 'LEDGER_DEBIT_CENTS'),
    creditCents: nonNegativeIntegerCents(input.creditCents || 0, 'LEDGER_CREDIT_CENTS'),
    summary: cleanText(input.summary || '', 240),
    modelVersion: ACCOUNTING_DOMAIN_MODEL_VERSION
  });
}

export function createTrialBalanceRecord(input = {}) {
  const scope = createAccountingScope(input);
  return deepFreeze({
    ...scope,
    trialBalanceId: requiredText(input.trialBalanceId || input.id, 'TRIAL_BALANCE_ID', 100),
    period: normalizePeriod(input.period),
    status: enumText(input.status || 'draft', ['draft', 'confirmed', 'archived'], 'TRIAL_BALANCE_STATUS'),
    balanced: Boolean(input.balanced),
    totals: safePlainObject(input.totals || {}, 'TRIAL_BALANCE_TOTALS'),
    rows: Array.isArray(input.rows) ? input.rows.slice(0, 1000) : [],
    generatedAt: optionalIsoTime(input.generatedAt),
    modelVersion: ACCOUNTING_DOMAIN_MODEL_VERSION
  });
}

export function createFinancialStatementRecord(input = {}) {
  const scope = createAccountingScope(input);
  return deepFreeze({
    ...scope,
    statementId: requiredText(input.statementId || input.id, 'STATEMENT_ID', 100),
    statementType: enumText(input.statementType, ['balance_sheet', 'income_statement', 'cash_flow_statement'], 'STATEMENT_TYPE'),
    period: normalizePeriod(input.period),
    status: enumValue(input.status || FINANCIAL_STATEMENT_STATUS.DRAFT, FINANCIAL_STATEMENT_STATUS, 'FINANCIAL_STATEMENT_STATUS'),
    trialBalanceId: cleanText(input.trialBalanceId || '', 100),
    lines: Array.isArray(input.lines) ? input.lines.map(normalizeStatementLine) : [],
    totals: safePlainObject(input.totals || {}, 'STATEMENT_TOTALS'),
    generatedBy: cleanText(input.generatedBy || '', 80),
    generatedAt: optionalIsoTime(input.generatedAt),
    modelVersion: ACCOUNTING_DOMAIN_MODEL_VERSION
  });
}

export function createFilingPreparation(input = {}) {
  const scope = createAccountingScope(input);
  return deepFreeze({
    ...scope,
    filingPreparationId: requiredText(input.filingPreparationId || input.id, 'FILING_PREPARATION_ID', 100),
    period: normalizePeriod(input.period),
    filingType: enumText(input.filingType || 'vat', ['vat', 'income_tax', 'payroll', 'surtax', 'annual_report', 'other'], 'FILING_TYPE'),
    status: enumValue(input.status || FILING_PREPARATION_STATUS.DRAFT, FILING_PREPARATION_STATUS, 'FILING_PREPARATION_STATUS'),
    statementIds: normalizeIdList(input.statementIds || []),
    documentIds: normalizeIdList(input.documentIds || []),
    riskCodes: normalizeIdList(input.riskCodes || []),
    preparedBy: cleanText(input.preparedBy || '', 80),
    reviewedBy: cleanText(input.reviewedBy || '', 80),
    modelVersion: ACCOUNTING_DOMAIN_MODEL_VERSION
  });
}

export function createFilingReceipt(input = {}) {
  const scope = createAccountingScope(input);
  return deepFreeze({
    ...scope,
    filingReceiptId: requiredText(input.filingReceiptId || input.id, 'FILING_RECEIPT_ID', 100),
    filingPreparationId: requiredText(input.filingPreparationId, 'FILING_PREPARATION_ID', 100),
    period: normalizePeriod(input.period),
    receiptType: enumText(input.receiptType || 'external_filing_receipt', ['external_filing_receipt', 'customer_confirmation', 'archive_evidence'], 'RECEIPT_TYPE'),
    attachmentId: cleanText(input.attachmentId || '', 120),
    uploadedBy: requiredText(input.uploadedBy, 'UPLOADED_BY', 80),
    uploadedAt: optionalIsoTime(input.uploadedAt),
    modelVersion: ACCOUNTING_DOMAIN_MODEL_VERSION
  });
}

export function assertSameAccountingScope(expected = {}, actual = {}, code = 'ACCOUNTING_SCOPE_MISMATCH') {
  const left = createAccountingScope(expected);
  const right = createAccountingScope(actual);
  if (left.tenantId !== right.tenantId
    || left.accountBookId !== right.accountBookId
    || left.enterpriseId !== right.enterpriseId) {
    throw codedError(code);
  }
  return true;
}

export function normalizeVoucherLines(lines) {
  if (!Array.isArray(lines) || lines.length < 2) throw codedError('VOUCHER_LINES_REQUIRED');
  return lines.map((line, index) => {
    const debitCents = nonNegativeIntegerCents(line.debitCents || 0, `LINE_${index}_DEBIT_CENTS`);
    const creditCents = nonNegativeIntegerCents(line.creditCents || 0, `LINE_${index}_CREDIT_CENTS`);
    if (debitCents > 0 && creditCents > 0) throw codedError('VOUCHER_LINE_BOTH_SIDES');
    if (debitCents === 0 && creditCents === 0) throw codedError('VOUCHER_LINE_EMPTY');
    return {
      accountCode: requiredText(line.accountCode, `LINE_${index}_ACCOUNT_CODE`, 40),
      accountName: requiredText(line.accountName, `LINE_${index}_ACCOUNT_NAME`, 120),
      debitCents,
      creditCents,
      summary: cleanText(line.summary || '', 240),
      sourceDocumentId: cleanText(line.sourceDocumentId || '', 100)
    };
  });
}

export function voucherTotals(lines = []) {
  const normalized = Array.isArray(lines) ? lines : [];
  const debitTotalCents = normalized.reduce((total, line) => total + nonNegativeIntegerCents(line.debitCents || 0, 'DEBIT_CENTS'), 0);
  const creditTotalCents = normalized.reduce((total, line) => total + nonNegativeIntegerCents(line.creditCents || 0, 'CREDIT_CENTS'), 0);
  return deepFreeze({
    debitTotalCents,
    creditTotalCents,
    differenceCents: debitTotalCents - creditTotalCents,
    balanced: debitTotalCents === creditTotalCents
  });
}

export function normalizePeriod(value) {
  const text = String(value || '').trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(text)) throw codedError('INVALID_PERIOD');
  return text;
}

export function normalizeDate(value) {
  const text = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw codedError('INVALID_DATE');
  return text;
}

export function cleanText(value, maxLength) {
  const text = String(value || '').trim();
  if (text.length > maxLength) throw codedError('FIELD_TOO_LONG');
  return text;
}

export function requiredText(value, field, maxLength) {
  const text = cleanText(value, maxLength);
  if (!text) throw codedError(`REQUIRED_${field}`);
  return text;
}

export function integerCents(value, field) {
  if (!Number.isSafeInteger(value)) throw codedError(`INVALID_${field}`);
  return value;
}

export function nonNegativeIntegerCents(value, field) {
  const cents = integerCents(value, field);
  if (cents < 0) throw codedError(`INVALID_${field}`);
  return cents;
}

export function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function normalizeStatementLine(line = {}) {
  return {
    code: requiredText(line.code, 'STATEMENT_LINE_CODE', 80),
    label: requiredText(line.label, 'STATEMENT_LINE_LABEL', 120),
    amountCents: integerCents(line.amountCents || 0, 'STATEMENT_LINE_AMOUNT_CENTS')
  };
}

function inferAccountCategory(accountCode) {
  const text = String(accountCode || '');
  if (/^1/.test(text)) return ACCOUNT_CATEGORIES.ASSET;
  if (/^2/.test(text)) return ACCOUNT_CATEGORIES.LIABILITY;
  if (/^4/.test(text)) return ACCOUNT_CATEGORIES.EQUITY;
  if (/^6(001|051|301)/.test(text)) return ACCOUNT_CATEGORIES.REVENUE;
  if (/^5|^6401/.test(text)) return ACCOUNT_CATEGORIES.COST;
  return ACCOUNT_CATEGORIES.EXPENSE;
}

function normalBalanceForCategory(category) {
  return [ACCOUNT_CATEGORIES.LIABILITY, ACCOUNT_CATEGORIES.EQUITY, ACCOUNT_CATEGORIES.REVENUE].includes(category)
    ? 'credit'
    : 'debit';
}

function enumValue(value, dictionary, field) {
  return enumText(value, Object.values(dictionary), field);
}

function enumText(value, allowed, field) {
  const text = requiredText(value, field, 80);
  if (!allowed.includes(text)) throw codedError(`INVALID_${field}`);
  return text;
}

function normalizeIdList(value) {
  if (!Array.isArray(value)) throw codedError('INVALID_ID_LIST');
  return value.map((item) => requiredText(item, 'ID', 100)).slice(0, 200);
}

function basisPoints(value, field) {
  if (!Number.isInteger(Number(value))) throw codedError(`INVALID_${field}`);
  const number = Number(value);
  if (number < 0 || number > 10000) throw codedError(`INVALID_${field}`);
  return number;
}

function optionalIsoTime(value) {
  if (!value) return null;
  return normalizeIsoTime(value, 'ISO_TIME');
}

function normalizeIsoTime(value, field) {
  const text = String(value || '').trim();
  if (Number.isNaN(Date.parse(text))) throw codedError(`INVALID_${field}`);
  return text;
}

function safePlainObject(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw codedError(`INVALID_${field}`);
  return Object.freeze({ ...value });
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}
