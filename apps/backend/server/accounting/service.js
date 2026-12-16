import crypto from 'node:crypto';
import {
  FINANCIAL_STATEMENT_STATUS,
  FILING_PREPARATION_STATUS,
  VOUCHER_DRAFT_STATUS,
  createAccountBook as createDomainAccountBook,
  createAccountingDocument,
  createFilingPreparation,
  createFilingReceipt,
  createFinancialStatementRecord,
  createLedgerEntry,
  createTrialBalanceRecord,
  createVoucherDraft,
  createVoucherEntry,
  normalizePeriod
} from './domain-model.js';
import {
  buildAccountingVoucher,
  buildTrialBalance,
  createAccountBook as createReportAccountBook,
  generateFinancialStatements
} from './report-engine.js';
import {
  appendAuthorizationAudit,
  canAccessEnterprise
} from '../security/access-context.js';
import {
  assertBusinessCommandAuthorizationContextIntegrity,
  completeExecutionRecord,
  createBusinessCommand,
  createExecutionRecord,
  decideApprovalRequest
} from '../execution-control/layer.js';
import { reviewVoucherDraft as reviewBookkeepingVoucherDraft } from '../bookkeeping/workflow.js';
import { PERMISSIONS } from '../db/statuses.js';
import {
  RESULT_EXECUTION_MODES,
  buildAuthorizedInstructionLayer,
  buildExecutionResultLayer
} from '../../../../packages/api-contract/src/result-layering.js';
import { transitionT80TaxTaskWorkflow } from '../t80/standard-configuration.js';

export const ACCOUNTING_SERVICE_API_VERSION = '2026-07-07.p7-04-05.accounting-service-posting.v1';
const T80_ACCOUNTING_PROVENANCE_VERSION = '2026-08-01.t80-accounting-provenance.v1';

const ACCOUNTING_SERVICE_ROUTES = Object.freeze({
  '/api/accounting/operator-overview': getOperatorAccountingOverview,
  '/api/accounting/account-books/list': listAccountingAccountBooks,
  '/api/accounting/account-books/overview': getAccountingAccountBookOverview,
  '/api/accounting/documents/list': listAccountingDocuments,
  '/api/accounting/vouchers/list': listAccountingVouchers,
  '/api/accounting/voucher-drafts/create': createAccountingVoucherDraft,
  '/api/accounting/voucher-drafts/from-bookkeeping-review': decideBookkeepingVoucherSuggestion,
  '/api/accounting/voucher-drafts/update': updateAccountingVoucherDraft,
  '/api/accounting/voucher-drafts/submit-review': submitAccountingVoucherForReview,
  '/api/accounting/voucher-drafts/approve': approveAccountingVoucherDraft,
  '/api/accounting/voucher-drafts/review': reviewAccountingVoucherDraft,
  '/api/accounting/vouchers/request-posting': requestAccountingVoucherPosting,
  '/api/accounting/posting-requests/list': listAccountingPostingRequests,
  '/api/accounting/posting-requests/review': reviewAccountingPostingRequest,
  '/api/accounting/vouchers/post': postAccountingVoucher,
  '/api/accounting/subjects/balances': getAccountingSubjectBalances,
  '/api/accounting/ledger': getAccountingLedger,
  '/api/accounting/trial-balance/generate': generateAccountingTrialBalance,
  '/api/accounting/statements/generate': generateAccountingFinancialStatements,
  '/api/accounting/reports/export': exportAccountingReport,
  '/api/accounting/filing-preparation/check': runFilingPreparationCheck,
  '/api/accounting/filing-receipts/archive': archiveFilingReceipt
});

const ACCOUNTING_ROUTE_PERMISSIONS = Object.freeze({
  '/api/accounting/operator-overview': PERMISSIONS.ACCOUNTING_READ,
  '/api/accounting/account-books/list': PERMISSIONS.ACCOUNTING_READ,
  '/api/accounting/account-books/overview': PERMISSIONS.ACCOUNTING_READ,
  '/api/accounting/documents/list': PERMISSIONS.ACCOUNTING_READ,
  '/api/accounting/vouchers/list': PERMISSIONS.ACCOUNTING_READ,
  '/api/accounting/voucher-drafts/create': PERMISSIONS.ACCOUNTING_DRAFT_WRITE,
  '/api/accounting/voucher-drafts/from-bookkeeping-review': PERMISSIONS.ACCOUNTING_DRAFT_WRITE,
  '/api/accounting/voucher-drafts/update': PERMISSIONS.ACCOUNTING_DRAFT_WRITE,
  '/api/accounting/voucher-drafts/submit-review': PERMISSIONS.ACCOUNTING_DRAFT_WRITE,
  '/api/accounting/voucher-drafts/approve': PERMISSIONS.ACCOUNTING_REVIEW,
  '/api/accounting/voucher-drafts/review': PERMISSIONS.ACCOUNTING_REVIEW,
  '/api/accounting/vouchers/request-posting': PERMISSIONS.ACCOUNTING_POST,
  '/api/accounting/posting-requests/list': PERMISSIONS.ACCOUNTING_READ,
  '/api/accounting/posting-requests/review': PERMISSIONS.ACCOUNTING_REVIEW,
  '/api/accounting/vouchers/post': PERMISSIONS.ACCOUNTING_POST,
  '/api/accounting/subjects/balances': PERMISSIONS.ACCOUNTING_READ,
  '/api/accounting/ledger': PERMISSIONS.ACCOUNTING_READ,
  '/api/accounting/trial-balance/generate': PERMISSIONS.ACCOUNTING_REPORT,
  '/api/accounting/statements/generate': PERMISSIONS.ACCOUNTING_REPORT,
  '/api/accounting/reports/export': PERMISSIONS.ACCOUNTING_REPORT,
  '/api/accounting/filing-preparation/check': PERMISSIONS.ACCOUNTING_REPORT,
  '/api/accounting/filing-receipts/archive': PERMISSIONS.ACCOUNTING_REVIEW
});

const ACCOUNTING_HTTP_BAD_REQUEST_ERRORS = new Set([
  'T80_ACCOUNTING_TASK_LINK_INCOMPLETE'
]);

const ACCOUNTING_HTTP_CONFLICT_ERRORS = new Set([
  'T80_ACCOUNTING_TASK_SCOPE_MISMATCH',
  'T80_ACCOUNTING_PROVENANCE_REQUIRED',
  'T80_ACCOUNTING_PROVENANCE_MISMATCH',
  'COMMAND_AUTHORIZATION_CONTEXT_INTEGRITY_INVALID'
]);

export function isAccountingServiceRoute(pathname) {
  return Boolean(ACCOUNTING_SERVICE_ROUTES[pathname]);
}

export function accountingPermissionForRoute(pathname) {
  return ACCOUNTING_ROUTE_PERMISSIONS[pathname] || '';
}

export function accountingHttpStatus(errorCode) {
  if (ACCOUNTING_HTTP_BAD_REQUEST_ERRORS.has(errorCode)) return 400;
  if (ACCOUNTING_HTTP_CONFLICT_ERRORS.has(errorCode)) return 409;
  return null;
}

export function handleAccountingServiceRoute(pathname, store, context, input = {}) {
  const handler = ACCOUNTING_SERVICE_ROUTES[pathname];
  if (!handler) throw codedError('ACCOUNTING_API_NOT_FOUND');
  return handler(store, context, input);
}

export function listAccountingAccountBooks(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_READ);
  const books = scopedAccountBooks(store, context, input.enterpriseId);
  return {
    ok: true,
    apiVersion: ACCOUNTING_SERVICE_API_VERSION,
    accountBooks: books
  };
}

export function getOperatorAccountingOverview(store, context) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_READ);
  const accountBooks = scopedAccountBooks(store, context);
  const books = accountBooks.map((accountBook) => {
    const scope = {
      enterpriseId: accountBook.enterpriseId,
      accountBookId: accountBook.accountBookId,
      period: accountBook.currentPeriod || currentPeriod()
    };
    const vouchers = listAccountingVouchers(store, context, scope);
    const documents = listAccountingDocuments(store, context, scope);
    const postingRequests = listAccountingPostingRequests(store, context, scope);
    return {
      accountBook,
      voucherDrafts: vouchers.voucherDrafts,
      voucherEntries: vouchers.voucherEntries,
      events: vouchers.events,
      documents: documents.documents,
      postingRequests: postingRequests.items
    };
  });
  return { ok: true, apiVersion: ACCOUNTING_SERVICE_API_VERSION, accountBooks, books };
}

export function getAccountingAccountBookOverview(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_READ);
  const { accountBook, scope } = resolveAccountingScope(store, context, input);
  const period = normalizePeriod(input.period || accountBook.currentPeriod || currentPeriod());
  return {
    ok: true,
    apiVersion: ACCOUNTING_SERVICE_API_VERSION,
    accountBook,
    period,
    counts: {
      documents: scopedDocuments(store, scope).filter((item) => !item.period || item.period === period).length,
      voucherDrafts: scopedVoucherDrafts(store, scope).filter((item) => item.period === period).length,
      voucherEntries: scopedVoucherEntries(store, scope).filter((item) => item.period === period).length,
      ledgerEntries: scopedLedgerEntries(store, scope).filter((item) => item.period === period).length,
      financialStatements: scopedFinancialStatements(store, scope).filter((item) => item.period === period).length,
      filingPreparations: scopedFilingPreparations(store, scope).filter((item) => item.period === period).length
    },
    latestTrialBalance: scopedTrialBalances(store, scope)
      .filter((item) => item.period === period)
      .sort(sortCreatedDesc)[0] || null,
    latestStatements: latestStatementsByType(scopedFinancialStatements(store, scope), period)
  };
}

