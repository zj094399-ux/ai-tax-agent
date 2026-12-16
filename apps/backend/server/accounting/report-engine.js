export const ACCOUNTING_REPORT_ENGINE_VERSION = '2026-07-06.p7-02-00.accounting-report-engine.v1';

export const ACCOUNTING_REPORT_STATUS = Object.freeze({
  DRAFT: 'draft',
  PENDING_REVIEW: 'pending_review',
  CONFIRMED: 'confirmed',
  ARCHIVED: 'archived'
});

export const DEFAULT_ACCOUNTING_REPORT_MAPPINGS = Object.freeze([
  reportMapping('1001', 'balance_sheet', 'monetaryFunds', 'asset'),
  reportMapping('1002', 'balance_sheet', 'monetaryFunds', 'asset'),
  reportMapping('1122', 'balance_sheet', 'accountsReceivable', 'asset'),
  reportMapping('1405', 'balance_sheet', 'inventory', 'asset'),
  reportMapping('1601', 'balance_sheet', 'fixedAssets', 'asset'),
  reportMapping('2202', 'balance_sheet', 'accountsPayable', 'liability'),
  reportMapping('2211', 'balance_sheet', 'employeeBenefitsPayable', 'liability'),
  reportMapping('2221', 'balance_sheet', 'taxesPayable', 'liability'),
  reportMapping('4001', 'balance_sheet', 'paidInCapital', 'equity'),
  reportMapping('4103', 'balance_sheet', 'retainedEarnings', 'equity'),
  reportMapping('6001', 'income_statement', 'operatingRevenue', 'revenue'),
  reportMapping('6051', 'income_statement', 'operatingRevenue', 'revenue'),
  reportMapping('6401', 'income_statement', 'operatingCosts', 'expense'),
  reportMapping('6601', 'income_statement', 'sellingExpenses', 'expense'),
  reportMapping('6602', 'income_statement', 'administrativeExpenses', 'expense'),
  reportMapping('6603', 'income_statement', 'financeExpenses', 'expense'),
  reportMapping('6711', 'income_statement', 'nonOperatingExpenses', 'expense'),
  reportMapping('6801', 'income_statement', 'incomeTaxExpense', 'expense')
]);

export function createAccountBook(input = {}) {
  const accountBook = {
    tenantId: requiredText(input.tenantId, 'TENANT_ID', 80),
    accountBookId: requiredText(input.accountBookId, 'ACCOUNT_BOOK_ID', 80),
    enterpriseId: requiredText(input.enterpriseId, 'ENTERPRISE_ID', 80),
    name: requiredText(input.name || '客户账套', 'ACCOUNT_BOOK_NAME', 120),
    accountingStandard: cleanText(input.accountingStandard || 'small_business_accounting_standard', 80),
    baseCurrency: cleanText(input.baseCurrency || 'CNY', 12),
    status: cleanText(input.status || 'active', 40),
    engineVersion: ACCOUNTING_REPORT_ENGINE_VERSION
  };
  return deepFreeze(accountBook);
}

export function buildAccountingVoucher(input = {}) {
  const voucher = {
    id: requiredText(input.id, 'VOUCHER_ID', 80),
    tenantId: requiredText(input.tenantId, 'TENANT_ID', 80),
    accountBookId: requiredText(input.accountBookId, 'ACCOUNT_BOOK_ID', 80),
    enterpriseId: requiredText(input.enterpriseId, 'ENTERPRISE_ID', 80),
    period: normalizePeriod(input.period),
    occurredAt: normalizeDate(input.occurredAt),
    voucherNo: cleanText(input.voucherNo || '', 60),
    summary: requiredText(input.summary, 'SUMMARY', 240),
    status: cleanText(input.status || 'draft', 40),
    reviewStatus: cleanText(input.reviewStatus || 'not_submitted', 40),
    sourceDocumentIds: normalizeIdList(input.sourceDocumentIds || []),
    lines: normalizeVoucherLines(input.lines || []),
    createdBy: cleanText(input.createdBy || '', 80),
    engineVersion: ACCOUNTING_REPORT_ENGINE_VERSION
  };
  const validation = validateVoucher(voucher);
  if (!validation.balanced) throw codedError('VOUCHER_NOT_BALANCED');
  return deepFreeze(voucher);
}

