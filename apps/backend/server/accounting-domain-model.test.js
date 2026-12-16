import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCOUNTING_DOMAIN_MODEL_VERSION,
  assertSameAccountingScope,
  createAccountBook,
  createAccountingDocument,
  createAccountingPeriod,
  createAccountSubject,
  createChartOfAccounts,
  createFilingPreparation,
  createFilingReceipt,
  createFinancialStatementRecord,
  createLedgerEntry,
  createOcrResult,
  createTrialBalanceRecord,
  createVoucherDraft,
  createVoucherEntry,
  voucherTotals
} from './accounting/domain-model.js';

test('accounting domain model creates canonical scoped bookkeeping objects', () => {
  const scope = accountingScope();
  const accountBook = createAccountBook({
    ...scope,
    name: '联合智造科技有限公司账套',
    currentPeriod: '2026-07'
  });
  const period = createAccountingPeriod({ ...scope, period: '2026-07' });
  const chart = createChartOfAccounts({
    ...scope,
    subjects: [
      { accountCode: '1002', accountName: '银行存款' },
      { accountCode: '6001', accountName: '主营业务收入' }
    ]
  });
  const document = createAccountingDocument({
    ...scope,
    documentId: 'document_invoice_001',
    documentType: 'invoice',
    sourceType: 'upload',
    fileName: '7月销项发票.pdf',
    period: '2026-07'
  });
  const ocrResult = createOcrResult({
    ...scope,
    ocrResultId: 'ocr_invoice_001',
    documentId: document.documentId,
    confidenceBasisPoints: 9200,
    extractedFields: { amountCents: 120000 }
  });
  const draft = createVoucherDraft({
    ...scope,
    voucherDraftId: 'voucher_draft_001',
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: '确认7月销项收入',
    status: 'pending_review',
    sourceDocumentIds: [document.documentId],
    lines: [
      debit('1002', '银行存款', 120000),
      credit('6001', '主营业务收入', 120000)
    ]
  });
  const entry = createVoucherEntry({
    ...scope,
    voucherEntryId: 'voucher_entry_001',
    voucherDraftId: draft.voucherDraftId,
    period: '2026-07',
    occurredAt: '2026-07-06',
    voucherNo: '记-001',
    summary: draft.summary,
    postedBy: 'user_accountant',
    sourceDocumentIds: [document.documentId],
    lines: draft.lines
  });
  const ledgerEntry = createLedgerEntry({
    ...scope,
    ledgerEntryId: 'ledger_entry_001',
    voucherEntryId: entry.voucherEntryId,
    period: '2026-07',
    occurredAt: '2026-07-06',
    accountCode: '1002',
    accountName: '银行存款',
    debitCents: 120000
  });
  const trialBalance = createTrialBalanceRecord({
    ...scope,
    trialBalanceId: 'trial_balance_001',
    period: '2026-07',
    balanced: true,
    totals: { debitTotalCents: 120000, creditTotalCents: 120000 },
    rows: []
  });
  const statement = createFinancialStatementRecord({
    ...scope,
    statementId: 'statement_balance_sheet_001',
    statementType: 'balance_sheet',
    period: '2026-07',
    trialBalanceId: trialBalance.trialBalanceId,
    lines: [{ code: 'monetaryFunds', label: '货币资金', amountCents: 120000 }]
  });
  const filingPreparation = createFilingPreparation({
    ...scope,
    filingPreparationId: 'filing_prep_001',
    period: '2026-07',
    filingType: 'vat',
    statementIds: [statement.statementId],
    documentIds: [document.documentId]
  });
  const receipt = createFilingReceipt({
    ...scope,
    filingReceiptId: 'filing_receipt_001',
    filingPreparationId: filingPreparation.filingPreparationId,
    period: '2026-07',
    uploadedBy: 'user_accountant'
  });

  assert.equal(accountBook.modelVersion, ACCOUNTING_DOMAIN_MODEL_VERSION);
  assert.equal(period.status, 'open');
  assert.equal(chart.subjects.length, 2);
  assert.equal(chart.subjects[0].normalBalance, 'debit');
  assert.equal(ocrResult.confidenceBasisPoints, 9200);
  assert.equal(draft.totals.balanced, true);
  assert.equal(entry.status, 'posted');
  assert.equal(ledgerEntry.debitCents, 120000);
  assert.equal(statement.status, 'draft');
  assert.equal(filingPreparation.status, 'draft');
  assert.equal(receipt.receiptType, 'external_filing_receipt');
  assertSameAccountingScope(accountBook, entry);
});