export function listAccountingDocuments(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_READ);
  const { scope } = resolveAccountingScope(store, context, input);
  const documents = scopedDocuments(store, scope)
    .filter((item) => !input.period || item.period === normalizePeriod(input.period))
    .sort(sortCreatedDesc);
  return { ok: true, apiVersion: ACCOUNTING_SERVICE_API_VERSION, documents };
}

export function listAccountingVouchers(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_READ);
  const { scope } = resolveAccountingScope(store, context, input);
  const period = input.period ? normalizePeriod(input.period) : '';
  const voucherDrafts = scopedVoucherDrafts(store, scope)
    .filter((item) => !period || item.period === period)
    .map((item) => ({
      ...item,
      allowedActions: accountingVoucherDraftAllowedActions(context, item)
    }));
  const voucherEntries = scopedVoucherEntries(store, scope)
    .filter((item) => !period || item.period === period);
  const resourceIds = new Set([
    ...voucherDrafts.map((item) => item.voucherDraftId),
    ...voucherEntries.map((item) => item.voucherEntryId)
  ]);
  return {
    ok: true,
    apiVersion: ACCOUNTING_SERVICE_API_VERSION,
    voucherDrafts,
    voucherEntries,
    events: store.accountingServiceEvents
      .filter((item) => item.organizationId === scope.organizationId
        && item.enterpriseId === scope.enterpriseId
        && item.accountBookId === scope.accountBookId
        && resourceIds.has(item.resourceId))
      .sort(sortCreatedDesc)
  };
}

export function createAccountingVoucherDraft(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_DRAFT_WRITE);
  const { scope } = resolveAccountingScope(store, context, input);
  const idempotencyKey = cleanText(input.idempotencyKey || '', 180);
  if (idempotencyKey) {
    const duplicate = store.accountingVoucherDrafts.find((item) => {
      return item.organizationId === context.organizationId
        && item.accountBookId === scope.accountBookId
        && item.idempotencyKey === idempotencyKey;
    });
    if (duplicate) return { ok: true, duplicate: true, voucherDraft: duplicate };
  }
  const voucherDraft = {
    ...createVoucherDraft({
      ...scope,
      voucherDraftId: input.voucherDraftId || newId('voucher_draft'),
      period: input.period,
      occurredAt: input.occurredAt,
      summary: input.summary,
      status: VOUCHER_DRAFT_STATUS.DRAFT,
      sourceDocumentIds: input.sourceDocumentIds || [],
      aiArtifactId: input.aiArtifactId || '',
      generatedBy: input.generatedBy || context.actorUserId,
      lines: input.lines || []
    }),
    organizationId: context.organizationId,
    idempotencyKey,
    sourceSuggestionId: cleanText(input.sourceSuggestionId || '', 120),
    createdBy: context.actorUserId,
    createdAt: now(),
    updatedAt: now(),
    version: 1,
    serviceVersion: ACCOUNTING_SERVICE_API_VERSION
  };
  store.accountingVoucherDrafts.unshift(voucherDraft);
  appendAccountingEvent(store, context, voucherDraft, 'voucher_draft', voucherDraft.voucherDraftId, 'accounting:voucher_draft_created');
  return { ok: true, duplicate: false, voucherDraft };
}

export function decideBookkeepingVoucherSuggestion(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_DRAFT_WRITE);
  assertPermission(context, PERMISSIONS.BOOKKEEPING_VOUCHER_REVIEW);
  const decision = enumText(input.decision, ['adopt', 'modify', 'reject'], 'BOOKKEEPING_REVIEW_DECISION');
  const suggestion = findBookkeepingVoucherSuggestion(store, context, input.voucherDraftId);
  const idempotencyKey = decision === 'reject'
    ? ''
    : requiredText(input.idempotencyKey, 'IDEMPOTENCY_KEY', 180);
  if (idempotencyKey) {
    const duplicate = store.accountingVoucherDrafts.find((item) => {
      return item.organizationId === context.organizationId
        && item.enterpriseId === suggestion.enterpriseId
        && item.idempotencyKey === idempotencyKey
        && item.sourceSuggestionId === suggestion.id;
    });
    if (duplicate) {
      return {
        ok: true,
        duplicate: true,
        reviewDecision: decision,
        bookkeepingVoucherDraft: suggestion,
        accountingVoucherDraft: duplicate
      };
    }
  }
  return runAtomicStoreMutation(store, (workingStore) => {
    const reviewed = reviewBookkeepingVoucherDraft(workingStore, context, {
      voucherDraftId: suggestion.id,
      version: input.version,
      decision: decision === 'reject' ? 'reject' : 'approve',
      patch: decision === 'modify' ? input.patch : undefined,
      comment: input.comment
    });
    if (decision === 'reject') {
      return {
        ok: true,
        duplicate: false,
        reviewDecision: decision,
        bookkeepingVoucherDraft: reviewed.voucherDraft,
        accountingVoucherDraft: null
      };
    }
    const created = createAccountingVoucherDraft(workingStore, context, {
      enterpriseId: reviewed.voucherDraft.enterpriseId,
      accountBookId: input.accountBookId,
      period: input.period,
      occurredAt: input.occurredAt || reviewed.voucherDraft.occurredAt,
      summary: input.summary || reviewed.voucherDraft.summary,
      sourceDocumentIds: reviewed.voucherDraft.documentId ? [reviewed.voucherDraft.documentId] : [],
      sourceSuggestionId: reviewed.voucherDraft.id,
      idempotencyKey,
      lines: input.lines
    });
    const submitted = submitAccountingVoucherForReview(workingStore, context, {
      voucherDraftId: created.voucherDraft.voucherDraftId,
      version: created.voucherDraft.version
    });
    return {
      ok: true,
      duplicate: false,
      reviewDecision: decision,
      bookkeepingVoucherDraft: reviewed.voucherDraft,
      accountingVoucherDraft: submitted.voucherDraft
    };
  });
}

export function updateAccountingVoucherDraft(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_DRAFT_WRITE);
  const current = findVoucherDraft(store, context, input.voucherDraftId);
  assertDraftEditable(current);
  assertVersion(current, input.version);
  const updated = {
    ...createVoucherDraft({
      ...current,
      period: input.period || current.period,
      occurredAt: input.occurredAt || current.occurredAt,
      summary: input.summary || current.summary,
      status: current.status,
      sourceDocumentIds: input.sourceDocumentIds || current.sourceDocumentIds,
      aiArtifactId: input.aiArtifactId ?? current.aiArtifactId,
      generatedBy: current.generatedBy,
      reviewedBy: current.reviewedBy,
      lines: input.lines || current.lines
    }),
    organizationId: current.organizationId,
    idempotencyKey: current.idempotencyKey || '',
    sourceSuggestionId: current.sourceSuggestionId || '',
    createdBy: current.createdBy,
    createdAt: current.createdAt,
    updatedAt: now(),
    version: current.version + 1,
    serviceVersion: ACCOUNTING_SERVICE_API_VERSION
  };
  replaceById(store.accountingVoucherDrafts, current.voucherDraftId, updated, 'voucherDraftId');
  appendAccountingEvent(store, context, updated, 'voucher_draft', updated.voucherDraftId, 'accounting:voucher_draft_updated', {
    previousVersion: current.version,
    nextVersion: updated.version
  });
  return { ok: true, voucherDraft: updated };
}

export function submitAccountingVoucherForReview(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_DRAFT_WRITE);
  const current = findVoucherDraft(store, context, input.voucherDraftId);
  assertDraftEditable(current);
  assertVersion(current, input.version);
  assertAccountingPeriodOpen(store, current);
  const updated = replaceVoucherDraftStatus(store, current, VOUCHER_DRAFT_STATUS.PENDING_REVIEW, {
    reviewStatus: 'pending_review',
    submittedBy: context.actorUserId,
    submittedAt: now()
  });
  appendAccountingEvent(store, context, updated, 'voucher_draft', updated.voucherDraftId, 'accounting:voucher_submitted_for_review');
  return { ok: true, voucherDraft: updated };
}

export function approveAccountingVoucherDraft(store, context, input = {}) {
  return reviewAccountingVoucherDraft(store, context, { ...input, decision: 'approve' });
}