export function validateVoucher(voucher = {}) {
  const lines = normalizeVoucherLines(voucher.lines || []);
  const debitTotalCents = lines.reduce((total, line) => total + line.debitCents, 0);
  const creditTotalCents = lines.reduce((total, line) => total + line.creditCents, 0);
  return {
    balanced: debitTotalCents === creditTotalCents,
    debitTotalCents,
    creditTotalCents,
    differenceCents: debitTotalCents - creditTotalCents
  };
}

export function buildTrialBalance(input = {}) {
  const accountBook = normalizeAccountBook(input.accountBook);
  const period = normalizePeriod(input.period);
  const includeStatuses = normalizeStatuses(input.includeStatuses || ['approved', 'posted']);
  const rows = new Map();

  for (const opening of input.openingBalances || []) {
    assertSameScope(accountBook, opening, period, 'OPENING_BALANCE_SCOPE_MISMATCH', { allowPreviousPeriod: true });
    const row = getTrialBalanceRow(rows, opening.accountCode, opening.accountName);
    row.openingDebitCents += nonNegativeIntegerCents(opening.debitCents || 0, 'OPENING_DEBIT_CENTS');
    row.openingCreditCents += nonNegativeIntegerCents(opening.creditCents || 0, 'OPENING_CREDIT_CENTS');
  }

  for (const voucher of input.vouchers || []) {
    assertSameScope(accountBook, voucher, period, 'VOUCHER_SCOPE_MISMATCH');
    if (!includeStatuses.has(voucher.status)) continue;
    const validation = validateVoucher(voucher);
    if (!validation.balanced) throw codedError('VOUCHER_NOT_BALANCED');
    for (const line of voucher.lines || []) {
      const row = getTrialBalanceRow(rows, line.accountCode, line.accountName);
      row.periodDebitCents += integerCents(line.debitCents || 0, 'PERIOD_DEBIT_CENTS');
      row.periodCreditCents += integerCents(line.creditCents || 0, 'PERIOD_CREDIT_CENTS');
      row.entries.push({
        voucherId: voucher.id,
        voucherNo: voucher.voucherNo || '',
        occurredAt: voucher.occurredAt,
        summary: voucher.summary,
        debitCents: line.debitCents,
        creditCents: line.creditCents
      });
    }
  }

  const balances = [...rows.values()]
    .map(finalizeTrialBalanceRow)
    .sort((left, right) => left.accountCode.localeCompare(right.accountCode));
  const totals = balances.reduce((result, row) => {
    result.openingDebitCents += row.openingDebitCents;
    result.openingCreditCents += row.openingCreditCents;
    result.periodDebitCents += row.periodDebitCents;
    result.periodCreditCents += row.periodCreditCents;
    result.closingDebitCents += row.closingDebitCents;
    result.closingCreditCents += row.closingCreditCents;
    return result;
  }, zeroTrialBalanceTotals());

  return deepFreeze({
    tenantId: accountBook.tenantId,
    accountBookId: accountBook.accountBookId,
    enterpriseId: accountBook.enterpriseId,
    period,
    balanced: totals.periodDebitCents === totals.periodCreditCents,
    totals,
    rows: balances,
    engineVersion: ACCOUNTING_REPORT_ENGINE_VERSION
  });
}