test('accounting domain model rejects cross-tenant and cross-book scope mismatches', () => {
  const scope = accountingScope();
  const accountBook = createAccountBook({ ...scope, name: 'A账套' });
  const otherTenantBook = createAccountBook({
    ...scope,
    tenantId: 'tenant_other',
    organizationId: 'tenant_other',
    name: 'B账套'
  });
  const otherBook = createAccountBook({
    ...scope,
    accountBookId: 'book_other',
    name: 'C账套'
  });

  assert.throws(() => assertSameAccountingScope(accountBook, otherTenantBook), /ACCOUNTING_SCOPE_MISMATCH/);
  assert.throws(() => assertSameAccountingScope(accountBook, otherBook), /ACCOUNTING_SCOPE_MISMATCH/);
});

test('accounting domain model rejects invalid money and unbalanced vouchers', () => {
  const scope = accountingScope();
  assert.throws(() => createVoucherDraft({
    ...scope,
    voucherDraftId: 'voucher_draft_invalid_float',
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: '小数分录',
    lines: [
      debit('1002', '银行存款', 10000.5),
      credit('6001', '主营业务收入', 10000.5)
    ]
  }), /INVALID_LINE_0_DEBIT_CENTS/);

  assert.throws(() => createVoucherDraft({
    ...scope,
    voucherDraftId: 'voucher_draft_unbalanced',
    period: '2026-07',
    occurredAt: '2026-07-06',
    summary: '不平衡凭证',
    lines: [
      debit('1002', '银行存款', 10000),
      credit('6001', '主营业务收入', 9999)
    ]
  }), /VOUCHER_DRAFT_NOT_BALANCED/);
});

test('accounting domain model keeps subject category and normal balance deterministic', () => {
  const scope = accountingScope();
  const asset = createAccountSubject({ ...scope, accountCode: '1002', accountName: '银行存款' });
  const liability = createAccountSubject({ ...scope, accountCode: '2202', accountName: '应付账款' });
  const revenue = createAccountSubject({ ...scope, accountCode: '6001', accountName: '主营业务收入' });
  const expense = createAccountSubject({ ...scope, accountCode: '6602', accountName: '管理费用' });

  assert.equal(asset.category, 'asset');
  assert.equal(asset.normalBalance, 'debit');
  assert.equal(liability.category, 'liability');
  assert.equal(liability.normalBalance, 'credit');
  assert.equal(revenue.category, 'revenue');
  assert.equal(revenue.normalBalance, 'credit');
  assert.equal(expense.category, 'expense');
  assert.equal(expense.normalBalance, 'debit');
});

test('voucher totals can be computed without creating a posted entry', () => {
  const totals = voucherTotals([
    debit('1002', '银行存款', 90000),
    credit('6001', '主营业务收入', 90000)
  ]);

  assert.deepEqual(totals, {
    debitTotalCents: 90000,
    creditTotalCents: 90000,
    differenceCents: 0,
    balanced: true
  });
});

function accountingScope() {
  return {
    tenantId: 'tenant_demo',
    organizationId: 'tenant_demo',
    accountBookId: 'book_lianhe',
    enterpriseId: 'enterprise_lianhe'
  };
}

function debit(accountCode, accountName, debitCents) {
  return { accountCode, accountName, debitCents, creditCents: 0 };
}

function credit(accountCode, accountName, creditCents) {
  return { accountCode, accountName, debitCents: 0, creditCents };
}