export function reviewAccountingVoucherDraft(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_REVIEW);
  const current = findVoucherDraft(store, context, input.voucherDraftId);
  if (current.status !== VOUCHER_DRAFT_STATUS.PENDING_REVIEW) throw codedError('VOUCHER_DRAFT_NOT_PENDING_REVIEW');
  assertVersion(current, input.version);
  const decision = enumText(input.decision, ['approve', 'reject'], 'VOUCHER_DRAFT_REVIEW_DECISION');
  const comment = decision === 'reject'
    ? requiredText(input.comment, 'VOUCHER_DRAFT_REJECTION_REASON', 500)
    : cleanText(input.comment || '', 500);
  const status = decision === 'approve' ? VOUCHER_DRAFT_STATUS.APPROVED : VOUCHER_DRAFT_STATUS.REJECTED;
  const reviewStatus = decision === 'approve' ? 'approved' : 'rejected';
  const updated = replaceVoucherDraftStatus(store, current, status, {
    reviewStatus,
    reviewedBy: context.actorUserId,
    reviewedAt: now(),
    reviewComment: comment
  });
  appendAccountingEvent(
    store,
    context,
    updated,
    'voucher_draft',
    updated.voucherDraftId,
    decision === 'approve' ? 'accounting:voucher_draft_approved' : 'accounting:voucher_draft_rejected',
    { decision, comment }
  );
  return { ok: true, voucherDraft: updated };
}

export function requestAccountingVoucherPosting(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_POST);
  const voucherDraft = findVoucherDraft(store, context, input.voucherDraftId);
  if (voucherDraft.status !== VOUCHER_DRAFT_STATUS.APPROVED) throw codedError('VOUCHER_DRAFT_NOT_APPROVED');
  const idempotencyKey = requiredText(input.idempotencyKey, 'IDEMPOTENCY_KEY', 180);
  const t80AccountingProvenance = buildT80AccountingProvenanceForPostingRequest(
    store,
    context,
    voucherDraft,
    input
  );
  const result = createBusinessCommand(store, context, {
    enterpriseId: voucherDraft.enterpriseId,
    accountBookId: voucherDraft.accountBookId,
    operation: 'accounting.voucher_entry.post',
    resourceType: 'voucher_entry',
    resourceId: voucherDraft.voucherDraftId,
    sourceType: input.sourceType || 'human',
    idempotencyKey,
    authorizationContext: t80AccountingProvenance
      ? { t80AccountingProvenance }
      : undefined,
    approvalReason: input.approvalReason || '正式入账会影响凭证、总账和报表，需要在执行前确认'
  });
  assertPostingRequestIdempotencyContext(result.command, t80AccountingProvenance);
  appendAccountingEvent(store, context, voucherDraft, 'business_command', result.command.businessCommandId, 'accounting:voucher_posting_requested', {
    voucherDraftId: voucherDraft.voucherDraftId,
    approvalRequestId: result.command.approvalRequestId,
    t80TaskId: t80AccountingProvenance?.taskId || '',
    t80WorkflowExecutionId: t80AccountingProvenance?.workflowExecutionId || ''
  });
  return {
    ok: true,
    duplicate: result.duplicate,
    businessCommand: result.command,
    approvalRequest: store.approvalRequests.find((item) => item.approvalRequestId === result.command.approvalRequestId) || null
  };
}

export function listAccountingPostingRequests(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_READ);
  const accountBooks = scopedAccountBooks(store, context, input.enterpriseId)
    .filter((item) => !input.accountBookId || item.accountBookId === input.accountBookId);
  const allowedBookIds = new Set(accountBooks.map((item) => item.accountBookId));
  const commands = (store.businessCommands || []).filter((command) => {
    return command.organizationId === context.organizationId
      && command.operation === 'accounting.voucher_entry.post'
      && allowedBookIds.has(command.accountBookId);
  });
  const commandById = new Map(commands.map((command) => [command.businessCommandId, command]));
  const items = (store.approvalRequests || [])
    .filter((approval) => commandById.has(approval.businessCommandId))
    .map((approval) => {
      const command = commandById.get(approval.businessCommandId);
      const voucherDraft = store.accountingVoucherDrafts.find((item) => item.voucherDraftId === command.resourceId) || null;
      return {
        ...approval,
        businessCommand: command,
        voucherDraft,
        canReview: approval.status === 'pending'
          && context.permissions?.includes(PERMISSIONS.ACCOUNTING_REVIEW),
        canPost: approval.status === 'approved'
          && command.status === 'approved'
          && hasAccountingPermission(context, PERMISSIONS.ACCOUNTING_POST)
      };
    })
    .sort(sortCreatedDesc);
  return { ok: true, items };
}

export function reviewAccountingPostingRequest(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_REVIEW);
  const approval = (store.approvalRequests || []).find((item) => item.approvalRequestId === input.approvalRequestId);
  const command = approval
    ? (store.businessCommands || []).find((item) => item.businessCommandId === approval.businessCommandId)
    : null;
  if (!approval || !command
    || approval.organizationId !== context.organizationId
    || command.operation !== 'accounting.voucher_entry.post'
    || !canAccessEnterprise(store, context, approval.enterpriseId)) {
    throw codedError('ACCOUNTING_POSTING_APPROVAL_NOT_FOUND');
  }
  assertVersion(approval, input.version);
  return { ok: true, ...decideApprovalRequest(store, context, {
    approvalRequestId: approval.approvalRequestId,
    decision: input.decision,
    reason: input.reason
  }) };
}

export function postAccountingVoucher(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_POST);
  if (input.refreshReports) assertPermission(context, PERMISSIONS.ACCOUNTING_REPORT);
  if (input.actorType === 'agent' || input.sourceType === 'ai') throw codedError('AGENT_ACCOUNTING_FACT_WRITE_FORBIDDEN');
  return runAtomicStoreMutation(store, (workingStore) => {
    return postAccountingVoucherTransaction(workingStore, context, input);
  });
}