export function generateFinancialStatements(input = {}) {
  const accountBook = normalizeAccountBook(input.accountBook);
  const period = normalizePeriod(input.period);
  const trialBalance = buildTrialBalance({
    accountBook,
    period,
    openingBalances: input.openingBalances || [],
    vouchers: input.vouchers || [],
    includeStatuses: input.includeStatuses || ['approved', 'posted']
  });
  const mappings = input.mappings || DEFAULT_ACCOUNTING_REPORT_MAPPINGS;
  const incomeStatement = buildIncomeStatement(trialBalance, mappings);
  const balanceSheet = buildBalanceSheet(trialBalance, incomeStatement, mappings);
  const cashFlowStatement = buildCashFlowStatement({
    accountBook,
    period,
    vouchers: input.vouchers || [],
    includeStatuses: input.includeStatuses || ['approved', 'posted']
  });

  return deepFreeze({
    tenantId: accountBook.tenantId,
    accountBookId: accountBook.accountBookId,
    enterpriseId: accountBook.enterpriseId,
    period,
    status: ACCOUNTING_REPORT_STATUS.DRAFT,
    reviewStatus: 'not_submitted',
    trialBalance,
    balanceSheet,
    incomeStatement,
    cashFlowStatement,
    engineVersion: ACCOUNTING_REPORT_ENGINE_VERSION
  });
}

function buildIncomeStatement(trialBalance, mappings) {
  const operatingRevenueCents = statementAmount(trialBalance, mappings, 'income_statement', 'operatingRevenue');
  const operatingCostsCents = statementAmount(trialBalance, mappings, 'income_statement', 'operatingCosts');
  const sellingExpensesCents = statementAmount(trialBalance, mappings, 'income_statement', 'sellingExpenses');
  const administrativeExpensesCents = statementAmount(trialBalance, mappings, 'income_statement', 'administrativeExpenses');
  const financeExpensesCents = statementAmount(trialBalance, mappings, 'income_statement', 'financeExpenses');
  const nonOperatingExpensesCents = statementAmount(trialBalance, mappings, 'income_statement', 'nonOperatingExpenses');
  const incomeTaxExpenseCents = statementAmount(trialBalance, mappings, 'income_statement', 'incomeTaxExpense');
  const operatingProfitCents = operatingRevenueCents
    - operatingCostsCents
    - sellingExpensesCents
    - administrativeExpensesCents
    - financeExpensesCents;
  const totalProfitCents = operatingProfitCents - nonOperatingExpensesCents;
  const netProfitCents = totalProfitCents - incomeTaxExpenseCents;

  return {
    statement: 'income_statement',
    period: trialBalance.period,
    lines: [
      reportLine('operatingRevenue', '营业收入', operatingRevenueCents),
      reportLine('operatingCosts', '营业成本', operatingCostsCents),
      reportLine('sellingExpenses', '销售费用', sellingExpensesCents),
      reportLine('administrativeExpenses', '管理费用', administrativeExpensesCents),
      reportLine('financeExpenses', '财务费用', financeExpensesCents),
      reportLine('operatingProfit', '营业利润', operatingProfitCents),
      reportLine('nonOperatingExpenses', '营业外支出', nonOperatingExpensesCents),
      reportLine('totalProfit', '利润总额', totalProfitCents),
      reportLine('incomeTaxExpense', '所得税费用', incomeTaxExpenseCents),
      reportLine('netProfit', '净利润', netProfitCents)
    ],
    totals: { operatingProfitCents, totalProfitCents, netProfitCents }
  };
}

