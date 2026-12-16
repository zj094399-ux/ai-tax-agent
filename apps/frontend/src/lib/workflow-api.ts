import { capacityErrorMessage, fetchWithCapacityRetry } from './capacity-fetch';

const IDEMPOTENT_WORKFLOW_PATHS = new Set([
  '/api/accounting/account-books/list',
  '/api/accounting/account-books/overview',
  '/api/accounting/documents/list',
  '/api/accounting/vouchers/list',
  '/api/accounting/posting-requests/list',
  '/api/accounting/ledger'
]);

export type AccountingAllowedAction = 'update' | 'submit_review' | 'review' | 'request_posting';

export type AccountingLine = {
  lineNo?: number;
  accountCode: string;
  accountName: string;
  debitCents: number;
  creditCents: number;
};

export type AccountingAccountBook = {
  accountBookId: string;
  enterpriseId: string;
  name: string;
  currentPeriod?: string | null;
  status?: string;
};

export type AccountingVoucherDraft = {
  voucherDraftId: string;
  enterpriseId: string;
  accountBookId: string;
  period: string;
  occurredAt: string;
  summary: string;
  status: string;
  reviewStatus: string;
  sourceDocumentIds: string[];
  sourceSuggestionId?: string;
  lines: AccountingLine[];
  createdBy: string;
  reviewedBy?: string;
  reviewComment?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  allowedActions: AccountingAllowedAction[];
};

export type AccountingVoucherEntry = {
  voucherEntryId: string;
  voucherDraftId?: string;
  enterpriseId: string;
  accountBookId: string;
  period: string;
  occurredAt: string;
  voucherNo: string;
  summary: string;
  status: string;
  lines: AccountingLine[];
  postedAt?: string;
};

export type AccountingEvent = {
  eventId: string;
  enterpriseId?: string | null;
  accountBookId?: string;
  actorUserId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  details?: Record<string, unknown>;
  createdAt: string;
};

export type AccountingDocument = {
  documentId: string;
  enterpriseId: string;
  accountBookId: string;
  attachmentId?: string;
  fileName: string;
  documentType?: string;
  period?: string | null;
  uploadedAt?: string;
};

export type PostingRequest = {
  approvalRequestId: string;
  enterpriseId: string;
  accountBookId: string;
  status: string;
  version: number;
  requestedBy: string;
  decisionReason?: string;
  canReview: boolean;
  canPost: boolean;
  createdAt: string;
  businessCommand: {
    businessCommandId: string;
    requestedBy: string;
    status: string;
    riskLevel: string;
    resourceId: string;
  };
  voucherDraft: AccountingVoucherDraft | null;
};

export type AccountingBookFacts = {
  accountBook: AccountingAccountBook;
  voucherDrafts: AccountingVoucherDraft[];
  voucherEntries: AccountingVoucherEntry[];
  events: AccountingEvent[];
  documents: AccountingDocument[];
  postingRequests: PostingRequest[];
};

export type OperatorAccountingFacts = {
  accountBooks: AccountingAccountBook[];
  books: AccountingBookFacts[];
};

export type AccountingLedger = {
  generalLedger: Array<{
    accountCode: string;
    accountName: string;
    debitCents: number;
    creditCents: number;
    balanceCents: number;
  }>;
  detailLedger: Array<{
    occurredAt: string;
    summary: string;
    accountCode: string;
    accountName: string;
    debitCents: number;
    creditCents: number;
  }>;
};

export type AccountingTrialBalance = {
  trialBalanceId: string;
  enterpriseId: string;
  accountBookId: string;
  period: string;
  status: string;
  balanced: boolean;
  totals?: {
    debitTotalCents?: number;
    creditTotalCents?: number;
    periodDebitCents?: number;
    periodCreditCents?: number;
  };
  rows: Array<{
    accountCode: string;
    accountName: string;
    openingDebitCents?: number;
    openingCreditCents?: number;
    debitCents: number;
    creditCents: number;
    closingDebitCents?: number;
    closingCreditCents?: number;
  }>;
};

export type AccountingFinancialStatement = {
  statementId: string;
  statementType: string;
  period: string;
  status: string;
  trialBalanceId?: string;
  lines: Array<{ code: string; label: string; amountCents: number }>;
  totals?: Record<string, number>;
};

export type AccountingFilingCheck = {
  code: string;
  label: string;
  status: 'pass' | 'fail';
  detail: string;
};

export type AccountingFilingPreparation = {
  filingPreparationId: string;
  enterpriseId: string;
  accountBookId: string;
  period: string;
  filingType: string;
  status: string;
  statementIds: string[];
  documentIds: string[];
  riskCodes: string[];
  checks?: AccountingFilingCheck[];
};