function postAccountingVoucherTransaction(store, context, input) {
  const command = findPostingBusinessCommand(store, context, input.businessCommandId);
  assertVoucherPostingCommand(command);
  const postingApproval = findPostingApproval(store, context, command);
  assertBusinessCommandAuthorizationContextIntegrity(command, postingApproval);
  const source = resolvePostingSource(store, context, input, command);
  assertPostingCommandMatchesSource(command, source);
  const t80AccountingProvenance = validatedT80AccountingProvenanceForPosting(
    command,
    source,
    input
  );
  const existing = findPostedVoucherForSource(store, source);
  if (existing) {
    if (existing.businessCommandId !== command.businessCommandId) throw codedError('VOUCHER_ALREADY_POSTED');
    if (input.idempotencyKey && existing.idempotencyKey && existing.idempotencyKey !== input.idempotencyKey) {
      throw codedError('POSTING_IDEMPOTENCY_CONFLICT');
    }
    return postedVoucherDuplicate(store, source, existing);
  }
  if (t80AccountingProvenance) {
    assertCurrentT80TaskMatchesAccountingProvenance(
      store,
      context,
      source,
      t80AccountingProvenance
    );
  }
  assertPostingApprovalApproved(command, postingApproval);

  const idempotencyKey = cleanText(input.idempotencyKey || '', 180);
  const voucherNo = cleanText(input.voucherNo || nextVoucherNo(store, source), 60);
  const voucherCore = createVoucherEntry({
    ...source.scope,
    voucherEntryId: input.voucherEntryId || newId('voucher_entry'),
    voucherDraftId: source.voucherDraftId,
    period: source.period,
    occurredAt: source.occurredAt,
    voucherNo,
    summary: source.summary,
    status: 'posted',
    postedBy: context.actorUserId,
    postedAt: now(),
    sourceDocumentIds: source.sourceDocumentIds,
    lines: source.lines
  });
  const execution = createExecutionRecord(store, context, {
    businessCommandId: command.businessCommandId,
    writesAccountingFact: true,
    actorType: input.actorType || 'human',
    inputSummary: {
      accountBookId: source.accountBookId,
      voucherDraftId: source.voucherDraftId,
      aiArtifactId: source.aiArtifactId,
      workflowProposalId: source.workflowProposalId,
      operation: command.operation
    }
  });
  const voucherEntry = {
    ...voucherCore,
    organizationId: context.organizationId,
    createdBy: context.actorUserId,
    createdAt: now(),
    updatedAt: now(),
    idempotencyKey,
    aiArtifactId: source.aiArtifactId,
    workflowProposalId: source.workflowProposalId,
    workflowWorkItemId: source.workflowWorkItemId,
    executionRecordId: execution.executionRecord.executionRecordId,
    businessCommandId: command.businessCommandId,
    approvalRequestId: command.approvalRequestId || '',
    serviceVersion: ACCOUNTING_SERVICE_API_VERSION
  };
  store.accountingVoucherEntries.unshift(voucherEntry);
  const ledgerEntries = voucherEntry.lines.map((line, index) => ({
    ...createLedgerEntry({
      ...voucherEntry,
      ledgerEntryId: newId('ledger_entry'),
      accountCode: line.accountCode,
      accountName: line.accountName,
      debitCents: line.debitCents,
      creditCents: line.creditCents,
      summary: line.summary || voucherEntry.summary
    }),
    organizationId: context.organizationId,
    sequence: index + 1,
    createdBy: context.actorUserId,
    createdAt: now(),
    aiArtifactId: source.aiArtifactId,
    workflowProposalId: source.workflowProposalId,
    executionRecordId: execution.executionRecord.executionRecordId,
    businessCommandId: command.businessCommandId,
    approvalRequestId: command.approvalRequestId || '',
    serviceVersion: ACCOUNTING_SERVICE_API_VERSION
  }));
  store.accountingLedgerEntries.unshift(...ledgerEntries);
  completeExecutionRecord(store, context, {
    executionRecordId: execution.executionRecord.executionRecordId,
    outcome: 'succeeded',
    outputSummary: {
      voucherEntryId: voucherEntry.voucherEntryId,
      ledgerEntryCount: ledgerEntries.length
    }
  });
  const t80Execution = recordLinkedT80AccountingServiceWrite(
    store,
    context,
    source,
    t80AccountingProvenance,
    execution.executionRecord
  );
  const authorizedInstructionLayer = buildAuthorizedInstructionLayer({
    capabilityId: 'bookkeeping_preparation',
    tenantId: context.organizationId,
    enterpriseId: voucherEntry.enterpriseId,
    taskId: voucherEntry.workflowWorkItemId
      || voucherEntry.workflowProposalId
      || command.businessCommandId,
    version: Number(voucherEntry.version || 1),
    executionMode: RESULT_EXECUTION_MODES.ACCOUNTING_SERVICE,
    evidenceRefs: [
      {
        resourceType: 'business_command',
        resourceId: command.businessCommandId,
        version: Number(command.version || 1)
      },
      {
        resourceType: 'approval_request',
        resourceId: postingApproval.approvalRequestId,
        version: Number(postingApproval.version || 1)
      }
    ],
    authorizedBy: postingApproval.reviewedBy,
    authorizedAt: postingApproval.reviewedAt,
    authorizationReason: postingApproval.decisionReason
  });
  const resultLayer = buildExecutionResultLayer({
    capabilityId: 'bookkeeping_preparation',
    tenantId: context.organizationId,
    enterpriseId: voucherEntry.enterpriseId,
    taskId: voucherEntry.workflowWorkItemId
      || voucherEntry.workflowProposalId
      || command.businessCommandId,
    version: Number(voucherEntry.version || 1),
    executionMode: RESULT_EXECUTION_MODES.ACCOUNTING_SERVICE,
    evidenceRefs: [
      {
        resourceType: 'voucher_entry',
        resourceId: voucherEntry.voucherEntryId,
        version: Number(voucherEntry.version || 1)
      },
      {
        resourceType: 'execution_record',
        resourceId: execution.executionRecord.executionRecordId,
        version: Number(execution.executionRecord.version || 1)
      }
    ],
    completedBy: context.actorUserId,
    completedAt: voucherEntry.postedAt
  });
  voucherEntry.resultLayer = resultLayer;
  voucherEntry.resultLayers = [authorizedInstructionLayer, resultLayer];
  if (source.artifact) {
    source.artifact.resultLayers = [
      ...(source.artifact.resultLayers || []),
      authorizedInstructionLayer,
      resultLayer
    ];
    source.artifact.resultLayer = resultLayer;
  }
  linkPostingSourceExecution(store, source, {
    voucherEntryId: voucherEntry.voucherEntryId,
    executionRecordId: execution.executionRecord.executionRecordId,
    businessCommandId: command.businessCommandId,
    approvalRequestId: command.approvalRequestId || ''
  });
  appendAccountingEvent(store, context, voucherEntry, 'voucher_entry', voucherEntry.voucherEntryId, 'accounting:voucher_posted', {
    voucherDraftId: source.voucherDraftId,
    aiArtifactId: source.aiArtifactId,
    workflowProposalId: source.workflowProposalId,
    businessCommandId: command.businessCommandId,
    approvalRequestId: command.approvalRequestId,
    executionRecordId: execution.executionRecord.executionRecordId
  });
  const refreshed = input.refreshReports
    ? refreshReportsForPostedVoucher(store, context, source)
    : { trialBalance: null, statements: [] };
  return {
    ok: true,
    duplicate: false,
    voucherEntry,
    ledgerEntries,
    executionRecord: execution.executionRecord,
    t80Execution,
    authorizedInstructionLayer,
    resultLayer,
    trialBalance: refreshed.trialBalance,
    statements: refreshed.statements
  };
}

function recordLinkedT80AccountingServiceWrite(
  store,
  context,
  source,
  provenance,
  executionRecord
) {
  if (!provenance) return null;
  assertCurrentT80TaskMatchesAccountingProvenance(store, context, source, provenance);
  const transitioned = transitionT80TaxTaskWorkflow(store, {
    ...context,
    initiatedByUserId: context.actorUserId,
    actorUserId: 'accounting-service',
    roles: [],
    permissions: [],
    allowedEnterpriseIds: [source.enterpriseId],
    serviceIdentity: 'accounting-service'
  }, {
    taskId: provenance.taskId,
    expectedVersion: provenance.taskVersion,
    action: 'record_accounting_service_write',
    accountingServiceWriteId: executionRecord.executionRecordId,
    reason: 'Accounting Service 正式凭证入账成功',
    now: executionRecord.completedAt || now()
  }, {
    now: executionRecord.completedAt || now()
  });
  return transitioned.execution;
}

function buildT80AccountingProvenanceForPostingRequest(store, context, voucherDraft, input) {
  const taskId = cleanText(input.t80TaskId || '', 180);
  const expectedVersionProvided = hasT80ExpectedVersion(input);
  if (!taskId && !expectedVersionProvided) return null;
  if (!taskId || !expectedVersionProvided) throw codedError('T80_ACCOUNTING_TASK_LINK_INCOMPLETE');
  const linkedTask = findT80AccountingTask(store, context, taskId);
  const execution = linkedTask.t80Execution;
  if (Number(input.t80ExpectedVersion) !== Number(linkedTask.version)) {
    throw codedError('T80_WORKFLOW_EXECUTION_VERSION_CONFLICT');
  }
  if (linkedTask.enterpriseId !== voucherDraft.enterpriseId
    || execution.organizationId !== context.organizationId
    || execution.enterpriseId !== voucherDraft.enterpriseId) {
    throw codedError('T80_ACCOUNTING_TASK_SCOPE_MISMATCH');
  }
  if (linkedTask.type !== 'bookkeeping'
    || execution.workflowId !== 'bookkeeping_review_posting'
    || execution.taxTaskId !== linkedTask.id) {
    throw codedError('T80_ACCOUNTING_PROVENANCE_MISMATCH');
  }
  if (execution.state?.reviewStatus !== 'approved') throw codedError('T80_REVIEW_REQUIRED');
  if (execution.businessPeriod !== voucherDraft.period) {
    throw codedError('T80_ACCOUNTING_PROVENANCE_MISMATCH');
  }
  assertOptionalWorkflowAccountingRefMatches(linkedTask, voucherDraft);
  return {
    provenanceVersion: T80_ACCOUNTING_PROVENANCE_VERSION,
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: voucherDraft.enterpriseId,
    taskId: linkedTask.id,
    taskVersion: Number(linkedTask.version),
    workflowExecutionId: execution.id,
    workflowExecutionFingerprint: requiredText(
      execution.idempotencyFingerprint,
      'T80_WORKFLOW_EXECUTION_FINGERPRINT',
      128
    ),
    workflowId: execution.workflowId,
    sourceType: 'accounting_voucher_draft',
    sourceResourceType: 'voucher_draft',
    sourceResourceId: voucherDraft.voucherDraftId,
    voucherDraftId: voucherDraft.voucherDraftId,
    accountBookId: voucherDraft.accountBookId,
    businessPeriod: voucherDraft.period
  };
}

function validatedT80AccountingProvenanceForPosting(command, source, input) {
  const inputTaskId = cleanText(input.t80TaskId || '', 180);
  const inputVersionProvided = hasT80ExpectedVersion(input);
  if ((inputTaskId && !inputVersionProvided) || (!inputTaskId && inputVersionProvided)) {
    throw codedError('T80_ACCOUNTING_TASK_LINK_INCOMPLETE');
  }
  const provenance = command.authorizationContext?.t80AccountingProvenance || null;
  if (!provenance) {
    if (inputTaskId || inputVersionProvided) throw codedError('T80_ACCOUNTING_PROVENANCE_REQUIRED');
    return null;
  }
  if (inputTaskId && (inputTaskId !== provenance.taskId
    || Number(input.t80ExpectedVersion) !== Number(provenance.taskVersion))) {
    throw codedError('T80_ACCOUNTING_PROVENANCE_MISMATCH');
  }
  const sourceResourceId = source.sourceType === 'ai_artifact_voucher_draft'
    ? source.aiArtifactId
    : source.voucherDraftId;
  if (provenance.provenanceVersion !== T80_ACCOUNTING_PROVENANCE_VERSION
    || provenance.organizationId !== command.organizationId
    || provenance.enterpriseId !== source.enterpriseId
    || provenance.accountBookId !== source.accountBookId
    || provenance.businessPeriod !== source.period
    || provenance.sourceType !== source.sourceType
    || provenance.sourceResourceId !== sourceResourceId
    || provenance.voucherDraftId !== source.voucherDraftId) {
    throw codedError('T80_ACCOUNTING_PROVENANCE_MISMATCH');
  }
  return provenance;
}