function buildBalanceSheet(trialBalance, incomeStatement, mappings) {
  const monetaryFundsCents = statementAmount(trialBalance, mappings, 'balance_sheet', 'monetaryFunds');
  const accountsReceivableCents = statementAmount(trialBalance, mappings, 'balance_sheet', 'accountsReceivable');
  const inventoryCents = statementAmount(trialBalance, mappings, 'balance_sheet', 'inventory');
  const fixedAssetsCents = statementAmount(trialBalance, mappings, 'balance_sheet', 'fixedAssets');
  const accountsPayableCents = statementAmount(trialBalance, mappings, 'balance_sheet', 'accountsPayable');
  const employeeBenefitsPayableCents = statementAmount(trialBalance, mappings, 'balance_sheet', 'employeeBenefitsPayable');
  const taxesPayableCents = statementAmount(trialBalance, mappings, 'balance_sheet', 'taxesPayable');
  const paidInCapitalCents = statementAmount(trialBalance, mappings, 'balance_sheet', 'paidInCapital');
  const retainedEarningsCents = statementAmount(trialBalance, mappings, 'balance_sheet', 'retainedEarnings');
  const currentYearProfitCents = lineAmount(incomeStatement, 'netProfit');
  const totalAssetsCents = monetaryFundsCents + accountsReceivableCents + inventoryCents + fixedAssetsCents;
  const totalLiabilitiesCents = accountsPayableCents + employeeBenefitsPayableCents + taxesPayableCents;
  const totalEquityCents = paidInCapitalCents + retainedEarningsCents + currentYearProfitCents;
  const totalLiabilitiesAndEquityCents = totalLiabilitiesCents + totalEquityCents;

  return {
    statement: 'balance_sheet',
    period: trialBalance.period,
    lines: [
      reportLine('monetaryFunds', '货币资金', monetaryFundsCents),
      reportLine('accountsReceivable', '应收账款', accountsReceivableCents),
      reportLine('inventory', '存货', inventoryCents),
      reportLine('fixedAssets', '固定资产', fixedAssetsCents),
      reportLine('totalAssets', '资产总计', totalAssetsCents),
      reportLine('accountsPayable', '应付账款', accountsPayableCents),
      reportLine('employeeBenefitsPayable', '应付职工薪酬', employeeBenefitsPayableCents),
      reportLine('taxesPayable', '应交税费', taxesPayableCents),
      reportLine('totalLiabilities', '负债合计', totalLiabilitiesCents),
      reportLine('paidInCapital', '实收资本', paidInCapitalCents),
      reportLine('retainedEarnings', '未分配利润', retainedEarningsCents),
      reportLine('currentYearProfit', '本年利润', currentYearProfitCents),
      reportLine('totalEquity', '所有者权益合计', totalEquityCents),
      reportLine('totalLiabilitiesAndEquity', '负债和所有者权益总计', totalLiabilitiesAndEquityCents)
    ],
    totals: {
      totalAssetsCents,
      totalLiabilitiesCents,
      totalEquityCents,
      totalLiabilitiesAndEquityCents,
      differenceCents: totalAssetsCents - totalLiabilitiesAndEquityCents,
      balanced: totalAssetsCents === totalLiabilitiesAndEquityCents
    }
  };
}