export type AccountingFilingReceipt = {
  filingReceiptId: string;
  filingPreparationId: string;
  receiptType: string;
  attachmentId: string;
  archiveNote?: string;
};

export type AccountingBookDetail = {
  ledger: AccountingLedger;
  latestTrialBalance: AccountingTrialBalance | null;
  latestStatements: Record<string, AccountingFinancialStatement>;
  counts: {
    documents: number;
    voucherDrafts: number;
    voucherEntries: number;
    ledgerEntries: number;
    financialStatements: number;
    filingPreparations: number;
  };
};

export class WorkflowApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string
  ) {
    super(message);
  }
}

export async function loadOperatorAccountingFacts(signal?: AbortSignal): Promise<OperatorAccountingFacts> {
  const overview = await postWorkflowApi<{
    accountBooks?: AccountingAccountBook[];
    books?: AccountingBookFacts[];
  }>(
    '/api/accounting/operator-overview',
    {},
    signal
  );
  return { accountBooks: overview.accountBooks ?? [], books: overview.books ?? [] };
}

export async function loadAccountingBookDetail(
  accountBook: AccountingAccountBook,
  period: string,
  signal?: AbortSignal
): Promise<AccountingBookDetail> {
  const scope = {
    enterpriseId: accountBook.enterpriseId,
    accountBookId: accountBook.accountBookId,
    period
  };
  const [ledger, overview] = await Promise.all([
    postWorkflowApi<AccountingLedger>('/api/accounting/ledger', scope, signal),
    postWorkflowApi<{
      latestTrialBalance?: AccountingTrialBalance | null;
      latestStatements?: AccountingBookDetail['latestStatements'];
      counts?: Partial<AccountingBookDetail['counts']>;
    }>(
      '/api/accounting/account-books/overview',
      scope,
      signal
    )
  ]);
  return {
    ledger,
    latestTrialBalance: overview.latestTrialBalance ?? null,
    latestStatements: overview.latestStatements ?? {},
    counts: {
      documents: Number(overview.counts?.documents || 0),
      voucherDrafts: Number(overview.counts?.voucherDrafts || 0),
      voucherEntries: Number(overview.counts?.voucherEntries || 0),
      ledgerEntries: Number(overview.counts?.ledgerEntries || 0),
      financialStatements: Number(overview.counts?.financialStatements || 0),
      filingPreparations: Number(overview.counts?.filingPreparations || 0)
    }
  };
}

export function decideBookkeepingSuggestion(input: {
  voucherDraftId: string;
  version: number;
  decision: 'adopt' | 'modify' | 'reject';
  comment: string;
  accountBookId?: string;
  period?: string;
  occurredAt?: string;
  summary?: string;
  idempotencyKey?: string;
  patch?: Record<string, unknown>;
  lines?: AccountingLine[];
}) {
  return postWorkflowApi<{
    reviewDecision: 'adopt' | 'modify' | 'reject';
    bookkeepingVoucherDraft: Record<string, unknown>;
    accountingVoucherDraft: AccountingVoucherDraft | null;
  }>('/api/accounting/voucher-drafts/from-bookkeeping-review', input);
}

export function reviewAccountingDraft(input: {
  voucherDraftId: string;
  version: number;
  decision: 'approve' | 'reject';
  comment: string;
}) {
  return postWorkflowApi<{ voucherDraft: AccountingVoucherDraft }>(
    '/api/accounting/voucher-drafts/review',
    input
  );
}

export function updateAccountingDraft(input: {
  voucherDraftId: string;
  version: number;
  period: string;
  occurredAt: string;
  summary: string;
  lines: AccountingLine[];
}) {
  return postWorkflowApi<{ voucherDraft: AccountingVoucherDraft }>(
    '/api/accounting/voucher-drafts/update',
    input
  );
}

export function submitAccountingDraft(input: { voucherDraftId: string; version: number }) {
  return postWorkflowApi<{ voucherDraft: AccountingVoucherDraft }>(
    '/api/accounting/voucher-drafts/submit-review',
    input
  );
}

export function requestVoucherPosting(input: {
  voucherDraftId: string;
  idempotencyKey: string;
  approvalReason: string;
}) {
  return postWorkflowApi<{
    businessCommand: PostingRequest['businessCommand'];
    approvalRequest: PostingRequest;
  }>('/api/accounting/vouchers/request-posting', input);
}

export function reviewPostingRequest(input: {
  approvalRequestId: string;
  version: number;
  decision: 'approve' | 'reject';
  reason: string;
}) {
  return postWorkflowApi<{ approval: PostingRequest; command: PostingRequest['businessCommand'] }>(
    '/api/accounting/posting-requests/review',
    input
  );
}