function assertCurrentT80TaskMatchesAccountingProvenance(store, context, source, provenance) {
  const linkedTask = findT80AccountingTask(store, context, provenance.taskId);
  const execution = linkedTask.t80Execution;
  if (Number(linkedTask.version) !== Number(provenance.taskVersion)) {
    throw codedError('T80_WORKFLOW_EXECUTION_VERSION_CONFLICT');
  }
  if (linkedTask.enterpriseId !== source.enterpriseId
    || execution.organizationId !== context.organizationId
    || execution.enterpriseId !== source.enterpriseId) {
    throw codedError('T80_ACCOUNTING_TASK_SCOPE_MISMATCH');
  }
  if (linkedTask.type !== 'bookkeeping'
    || execution.taxTaskId !== provenance.taskId
    || execution.id !== provenance.workflowExecutionId
    || execution.idempotencyFingerprint !== provenance.workflowExecutionFingerprint
    || execution.workflowId !== provenance.workflowId
    || execution.workflowId !== 'bookkeeping_review_posting'
    || execution.businessPeriod !== provenance.businessPeriod
    || source.accountBookId !== provenance.accountBookId
    || source.period !== provenance.businessPeriod
    || source.voucherDraftId !== provenance.voucherDraftId) {
    throw codedError('T80_ACCOUNTING_PROVENANCE_MISMATCH');
  }
  if (execution.state?.reviewStatus !== 'approved') throw codedError('T80_REVIEW_REQUIRED');
  assertOptionalWorkflowAccountingRefMatches(linkedTask, {
    organizationId: context.organizationId,
    enterpriseId: source.enterpriseId,
    accountBookId: source.accountBookId,
    period: source.period,
    voucherDraftId: source.voucherDraftId
  });
  return linkedTask;
}

function findT80AccountingTask(store, context, taskId) {
  const linkedTask = (store.taxTasks || []).find((task) => {
    return task.id === taskId && task.organizationId === context.organizationId;
  });
  if (!linkedTask?.t80Execution) throw codedError('T80_WORKFLOW_EXECUTION_NOT_FOUND');
  return linkedTask;
}

function assertOptionalWorkflowAccountingRefMatches(task, voucherDraft) {
  const accountingRef = task.accountingRef;
  if (!accountingRef) return;
  if (accountingRef.organizationId !== voucherDraft.organizationId
    || accountingRef.enterpriseId !== voucherDraft.enterpriseId
    || accountingRef.accountBookId !== voucherDraft.accountBookId
    || accountingRef.period !== voucherDraft.period
    || accountingRef.workflowType !== 'bookkeeping'
    || accountingRef.resourceType !== 'voucher_draft'
    || accountingRef.resourceId !== voucherDraft.voucherDraftId) {
    throw codedError('T80_ACCOUNTING_PROVENANCE_MISMATCH');
  }
}

function assertPostingRequestIdempotencyContext(command, requestedProvenance) {
  const recordedProvenance = command.authorizationContext?.t80AccountingProvenance || null;
  if (JSON.stringify(recordedProvenance) !== JSON.stringify(requestedProvenance)) {
    throw codedError('POSTING_IDEMPOTENCY_CONFLICT');
  }
}

function hasT80ExpectedVersion(input) {
  return input.t80ExpectedVersion !== undefined
    && input.t80ExpectedVersion !== null
    && input.t80ExpectedVersion !== '';
}

function runAtomicStoreMutation(store, operation) {
  const rollbackSnapshot = structuredClone(store);
  try {
    return operation(store);
  } catch (error) {
    for (const key of Object.keys(store)) delete store[key];
    Object.assign(store, rollbackSnapshot);
    throw error;
  }
}

export function getAccountingSubjectBalances(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_READ);
  const { scope } = resolveAccountingScope(store, context, input);
  const period = normalizePeriod(input.period || currentPeriod());
  return {
    ok: true,
    apiVersion: ACCOUNTING_SERVICE_API_VERSION,
    accountBookId: scope.accountBookId,
    period,
    balances: subjectBalances(scopedLedgerEntries(store, scope).filter((item) => item.period === period))
  };
}

export function getAccountingLedger(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_READ);
  const { scope } = resolveAccountingScope(store, context, input);
  const period = normalizePeriod(input.period || currentPeriod());
  const entries = scopedLedgerEntries(store, scope)
    .filter((item) => item.period === period)
    .sort((left, right) => `${left.occurredAt}-${left.sequence || 0}`.localeCompare(`${right.occurredAt}-${right.sequence || 0}`));
  return {
    ok: true,
    apiVersion: ACCOUNTING_SERVICE_API_VERSION,
    accountBookId: scope.accountBookId,
    period,
    generalLedger: subjectBalances(entries),
    detailLedger: entries
  };
}

export function generateAccountingTrialBalance(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_REPORT);
  const { accountBook, scope } = resolveAccountingScope(store, context, input);
  const period = normalizePeriod(input.period || accountBook.currentPeriod || currentPeriod());
  const trialBalance = buildTrialBalance({
    accountBook: toReportBook(accountBook),
    period,
    openingBalances: (store.accountingOpeningBalances || []).filter((item) => sameScope(scope, item)),
    vouchers: reportVouchersForPeriod(store, scope, period),
    includeStatuses: ['posted']
  });
  const record = {
    ...createTrialBalanceRecord({
      ...scope,
      trialBalanceId: input.trialBalanceId || newId('trial_balance'),
      period,
      balanced: trialBalance.balanced,
      totals: trialBalance.totals,
      rows: trialBalance.rows,
      generatedAt: now()
    }),
    organizationId: context.organizationId,
    createdBy: context.actorUserId,
    createdAt: now(),
    engineVersion: trialBalance.engineVersion,
    serviceVersion: ACCOUNTING_SERVICE_API_VERSION
  };
  store.accountingTrialBalances.unshift(record);
  appendAccountingEvent(store, context, record, 'trial_balance', record.trialBalanceId, 'accounting:trial_balance_generated', {
    period,
    balanced: record.balanced
  });
  return { ok: true, trialBalance: record };
}

export function generateAccountingFinancialStatements(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_REPORT);
  const { accountBook, scope } = resolveAccountingScope(store, context, input);
  const period = normalizePeriod(input.period || accountBook.currentPeriod || currentPeriod());
  const latestTrialBalance = scopedTrialBalances(store, scope)
    .filter((item) => item.period === period)
    .sort(sortCreatedDesc)[0] || null;
  const generated = generateFinancialStatements({
    accountBook: toReportBook(accountBook),
    period,
    openingBalances: (store.accountingOpeningBalances || []).filter((item) => sameScope(scope, item)),
    vouchers: reportVouchersForPeriod(store, scope, period),
    includeStatuses: ['posted']
  });
  const statements = [
    statementRecord(scope, context, generated.balanceSheet, 'balance_sheet', latestTrialBalance?.trialBalanceId || ''),
    statementRecord(scope, context, generated.incomeStatement, 'income_statement', latestTrialBalance?.trialBalanceId || ''),
    statementRecord(scope, context, generated.cashFlowStatement, 'cash_flow_statement', latestTrialBalance?.trialBalanceId || '')
  ];
  store.accountingFinancialStatements.unshift(...statements);
  appendAccountingEvent(store, context, accountBook, 'financial_statement', statements.map((item) => item.statementId).join(','), 'accounting:financial_statements_generated', {
    period,
    statementTypes: statements.map((item) => item.statementType)
  });
  return {
    ok: true,
    statements,
    trialBalance: generated.trialBalance,
    apiVersion: ACCOUNTING_SERVICE_API_VERSION
  };
}

export function exportAccountingReport(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_REPORT);
  const { scope } = resolveAccountingScope(store, context, input);
  const period = normalizePeriod(input.period || currentPeriod());
  const statementTypes = Array.isArray(input.statementTypes) && input.statementTypes.length
    ? input.statementTypes
    : ['balance_sheet', 'income_statement', 'cash_flow_statement'];
  const statements = scopedFinancialStatements(store, scope)
    .filter((item) => item.period === period && statementTypes.includes(item.statementType));
  if (!statements.length) throw codedError('FINANCIAL_STATEMENT_NOT_FOUND');
  const exportRecord = {
    exportId: newId('accounting_report_export'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: scope.enterpriseId,
    accountBookId: scope.accountBookId,
    period,
    statementTypes,
    format: enumText(input.format || 'json', ['json', 'xlsx', 'pdf'], 'EXPORT_FORMAT'),
    status: 'ready',
    recordCount: statements.length,
    createdBy: context.actorUserId,
    createdAt: now(),
    serviceVersion: ACCOUNTING_SERVICE_API_VERSION
  };
  store.accountingReportExports.unshift(exportRecord);
  appendAccountingEvent(store, context, exportRecord, 'accounting_report_export', exportRecord.exportId, 'accounting:report_export_created');
  return { ok: true, export: exportRecord, statements };
}