function buildCashFlowStatement({ accountBook, period, vouchers, includeStatuses }) {
  const statuses = normalizeStatuses(includeStatuses);
  const totals = {
    cashReceivedFromSalesCents: 0,
    cashReceivedFromOtherOperatingActivitiesCents: 0,
    cashPaidForGoodsAndServicesCents: 0,
    cashPaidToEmployeesCents: 0,
    cashPaidForTaxesCents: 0,
    cashPaidForOtherOperatingActivitiesCents: 0
  };
  for (const voucher of vouchers || []) {
    assertSameScope(accountBook, voucher, period, 'VOUCHER_SCOPE_MISMATCH');
    if (!statuses.has(voucher.status)) continue;
    for (const line of voucher.lines || []) {
      if (!isCashAccount(line.accountCode)) continue;
      const cashDeltaCents = nonNegativeIntegerCents(line.debitCents || 0, 'CASH_DEBIT_CENTS')
        - nonNegativeIntegerCents(line.creditCents || 0, 'CASH_CREDIT_CENTS');
      if (cashDeltaCents > 0) {
        if (voucher.lines.some((item) => isSalesOrReceivableAccount(item.accountCode))) {
          totals.cashReceivedFromSalesCents += cashDeltaCents;
        } else {
          totals.cashReceivedFromOtherOperatingActivitiesCents += cashDeltaCents;
        }
      }
      if (cashDeltaCents < 0) {
        const paidCents = Math.abs(cashDeltaCents);
        if (voucher.lines.some((item) => isTaxAccount(item.accountCode))) {
          totals.cashPaidForTaxesCents += paidCents;
        } else if (voucher.lines.some((item) => isEmployeeAccount(item.accountCode))) {
          totals.cashPaidToEmployeesCents += paidCents;
        } else if (voucher.lines.some((item) => isCostExpenseOrPayableAccount(item.accountCode))) {
          totals.cashPaidForGoodsAndServicesCents += paidCents;
        } else {
          totals.cashPaidForOtherOperatingActivitiesCents += paidCents;
        }
      }
    }
  }
  const cashInflowsCents = totals.cashReceivedFromSalesCents
    + totals.cashReceivedFromOtherOperatingActivitiesCents;
  const cashOutflowsCents = totals.cashPaidForGoodsAndServicesCents
    + totals.cashPaidToEmployeesCents
    + totals.cashPaidForTaxesCents
    + totals.cashPaidForOtherOperatingActivitiesCents;
  const netCashFlowFromOperatingActivitiesCents = cashInflowsCents - cashOutflowsCents;
  return {
    statement: 'cash_flow_statement',
    period,
    lines: [
      reportLine('cashReceivedFromSales', '销售商品、提供劳务收到的现金', totals.cashReceivedFromSalesCents),
      reportLine('cashReceivedFromOtherOperatingActivities', '收到其他与经营活动有关的现金', totals.cashReceivedFromOtherOperatingActivitiesCents),
      reportLine('cashPaidForGoodsAndServices', '购买商品、接受劳务支付的现金', totals.cashPaidForGoodsAndServicesCents),
      reportLine('cashPaidToEmployees', '支付给职工以及为职工支付的现金', totals.cashPaidToEmployeesCents),
      reportLine('cashPaidForTaxes', '支付的各项税费', totals.cashPaidForTaxesCents),
      reportLine('cashPaidForOtherOperatingActivities', '支付其他与经营活动有关的现金', totals.cashPaidForOtherOperatingActivitiesCents),
      reportLine('netCashFlowFromOperatingActivities', '经营活动产生的现金流量净额', netCashFlowFromOperatingActivitiesCents),
      reportLine('netCashIncrease', '现金及现金等价物净增加额', netCashFlowFromOperatingActivitiesCents)
    ],
    totals: { cashInflowsCents, cashOutflowsCents, netCashFlowFromOperatingActivitiesCents }
  };
}

function statementAmount(trialBalance, mappings, statement, lineItem) {
  return trialBalance.rows
    .filter((row) => findMapping(mappings, row.accountCode, statement, lineItem))
    .reduce((total, row) => total + rowAmountForStatement(row, statement), 0);
}

function rowAmountForStatement(row, statement) {
  if (statement === 'income_statement') {
    if (row.normalBalance === 'credit') return row.periodCreditCents - row.periodDebitCents;
    return row.periodDebitCents - row.periodCreditCents;
  }
  if (row.normalBalance === 'credit') return row.closingCreditCents - row.closingDebitCents;
  return row.closingDebitCents - row.closingCreditCents;
}

function findMapping(mappings, accountCode, statement, lineItem) {
  const candidates = mappings
    .filter((mapping) => mapping.statement === statement
      && mapping.lineItem === lineItem
      && String(accountCode).startsWith(mapping.codePrefix))
    .sort((left, right) => right.codePrefix.length - left.codePrefix.length);
  return candidates[0] || null;
}