export function postVoucher(input: {
  voucherDraftId: string;
  businessCommandId: string;
  idempotencyKey: string;
  refreshReports: true;
}) {
  return postWorkflowApi<{
    voucherEntry: AccountingVoucherEntry;
    ledgerEntries: Array<Record<string, unknown>>;
    statements: Array<Record<string, unknown>>;
  }>('/api/accounting/vouchers/post', input);
}

export function generateAccountingTrialBalance(input: {
  enterpriseId: string;
  accountBookId: string;
  period: string;
}) {
  return postWorkflowApi<{ ok: true; trialBalance: AccountingTrialBalance }>(
    '/api/accounting/trial-balance/generate',
    input
  );
}

export function generateAccountingStatements(input: {
  enterpriseId: string;
  accountBookId: string;
  period: string;
}) {
  return postWorkflowApi<{
    ok: true;
    trialBalance: AccountingTrialBalance;
    statements: AccountingFinancialStatement[];
  }>('/api/accounting/statements/generate', input);
}

export function exportAccountingReports(input: {
  enterpriseId: string;
  accountBookId: string;
  period: string;
}) {
  return postWorkflowApi<{
    ok: true;
    export: {
      exportId: string;
      period: string;
      format: 'json';
      status: string;
      recordCount: number;
    };
    statements: AccountingFinancialStatement[];
  }>('/api/accounting/reports/export', {
    ...input,
    format: 'json',
    statementTypes: ['balance_sheet', 'income_statement', 'cash_flow_statement']
  });
}

export function checkAccountingFilingPreparation(input: {
  enterpriseId: string;
  accountBookId: string;
  period: string;
  filingType: 'vat';
}) {
  return postWorkflowApi<{
    ok: true;
    ready: boolean;
    filingPreparation: AccountingFilingPreparation;
    checks: AccountingFilingCheck[];
  }>('/api/accounting/filing-preparation/check', input);
}

export function archiveAccountingFilingReceipt(input: {
  filingPreparationId: string;
  attachmentId: string;
  archiveNote: string;
}) {
  return postWorkflowApi<{
    ok: true;
    filingReceipt: AccountingFilingReceipt;
    filingPreparation: AccountingFilingPreparation;
  }>('/api/accounting/filing-receipts/archive', {
    ...input,
    receiptType: 'external_filing_receipt'
  });
}

async function postWorkflowApi<T>(
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal
): Promise<T> {
  const response = await fetchWithCapacityRetry(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      'x-request-id': globalThis.crypto?.randomUUID?.() || `workflow-web-${Date.now()}`
    },
    body: JSON.stringify(body),
    signal
  }, { idempotent: IDEMPOTENT_WORKFLOW_PATHS.has(path) });
  const payload = await response.json().catch(() => ({})) as { error?: string; message?: string };
  if (!response.ok) {
    const code = payload.error || response.statusText || 'WORKFLOW_REQUEST_FAILED';
    const fallback = payload.message && payload.message !== code
      ? payload.message
      : workflowErrorMessage(code);
    throw new WorkflowApiError(capacityErrorMessage(code, fallback), response.status, code);
  }
  return payload as T;
}

function workflowErrorMessage(code: string): string {
  const labels: Record<string, string> = {
    UNAUTHORIZED: '登录已失效，请重新登录。',
    PERMISSION_DENIED: '当前账号没有执行该操作的权限。',
    ACCOUNTING_VERSION_CONFLICT: '该凭证已被其他人更新，请刷新后重新处理。',
    VOUCHER_VERSION_CONFLICT: 'AI 建议已被其他人处理，请刷新后重新查看。',
    VOUCHER_DRAFT_SELF_REVIEW_FORBIDDEN: '当前账号没有凭证确认权限。',
    SELF_APPROVAL_FORBIDDEN: '当前账号没有正式入账确认权限。',
    ACCOUNTING_PERIOD_CLOSED: '当前会计期间已关闭，不能提交审核。',
    VOUCHER_DRAFT_NOT_BALANCED: '借贷金额不平，不能提交审核。',
    VOUCHER_DRAFT_NOT_PENDING_REVIEW: '该凭证已不在待审核状态。',
    COMMAND_NOT_APPROVED: '正式入账审批尚未通过。',
    FINANCIAL_STATEMENT_NOT_FOUND: '当前期间尚未生成三大报表。',
    FILING_PREPARATION_NOT_FOUND: '申报准备记录已不存在，请重新检查。',
    INVALID_EXPORT_FORMAT: '报表导出格式不受支持。',
    REQUIRED_FILING_PREPARATION_ID: '请先完成申报准备检查。',
    INTERNAL_ERROR: '服务处理失败，请稍后重试。'
  };
  return labels[code] || String(code || '操作失败');
}

function currentPeriod(): string {
  return new Date().toISOString().slice(0, 7);
}