export function runFilingPreparationCheck(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_REPORT);
  const { scope } = resolveAccountingScope(store, context, input);
  const period = normalizePeriod(input.period || currentPeriod());
  const statements = latestStatementsByType(scopedFinancialStatements(store, scope), period);
  const missingStatements = ['balance_sheet', 'income_statement', 'cash_flow_statement']
    .filter((type) => !statements[type]);
  const trialBalance = scopedTrialBalances(store, scope).find((item) => item.period === period) || null;
  const checks = [
    filingCheck('trial_balance_generated', '试算平衡已生成', Boolean(trialBalance), '由 Accounting OS 生成'),
    filingCheck('trial_balance_balanced', '借贷平衡', Boolean(trialBalance?.balanced), '按正式凭证和总账汇总'),
    filingCheck('statements_generated', '三大报表已生成', missingStatements.length === 0, missingStatements.join(',') || '已齐全')
  ];
  const ready = checks.every((item) => item.status === 'pass');
  const filingPreparation = {
    ...createFilingPreparation({
      ...scope,
      filingPreparationId: input.filingPreparationId || newId('filing_preparation'),
      period,
      filingType: input.filingType || 'vat',
      status: ready ? FILING_PREPARATION_STATUS.READY_FOR_REVIEW : FILING_PREPARATION_STATUS.DRAFT,
      statementIds: Object.values(statements).filter(Boolean).map((item) => item.statementId),
      documentIds: scopedDocuments(store, scope).filter((item) => !item.period || item.period === period).map((item) => item.documentId),
      riskCodes: checks.filter((item) => item.status !== 'pass').map((item) => item.code),
      preparedBy: context.actorUserId
    }),
    organizationId: context.organizationId,
    checks,
    createdBy: context.actorUserId,
    createdAt: now(),
    updatedAt: now(),
    serviceVersion: ACCOUNTING_SERVICE_API_VERSION
  };
  store.accountingFilingPreparations.unshift(filingPreparation);
  appendAccountingEvent(store, context, filingPreparation, 'filing_preparation', filingPreparation.filingPreparationId, 'accounting:filing_preparation_checked', {
    ready
  });
  return { ok: true, ready, filingPreparation, checks };
}

export function archiveFilingReceipt(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_REVIEW);
  const filingPreparation = findFilingPreparation(store, context, input.filingPreparationId);
  const receipt = {
    ...createFilingReceipt({
      ...filingPreparation,
      filingReceiptId: input.filingReceiptId || newId('filing_receipt'),
      filingPreparationId: filingPreparation.filingPreparationId,
      receiptType: input.receiptType || 'external_filing_receipt',
      attachmentId: input.attachmentId,
      uploadedBy: context.actorUserId,
      uploadedAt: now()
    }),
    organizationId: context.organizationId,
    archiveNote: cleanText(input.archiveNote || '', 500),
    createdBy: context.actorUserId,
    createdAt: now(),
    serviceVersion: ACCOUNTING_SERVICE_API_VERSION
  };
  store.accountingFilingReceipts.unshift(receipt);
  const updatedPreparation = {
    ...filingPreparation,
    status: FILING_PREPARATION_STATUS.RECEIPT_ARCHIVED,
    updatedAt: now(),
    reviewedBy: context.actorUserId
  };
  replaceById(store.accountingFilingPreparations, filingPreparation.filingPreparationId, updatedPreparation, 'filingPreparationId');
  appendAccountingEvent(store, context, receipt, 'filing_receipt', receipt.filingReceiptId, 'accounting:filing_receipt_archived', {
    filingPreparationId: filingPreparation.filingPreparationId
  });
  return { ok: true, filingReceipt: receipt, filingPreparation: updatedPreparation };
}

function resolvePostingSource(store, context, input, command) {
  const aiArtifactId = cleanText(input.aiArtifactId || (command.sourceType === 'ai' ? command.resourceId : ''), 120);
  if (aiArtifactId) return resolveAIVoucherDraftPostingSource(store, context, aiArtifactId);
  return resolveAccountingVoucherDraftPostingSource(store, context, input.voucherDraftId);
}

function resolveAccountingVoucherDraftPostingSource(store, context, voucherDraftId) {
  const voucherDraft = findVoucherDraft(store, context, voucherDraftId);
  if (voucherDraft.status !== VOUCHER_DRAFT_STATUS.APPROVED) throw codedError('VOUCHER_DRAFT_NOT_APPROVED');
  const { scope } = resolveAccountingScope(store, context, {
    enterpriseId: voucherDraft.enterpriseId,
    accountBookId: voucherDraft.accountBookId
  });
  return {
    sourceType: 'accounting_voucher_draft',
    scope,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    enterpriseId: scope.enterpriseId,
    accountBookId: scope.accountBookId,
    voucherDraftId: voucherDraft.voucherDraftId,
    aiArtifactId: voucherDraft.aiArtifactId || '',
    workflowProposalId: '',
    workflowWorkItemId: '',
    period: voucherDraft.period,
    occurredAt: voucherDraft.occurredAt,
    summary: voucherDraft.summary,
    sourceDocumentIds: voucherDraft.sourceDocumentIds || [],
    lines: voucherDraft.lines || [],
    resource: voucherDraft
  };
}

function resolveAIVoucherDraftPostingSource(store, context, aiArtifactId) {
  const artifact = findScopedAIArtifact(store, context, aiArtifactId);
  if (artifact.outputType !== 'voucher_draft') throw codedError('AI_ARTIFACT_NOT_VOUCHER_DRAFT');
  if (artifact.status !== 'approved' || artifact.reviewStatus !== 'approved') {
    throw codedError('VOUCHER_DRAFT_ARTIFACT_NOT_APPROVED');
  }
  const { scope } = resolveAccountingScope(store, context, {
    enterpriseId: artifact.enterpriseId,
    accountBookId: artifact.accountBookId
  });
  const reviewedPayload = artifact.humanReviewedPayload || artifact.outputPayload;
  const voucherDraft = safeObject(reviewedPayload?.voucherDraft, 'AI_VOUCHER_DRAFT_PAYLOAD');
  const workflowProposal = findWorkflowProposalForArtifact(store, context, artifact);
  return {
    sourceType: 'ai_artifact_voucher_draft',
    scope,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    enterpriseId: scope.enterpriseId,
    accountBookId: scope.accountBookId,
    voucherDraftId: cleanText(voucherDraft.voucherDraftId || '', 100),
    aiArtifactId: artifact.artifactId,
    workflowProposalId: workflowProposal?.workflowProposalId || cleanText(reviewedPayload?.workflowProposalId || '', 120),
    workflowWorkItemId: workflowProposal?.workflowWorkItemId || cleanText(reviewedPayload?.workflowWorkItemId || '', 120),
    period: voucherDraft.period || reviewedPayload?.period || workflowProposal?.period,
    occurredAt: voucherDraft.occurredAt,
    summary: voucherDraft.summary,
    sourceDocumentIds: voucherDraft.sourceDocumentIds || artifact.sourceRefs
      .filter((ref) => ref.resourceType === 'accounting_document')
      .map((ref) => ref.resourceId),
    lines: voucherDraft.lines || [],
    resource: artifact,
    artifact,
    workflowProposal
  };
}

function findPostingBusinessCommand(store, context, businessCommandId) {
  const id = requiredText(businessCommandId, 'BUSINESS_COMMAND_ID', 120);
  const command = (store.businessCommands || []).find((item) => item.businessCommandId === id);
  if (!command || command.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, command.enterpriseId)) {
    throw codedError('BUSINESS_COMMAND_NOT_FOUND');
  }
  return command;
}

function assertVoucherPostingCommand(command) {
  if (command.operation !== 'accounting.voucher_entry.post') throw codedError('INVALID_POSTING_COMMAND_OPERATION');
  if (command.riskLevel !== 'L3') throw codedError('ACCOUNTING_POSTING_REQUIRES_L3');
  if (command.resourceType !== 'voucher_entry') throw codedError('INVALID_POSTING_COMMAND_RESOURCE');
}

function assertPostingCommandMatchesSource(command, source) {
  if (command.organizationId !== source.organizationId
    || command.enterpriseId !== source.enterpriseId
    || command.accountBookId !== source.accountBookId) {
    throw codedError('POSTING_COMMAND_SCOPE_MISMATCH');
  }
  const validResourceIds = [source.voucherDraftId, source.aiArtifactId].filter(Boolean);
  if (command.resourceId && !validResourceIds.includes(command.resourceId)) {
    throw codedError('POSTING_COMMAND_SOURCE_MISMATCH');
  }
}

function findPostingApproval(store, context, command) {
  const approvalRequestId = requiredText(command.approvalRequestId, 'APPROVAL_REQUEST_ID', 120);
  const approval = (store.approvalRequests || []).find((item) => item.approvalRequestId === approvalRequestId);
  if (!approval || approval.organizationId !== context.organizationId
    || approval.businessCommandId !== command.businessCommandId
    || !canAccessEnterprise(store, context, approval.enterpriseId)) {
    throw codedError('APPROVAL_REQUEST_NOT_FOUND');
  }
  return approval;
}

function assertPostingApprovalApproved(command, approval) {
  if (approval.status !== 'approved' || command.status !== 'approved') throw codedError('COMMAND_NOT_APPROVED');
}