function getTrialBalanceRow(rows, accountCodeInput, accountNameInput) {
  const accountCode = requiredText(accountCodeInput, 'ACCOUNT_CODE', 40);
  const accountName = requiredText(accountNameInput || accountCode, 'ACCOUNT_NAME', 120);
  const existing = rows.get(accountCode);
  if (existing) return existing;
  const row = {
    accountCode,
    accountName,
    normalBalance: inferNormalBalance(accountCode),
    openingDebitCents: 0,
    openingCreditCents: 0,
    periodDebitCents: 0,
    periodCreditCents: 0,
    closingDebitCents: 0,
    closingCreditCents: 0,
    entries: []
  };
  rows.set(accountCode, row);
  return row;
}

function finalizeTrialBalanceRow(row) {
  const debitSideCents = row.openingDebitCents + row.periodDebitCents;
  const creditSideCents = row.openingCreditCents + row.periodCreditCents;
  const netDebitCents = debitSideCents - creditSideCents;
  row.closingDebitCents = netDebitCents > 0 ? netDebitCents : 0;
  row.closingCreditCents = netDebitCents < 0 ? Math.abs(netDebitCents) : 0;
  return row;
}

function normalizeVoucherLines(lines) {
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
      sourceDocumentId: cleanText(line.sourceDocumentId || '', 80)
    };
  });
}

function normalizeIdList(value) {
  if (!Array.isArray(value)) throw codedError('INVALID_ID_LIST');
  return value.map((item) => requiredText(item, 'SOURCE_DOCUMENT_ID', 80)).slice(0, 100);
}

function normalizeStatuses(value) {
  if (!Array.isArray(value)) throw codedError('INVALID_STATUS_LIST');
  return new Set(value.map((item) => requiredText(item, 'STATUS', 40)));
}

function normalizeAccountBook(accountBook) {
  return createAccountBook(accountBook || {});
}

function assertSameScope(accountBook, item, period, code, options = {}) {
  if (item.tenantId !== accountBook.tenantId
    || item.accountBookId !== accountBook.accountBookId
    || item.enterpriseId !== accountBook.enterpriseId) {
    throw codedError(code);
  }
  if (!options.allowPreviousPeriod && normalizePeriod(item.period) !== period) throw codedError(code);
}

function inferNormalBalance(accountCode) {
  const text = String(accountCode || '');
  if (/^(2|4|6001|6051|6301)/.test(text)) return 'credit';
  return 'debit';
}

function isCashAccount(accountCode) {
  return /^100[12]/.test(String(accountCode || ''));
}

function isSalesOrReceivableAccount(accountCode) {
  return /^(6001|6051|1122)/.test(String(accountCode || ''));
}

function isTaxAccount(accountCode) {
  return /^2221/.test(String(accountCode || ''));
}

function isEmployeeAccount(accountCode) {
  return /^2211/.test(String(accountCode || ''));
}

function isCostExpenseOrPayableAccount(accountCode) {
  return /^(5|6401|660|6711|2202)/.test(String(accountCode || ''));
}

function lineAmount(statement, lineItem) {
  return statement.lines.find((line) => line.code === lineItem)?.amountCents || 0;
}

function reportLine(code, label, amountCents) {
  return { code, label, amountCents: integerCents(amountCents, `${code.toUpperCase()}_CENTS`) };
}

function reportMapping(codePrefix, statement, lineItem, category) {
  return Object.freeze({ codePrefix, statement, lineItem, category });
}

function zeroTrialBalanceTotals() {
  return {
    openingDebitCents: 0,
    openingCreditCents: 0,
    periodDebitCents: 0,
    periodCreditCents: 0,
    closingDebitCents: 0,
    closingCreditCents: 0
  };
}

function normalizeDate(value) {
  const text = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw codedError('INVALID_DATE');
  return text;
}

function normalizePeriod(value) {
  const text = String(value || '').trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(text)) throw codedError('INVALID_PERIOD');
  return text;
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

function integerCents(value, field) {
  if (!Number.isSafeInteger(value)) throw codedError(`INVALID_${field}`);
  return value;
}

function nonNegativeIntegerCents(value, field) {
  const cents = integerCents(value, field);
  if (cents < 0) throw codedError(`INVALID_${field}`);
  return cents;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}
