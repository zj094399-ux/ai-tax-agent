import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAccountingVoucher,
  buildTrialBalance,
  createAccountBook,
  generateFinancialStatements,
  validateVoucher
} from './accounting/report-engine.js';

test('accounting report engine generates trial balance and three statements from reviewed vouchers', () => {
  const accountBook = createFixtureBook();
  const vouchers = [
    buildAccountingVoucher({
      ...scope(),
      id: 'voucher_revenue_001',
      period: '2026-06',
      occurredAt: '2026-06-10',
      voucherNo: '记-001',
      summary: '确认咨询服务收入',
      status: 'approved',
      reviewStatus: 'approved',
      lines: [
        debit('1002', '银行存款', 100000),
        credit('6001', '主营业务收入', 100000)
      ],
      createdBy: 'user_accountant'
    }),
    buildAccountingVoucher({
      ...scope(),
      id: 'voucher_cost_001',
      period: '2026-06',
      occurredAt: '2026-06-11',
      voucherNo: '记-002',
      summary: '支付办公服务费',
      status: 'posted',
      reviewStatus: 'approved',
      lines: [
        debit('6602', '管理费用', 30000),
        credit('1002', '银行存款', 30000)
      ],
      createdBy: 'user_accountant'
    })
  ];

  const statements = generateFinancialStatements({
    accountBook,
    period: '2026-06',
    openingBalances: [
      { ...scope(), period: '2026-05', accountCode: '1002', accountName: '银行存款', debitCents: 500000, creditCents: 0 },
      { ...scope(), period: '2026-05', accountCode: '4001', accountName: '实收资本', debitCents: 0, creditCents: 500000 }
    ],
    vouchers
  });

  assert.equal(statements.trialBalance.balanced, true);
  assert.equal(statements.trialBalance.totals.periodDebitCents, 130000);
  assert.equal(statements.trialBalance.totals.periodCreditCents, 130000);
  assert.equal(lineAmount(statements.incomeStatement, 'operatingRevenue'), 100000);
  assert.equal(lineAmount(statements.incomeStatement, 'administrativeExpenses'), 30000);
  assert.equal(lineAmount(statements.incomeStatement, 'netProfit'), 70000);
  assert.equal(lineAmount(statements.balanceSheet, 'monetaryFunds'), 570000);
  assert.equal(lineAmount(statements.balanceSheet, 'paidInCapital'), 500000);
  assert.equal(lineAmount(statements.balanceSheet, 'currentYearProfit'), 70000);
  assert.equal(statements.balanceSheet.totals.balanced, true);
  assert.equal(lineAmount(statements.cashFlowStatement, 'cashReceivedFromSales'), 100000);
  assert.equal(lineAmount(statements.cashFlowStatement, 'cashPaidForGoodsAndServices'), 30000);
  assert.equal(lineAmount(statements.cashFlowStatement, 'netCashFlowFromOperatingActivities'), 70000);
});

test('accounting voucher requires balanced debit and credit entries', () => {
  assert.throws(() => buildAccountingVoucher({
    ...scope(),
    id: 'voucher_unbalanced',
    period: '2026-06',
    occurredAt: '2026-06-12',
    summary: '不平衡凭证',
    lines: [
      debit('1002', '银行存款', 100000),
      credit('6001', '主营业务收入', 99999)
    ]
  }), /VOUCHER_NOT_BALANCED/);

  const validation = validateVoucher({
    lines: [
      debit('1002', '银行存款', 100000),
      credit('6001', '主营业务收入', 99999)
    ]
  });
  assert.equal(validation.balanced, false);
  assert.equal(validation.differenceCents, 1);
});

test('draft vouchers are visible as drafts but do not enter reports before review', () => {
  const accountBook = createFixtureBook();
  const approvedVoucher = buildAccountingVoucher({
    ...scope(),
    id: 'voucher_approved',
    period: '2026-06',
    occurredAt: '2026-06-12',
    summary: '已审核收入',
    status: 'approved',
    lines: [
      debit('1002', '银行存款', 80000),
      credit('6001', '主营业务收入', 80000)
    ]
  });
  const draftVoucher = buildAccountingVoucher({
    ...scope(),
    id: 'voucher_draft',
    period: '2026-06',
    occurredAt: '2026-06-13',
    summary: '待审核收入草稿',
    status: 'draft',
    lines: [
      debit('1002', '银行存款', 50000),
      credit('6001', '主营业务收入', 50000)
    ]
  });

  const trialBalance = buildTrialBalance({
    accountBook,
    period: '2026-06',
    vouchers: [approvedVoucher, draftVoucher]
  });

  assert.equal(trialBalance.totals.periodDebitCents, 80000);
  assert.equal(trialBalance.totals.periodCreditCents, 80000);
});

test('accounting report engine rejects cross-tenant and cross-book entries', () => {
  const accountBook = createFixtureBook();
  const crossTenantVoucher = buildAccountingVoucher({
    ...scope(),
    tenantId: 'tenant_other',
    id: 'voucher_cross_tenant',
    period: '2026-06',
    occurredAt: '2026-06-14',
    summary: '其他租户凭证',
    status: 'approved',
    lines: [
      debit('1002', '银行存款', 10000),
      credit('6001', '主营业务收入', 10000)
    ]
  });

  assert.throws(() => buildTrialBalance({
    accountBook,
    period: '2026-06',
    vouchers: [crossTenantVoucher]
  }), /VOUCHER_SCOPE_MISMATCH/);
});

test('accounting report engine rejects non-integer money values', () => {
  assert.throws(() => buildAccountingVoucher({
    ...scope(),
    id: 'voucher_float_money',
    period: '2026-06',
    occurredAt: '2026-06-15',
    summary: '小数金额凭证',
    lines: [
      debit('1002', '银行存款', 10000.5),
      credit('6001', '主营业务收入', 10000.5)
    ]
  }), /INVALID_LINE_0_DEBIT_CENTS/);
});

function createFixtureBook() {
  return createAccountBook({
    ...scope(),
    name: '云帆科技账套'
  });
}

function scope() {
  return {
    tenantId: 'tenant_demo',
    accountBookId: 'book_yunfan',
    enterpriseId: 'enterprise_yunfan'
  };
}

function debit(accountCode, accountName, debitCents) {
  return { accountCode, accountName, debitCents, creditCents: 0 };
}

function credit(accountCode, accountName, creditCents) {
  return { accountCode, accountName, debitCents: 0, creditCents };
}

function lineAmount(statement, code) {
  return statement.lines.find((line) => line.code === code)?.amountCents;
}