function findPostedVoucherForSource(store, source) {
  return scopedVoucherEntries(store, source)
    .find((entry) => {
      if (source.sourceType === 'ai_artifact_voucher_draft') return entry.aiArtifactId === source.aiArtifactId;
      return entry.voucherDraftId === source.voucherDraftId;
    }) || null;
}

function postedVoucherDuplicate(store, source, voucherEntry) {
  return {
    ok: true,
    duplicate: true,
    voucherEntry,
    ledgerEntries: scopedLedgerEntries(store, source).filter((entry) => entry.voucherEntryId === voucherEntry.voucherEntryId),
    executionRecord: (store.executionRecords || []).find((record) => record.executionRecordId === voucherEntry.executionRecordId) || null,
    trialBalance: latestTrialBalanceForSource(store, source),
    statements: latestStatementsForSource(store, source)
  };
}

function linkPostingSourceExecution(store, source, refs) {
  if (source.artifact) {
    source.artifact.linkedExecutionRecordId = refs.executionRecordId;
    source.artifact.linkedBusinessCommandId = refs.businessCommandId || source.artifact.linkedBusinessCommandId;
    source.artifact.linkedApprovalRequestId = refs.approvalRequestId || source.artifact.linkedApprovalRequestId;
    source.artifact.updatedAt = now();
  }
  if (source.workflowProposal) {
    source.workflowProposal.postingExecutionRecordId = refs.executionRecordId;
    source.workflowProposal.postedVoucherEntryId = refs.voucherEntryId;
    source.workflowProposal.updatedAt = now();
  }
}

function refreshReportsForPostedVoucher(store, context, source) {
  const trial = generateAccountingTrialBalance(store, context, {
    enterpriseId: source.enterpriseId,
    accountBookId: source.accountBookId,
    period: source.period
  });
  const statements = generateAccountingFinancialStatements(store, context, {
    enterpriseId: source.enterpriseId,
    accountBookId: source.accountBookId,
    period: source.period
  });
  return { trialBalance: trial.trialBalance, statements: statements.statements };
}

function latestTrialBalanceForSource(store, source) {
  return scopedTrialBalances(store, source)
    .filter((item) => item.period === source.period)
    .sort(sortCreatedDesc)[0] || null;
}

function latestStatementsForSource(store, source) {
  return Object.values(latestStatementsByType(scopedFinancialStatements(store, source), source.period));
}

function findScopedAIArtifact(store, context, artifactId) {
  const id = requiredText(artifactId, 'AI_ARTIFACT_ID', 120);
  const artifact = (store.aiArtifacts || []).find((item) => item.artifactId === id);
  if (!artifact || artifact.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, artifact.enterpriseId)) {
    throw codedError('AI_ARTIFACT_NOT_FOUND');
  }
  return artifact;
}

function findWorkflowProposalForArtifact(store, context, artifact) {
  const effectivePayload = artifact.humanReviewedPayload || artifact.outputPayload;
  const workflowProposalId = cleanText(effectivePayload?.workflowProposalId || '', 120);
  if (!workflowProposalId) return null;
  const proposal = (store.agentWorkflowProposals || []).find((item) => item.workflowProposalId === workflowProposalId);
  if (!proposal || proposal.organizationId !== context.organizationId
    || proposal.enterpriseId !== artifact.enterpriseId
    || proposal.accountBookId !== artifact.accountBookId
    || !canAccessEnterprise(store, context, proposal.enterpriseId)) {
    throw codedError('WORKFLOW_PROPOSAL_NOT_FOUND');
  }
  if (proposal.voucherDraftArtifactId && proposal.voucherDraftArtifactId !== artifact.artifactId) {
    throw codedError('VOUCHER_DRAFT_ARTIFACT_NOT_LINKED_TO_PROPOSAL');
  }
  return proposal;
}

export function seedAccountingDocument(store, context, input = {}) {
  ensureCollections(store);
  assertPermission(context, PERMISSIONS.ACCOUNTING_DRAFT_WRITE);
  const { scope } = resolveAccountingScope(store, context, input);
  const document = {
    ...createAccountingDocument({
      ...scope,
      documentId: input.documentId || newId('accounting_document'),
      sourceType: input.sourceType || 'upload',
      documentType: input.documentType || 'other',
      fileName: input.fileName || '',
      attachmentId: input.attachmentId || '',
      period: input.period || null,
      uploadedBy: input.uploadedBy || context.actorUserId,
      uploadedAt: input.uploadedAt || now()
    }),
    organizationId: context.organizationId,
    createdBy: context.actorUserId,
    createdAt: now(),
    serviceVersion: ACCOUNTING_SERVICE_API_VERSION
  };
  store.accountingDocuments.unshift(document);
  return document;
}

function resolveAccountingScope(store, context, input = {}) {
  const enterpriseId = requiredText(input.enterpriseId, 'ENTERPRISE_ID', 80);
  if (!canAccessEnterprise(store, context, enterpriseId)) throw codedError('ENTERPRISE_NOT_FOUND');
  const accountBookId = requiredText(input.accountBookId, 'ACCOUNT_BOOK_ID', 80);
  const accountBook = scopedAccountBooks(store, context, enterpriseId)
    .find((item) => item.accountBookId === accountBookId);
  if (!accountBook) throw codedError('ACCOUNT_BOOK_NOT_FOUND');
  const scope = {
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId,
    accountBookId
  };
  return { accountBook, scope };
}

function scopedAccountBooks(store, context, enterpriseId = '') {
  ensureCollections(store);
  const storedBooks = store.accountBooks.filter((item) => {
    return item.organizationId === context.organizationId
      && (!enterpriseId || item.enterpriseId === enterpriseId)
      && canAccessEnterprise(store, context, item.enterpriseId);
  });
  const storedIds = new Set(storedBooks.map((item) => item.accountBookId));
  const derivedBooks = (store.enterprises || [])
    .filter((enterprise) => enterprise.organizationId === context.organizationId
      && (!enterpriseId || enterprise.id === enterpriseId)
      && canAccessEnterprise(store, context, enterprise.id))
    .map((enterprise) => {
      const accountBookId = `book_${enterprise.id}`;
      if (storedIds.has(accountBookId)) return null;
      return {
        ...createDomainAccountBook({
          tenantId: context.organizationId,
          organizationId: context.organizationId,
          enterpriseId: enterprise.id,
          accountBookId,
          name: `${enterprise.name || enterprise.id}账套`,
          currentPeriod: currentPeriod()
        }),
        organizationId: context.organizationId,
        source: 'derived_enterprise_default',
        serviceVersion: ACCOUNTING_SERVICE_API_VERSION
      };
    })
    .filter(Boolean);
  return [...storedBooks, ...derivedBooks];
}

function statementRecord(scope, context, statement, statementType, trialBalanceId = '') {
  return {
    ...createFinancialStatementRecord({
      ...scope,
      statementId: newId(`statement_${statementType}`),
      statementType,
      period: statement.period,
      status: FINANCIAL_STATEMENT_STATUS.DRAFT,
      trialBalanceId,
      lines: statement.lines,
      totals: statement.totals,
      generatedBy: context.actorUserId,
      generatedAt: now()
    }),
    organizationId: context.organizationId,
    createdBy: context.actorUserId,
    createdAt: now(),
    serviceVersion: ACCOUNTING_SERVICE_API_VERSION
  };
}

function reportVouchersForPeriod(store, scope, period) {
  return scopedVoucherEntries(store, scope)
    .filter((entry) => entry.period === period)
    .map((entry) => buildAccountingVoucher({
      tenantId: entry.tenantId,
      accountBookId: entry.accountBookId,
      enterpriseId: entry.enterpriseId,
      id: entry.voucherEntryId,
      period: entry.period,
      occurredAt: entry.occurredAt,
      voucherNo: entry.voucherNo,
      summary: entry.summary,
      status: 'posted',
      reviewStatus: 'approved',
      sourceDocumentIds: entry.sourceDocumentIds || [],
      lines: entry.lines,
      createdBy: entry.createdBy || entry.postedBy
    }));
}

function toReportBook(accountBook) {
  return createReportAccountBook({
    tenantId: accountBook.tenantId,
    accountBookId: accountBook.accountBookId,
    enterpriseId: accountBook.enterpriseId,
    name: accountBook.name,
    accountingStandard: accountBook.accountingStandard,
    baseCurrency: accountBook.baseCurrency,
    status: accountBook.status
  });
}

function subjectBalances(entries) {
  const rows = new Map();
  for (const entry of entries) {
    const key = entry.accountCode;
    const row = rows.get(key) || {
      accountCode: entry.accountCode,
      accountName: entry.accountName,
      debitCents: 0,
      creditCents: 0,
      balanceCents: 0,
      direction: 'debit',
      entryCount: 0
    };
    row.debitCents += Number(entry.debitCents || 0);
    row.creditCents += Number(entry.creditCents || 0);
    row.balanceCents = row.debitCents - row.creditCents;
    row.direction = row.balanceCents >= 0 ? 'debit' : 'credit';
    row.entryCount += 1;
    rows.set(key, row);
  }
  return [...rows.values()].sort((left, right) => left.accountCode.localeCompare(right.accountCode));
}

function latestStatementsByType(statements, period) {
  return statements
    .filter((item) => item.period === period)
    .sort(sortCreatedDesc)
    .reduce((result, item) => {
      if (!result[item.statementType]) result[item.statementType] = item;
      return result;
    }, {});
}

function scopedDocuments(store, scope) {
  return (store.accountingDocuments || []).filter((item) => sameScope(scope, item));
}

function scopedVoucherDrafts(store, scope) {
  return (store.accountingVoucherDrafts || []).filter((item) => sameScope(scope, item));
}

function scopedVoucherEntries(store, scope) {
  return (store.accountingVoucherEntries || []).filter((item) => sameScope(scope, item));
}

function scopedLedgerEntries(store, scope) {
  return (store.accountingLedgerEntries || []).filter((item) => sameScope(scope, item));
}

function scopedTrialBalances(store, scope) {
  return (store.accountingTrialBalances || []).filter((item) => sameScope(scope, item));
}

function scopedFinancialStatements(store, scope) {
  return (store.accountingFinancialStatements || []).filter((item) => sameScope(scope, item));
}

function scopedFilingPreparations(store, scope) {
  return (store.accountingFilingPreparations || []).filter((item) => sameScope(scope, item));
}

function sameScope(scope, item) {
  return item.tenantId === scope.tenantId
    && item.enterpriseId === scope.enterpriseId
    && item.accountBookId === scope.accountBookId;
}

function findVoucherDraft(store, context, voucherDraftId) {
  const id = requiredText(voucherDraftId, 'VOUCHER_DRAFT_ID', 100);
  const voucherDraft = (store.accountingVoucherDrafts || []).find((item) => item.voucherDraftId === id);
  if (!voucherDraft || voucherDraft.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, voucherDraft.enterpriseId)) {
    throw codedError('VOUCHER_DRAFT_NOT_FOUND');
  }
  return voucherDraft;
}

function findBookkeepingVoucherSuggestion(store, context, voucherDraftId) {
  const id = requiredText(voucherDraftId, 'VOUCHER_DRAFT_ID', 120);
  const voucherDraft = (store.voucherDrafts || []).find((item) => item.id === id);
  if (!voucherDraft || voucherDraft.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, voucherDraft.enterpriseId)) {
    throw codedError('VOUCHER_DRAFT_NOT_FOUND');
  }
  return voucherDraft;
}

function findFilingPreparation(store, context, filingPreparationId) {
  const id = requiredText(filingPreparationId, 'FILING_PREPARATION_ID', 100);
  const filingPreparation = (store.accountingFilingPreparations || []).find((item) => item.filingPreparationId === id);
  if (!filingPreparation || filingPreparation.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, filingPreparation.enterpriseId)) {
    throw codedError('FILING_PREPARATION_NOT_FOUND');
  }
  return filingPreparation;
}

function replaceVoucherDraftStatus(store, current, status, patch = {}) {
  const updated = {
    ...current,
    ...patch,
    status,
    updatedAt: now(),
    version: current.version + 1
  };
  replaceById(store.accountingVoucherDrafts, current.voucherDraftId, updated, 'voucherDraftId');
  return updated;
}

function replaceById(collection, id, value, field) {
  const index = collection.findIndex((item) => item[field] === id);
  if (index < 0) throw codedError('RESOURCE_NOT_FOUND');
  collection.splice(index, 1, value);
}

function appendAccountingEvent(store, context, resource, resourceType, resourceId, action, details = {}) {
  store.accountingServiceEvents.unshift({
    eventId: newId('accounting_service_event'),
    tenantId: context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: resource.enterpriseId || null,
    accountBookId: resource.accountBookId || '',
    actorUserId: context.actorUserId,
    action,
    resourceType,
    resourceId,
    details: sanitizeSummary(details),
    createdAt: now(),
    serviceVersion: ACCOUNTING_SERVICE_API_VERSION
  });
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: resource.enterpriseId || null,
    action,
    resourceType,
    resourceId,
    result: 'success',
    details
  });
}

function ensureCollections(store) {
  store.accountBooks = Array.isArray(store.accountBooks) ? store.accountBooks : [];
  store.accountingPeriods = Array.isArray(store.accountingPeriods) ? store.accountingPeriods : [];
  store.accountingDocuments = Array.isArray(store.accountingDocuments) ? store.accountingDocuments : [];
  store.accountingVoucherDrafts = Array.isArray(store.accountingVoucherDrafts) ? store.accountingVoucherDrafts : [];
  store.accountingVoucherEntries = Array.isArray(store.accountingVoucherEntries) ? store.accountingVoucherEntries : [];
  store.accountingLedgerEntries = Array.isArray(store.accountingLedgerEntries) ? store.accountingLedgerEntries : [];
  store.accountingTrialBalances = Array.isArray(store.accountingTrialBalances) ? store.accountingTrialBalances : [];
  store.accountingFinancialStatements = Array.isArray(store.accountingFinancialStatements) ? store.accountingFinancialStatements : [];
  store.accountingReportExports = Array.isArray(store.accountingReportExports) ? store.accountingReportExports : [];
  store.accountingFilingPreparations = Array.isArray(store.accountingFilingPreparations) ? store.accountingFilingPreparations : [];
  store.accountingFilingReceipts = Array.isArray(store.accountingFilingReceipts) ? store.accountingFilingReceipts : [];
  store.accountingOpeningBalances = Array.isArray(store.accountingOpeningBalances) ? store.accountingOpeningBalances : [];
  store.accountingServiceEvents = Array.isArray(store.accountingServiceEvents) ? store.accountingServiceEvents : [];
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
}

function assertPermission(context, permission) {
  if (!context || context.roles?.includes('system_admin') || !context.permissions?.includes(permission)) {
    throw codedError('PERMISSION_DENIED');
  }
}

function assertDraftEditable(voucherDraft) {
  if (![VOUCHER_DRAFT_STATUS.DRAFT, VOUCHER_DRAFT_STATUS.REJECTED].includes(voucherDraft.status)) {
    throw codedError('VOUCHER_DRAFT_NOT_EDITABLE');
  }
}

function assertAccountingPeriodOpen(store, voucherDraft) {
  const closed = store.accountingPeriods.some((item) => {
    return item.organizationId === voucherDraft.organizationId
      && item.enterpriseId === voucherDraft.enterpriseId
      && item.accountBookId === voucherDraft.accountBookId
      && item.period === voucherDraft.period
      && item.status === 'closed';
  }) || (store.bookkeepingPeriodClosings || []).some((item) => {
    return item.organizationId === voucherDraft.organizationId
      && item.enterpriseId === voucherDraft.enterpriseId
      && item.period === voucherDraft.period
      && item.status === 'closed';
  });
  if (closed) throw codedError('ACCOUNTING_PERIOD_CLOSED');
}

function accountingVoucherDraftAllowedActions(context, voucherDraft) {
  const actions = [];
  if ([VOUCHER_DRAFT_STATUS.DRAFT, VOUCHER_DRAFT_STATUS.REJECTED].includes(voucherDraft.status)
    && hasAccountingPermission(context, PERMISSIONS.ACCOUNTING_DRAFT_WRITE)) {
    actions.push('update', 'submit_review');
  }
  if (voucherDraft.status === VOUCHER_DRAFT_STATUS.PENDING_REVIEW
    && voucherDraft.createdBy !== context.actorUserId
    && hasAccountingPermission(context, PERMISSIONS.ACCOUNTING_REVIEW)) {
    actions.push('review');
  }
  if (voucherDraft.status === VOUCHER_DRAFT_STATUS.APPROVED
    && hasAccountingPermission(context, PERMISSIONS.ACCOUNTING_POST)) {
    actions.push('request_posting');
  }
  return actions;
}

function hasAccountingPermission(context, permission) {
  return Boolean(context && !context.roles?.includes('system_admin') && context.permissions?.includes(permission));
}

function assertVersion(resource, version) {
  if (!Number.isInteger(Number(version)) || Number(version) !== resource.version) {
    throw codedError('ACCOUNTING_VERSION_CONFLICT');
  }
}

function nextVoucherNo(store, scope) {
  const count = scopedVoucherEntries(store, scope).filter((entry) => entry.period === scope.period).length + 1;
  return `记-${String(count).padStart(3, '0')}`;
}

function filingCheck(code, label, passed, detail) {
  return { code, label, status: passed ? 'pass' : 'block', detail };
}

function sortCreatedDesc(left, right) {
  return String(right.createdAt || right.generatedAt || '').localeCompare(String(left.createdAt || left.generatedAt || ''));
}

function sanitizeSummary(value) {
  return JSON.parse(JSON.stringify(value || {})
    .replace(/("(?:password|token|apiKey|cookie|authorization)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"'));
}

function safeObject(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw codedError(`INVALID_${field}`);
  return value;
}

function enumText(value, allowed, field) {
  const text = requiredText(value, field, 80);
  if (!allowed.includes(text)) throw codedError(`INVALID_${field}`);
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

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function now() {
  return new Date().toISOString();
}

function currentPeriod() {
  return new Date().toISOString().slice(0, 7);
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
