import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresAccountingService } from './accounting/postgres-service.js';
import {
  approveAccountingVoucherDraft,
  createAccountingVoucherDraft,
  requestAccountingVoucherPosting,
  submitAccountingVoucherForReview
} from './accounting/service.js';
import { decideApprovalRequest } from './execution-control/layer.js';
import {
  attachT80TaskWorkflowExecution,
  transitionT80TaxTaskWorkflow
} from './t80/standard-configuration.js';

test('postgres accounting read derives scope and delegates to Accounting Service', async () => {
  const repository = {
    calls: [],
    async loadReadStore(context, input) {
      this.calls.push({ context, input });
      return accountingStore();
    }
  };
  const actor = {
    id: 'operator_a', organizationId: 'org_a', roles: ['finance_operator'], permissions: ['accounting.read']
  };
  const service = new PostgresAccountingService(repository, auth(actor));

  const result = await service.handle('/api/accounting/account-books/list', 'token', { organizationId: 'forged' });

  assert.equal(result.ok, true);
  assert.equal(repository.calls[0].context.organizationId, 'org_a');
  assert.equal(result.accountBooks[0].accountBookId, 'book_a');
});

test('postgres accounting read routes run before aggregate store loading', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const nativeAccounting = source.indexOf('await handlePostgresAccountingApi(req, res, url, body)');
  const aggregateRead = source.indexOf('const store = await readStore();', source.indexOf('const body = await readBody(req)'));
  assert.notEqual(nativeAccounting, -1);
  assert.equal(nativeAccounting < aggregateRead, true);
});

test('postgres accounting rejects platform administrators before loading formal accounting facts', async () => {
  const repository = {
    readCalls: 0,
    async loadReadStore() {
      this.readCalls += 1;
      return accountingStore();
    }
  };
  const actor = {
    id: 'platform_admin', organizationId: 'org_platform', roles: ['system_admin'], permissions: ['platform.manage']
  };
  const service = new PostgresAccountingService(repository, auth(actor));

  await assert.rejects(
    () => service.handle('/api/accounting/account-books/list', 'token', {}),
    (error) => error.code === 'PERMISSION_DENIED' && error.httpStatus === 403
  );
  assert.equal(repository.readCalls, 0);
});

test('postgres accounting create persists only the scoped mutation', async () => {
  const store = accountingStore();
  const repository = {
    persisted: [],
    async loadMutationStore() { return { store: structuredClone(store), scope: { enterpriseId: 'enterprise_a', accountBookId: 'book_a' } }; },
    async persistChanges(before, after) { this.persisted.push({ before, after }); }
  };
  const actor = {
    id: 'operator_a', organizationId: 'org_a', roles: ['finance_operator'],
    permissions: ['accounting.read', 'accounting.draft_write']
  };
  const service = new PostgresAccountingService(repository, auth(actor));

  const result = await service.handle('/api/accounting/voucher-drafts/create', 'token', {
    enterpriseId: 'enterprise_a', accountBookId: 'book_a', period: '2026-07',
    occurredAt: '2026-07-12', summary: '测试凭证', idempotencyKey: 'idem_a',
    lines: [
      { accountCode: '1002', accountName: '银行存款', debitCents: 100, creditCents: 0 },
      { accountCode: '6001', accountName: '主营业务收入', debitCents: 0, creditCents: 100 }
    ]
  });

  assert.equal(result.ok, true);
  assert.equal(repository.persisted.length, 1);
  assert.equal(repository.persisted[0].after.accountingVoucherDrafts.length, 1);
  assert.equal(repository.persisted[0].after.auditLogs.length, 1);
});

test('postgres accounting adopts bookkeeping suggestion in one repository mutation', async () => {
  const store = accountingStore();
  store.voucherDrafts = [{
    id: 'suggestion_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', documentId: 'document_a',
    ocrResultId: 'ocr_a', status: 'pending_review', title: '建议', summary: '摘要',
    debitAccount: '银行存款', creditAccount: '主营业务收入', amountCents: 100,
    taxAmountCents: 0, currency: 'CNY', occurredAt: '2026-07-12', version: 1,
    createdBy: 'operator_a', createdAt: 'before', updatedAt: 'before'
  }];
  store.voucherDraftEvents = [];
  store.bookkeepingDocuments = [{ id: 'document_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', status: 'ocr_completed' }];
  const repository = {
    persisted: [],
    async loadMutationStore() { return { store: structuredClone(store), scope: { enterpriseId: 'enterprise_a', accountBookId: 'book_a' } }; },
    async persistChanges(before, after) { this.persisted.push({ before, after }); }
  };
  const actor = {
    id: 'reviewer_a', organizationId: 'org_a', roles: ['reviewer'],
    permissions: ['accounting.read', 'accounting.draft_write', 'bookkeeping.voucher_review']
  };
  const service = new PostgresAccountingService(repository, auth(actor));

  const result = await service.handle('/api/accounting/voucher-drafts/from-bookkeeping-review', 'token', {
    voucherDraftId: 'suggestion_a', version: 1, decision: 'adopt', accountBookId: 'book_a',
    period: '2026-07', idempotencyKey: 'adopt_a',
    lines: [
      { accountCode: '1002', accountName: '银行存款', debitCents: 100, creditCents: 0 },
      { accountCode: '6001', accountName: '主营业务收入', debitCents: 0, creditCents: 100 }
    ]
  });

  assert.equal(result.ok, true);
  assert.equal(repository.persisted[0].after.voucherDrafts[0].status, 'approved');
  assert.equal(repository.persisted[0].after.accountingVoucherDrafts[0].status, 'pending_review');
});

test('postgres formal posting persists the Accounting Service write on the linked T80 task without trusting body identity', async () => {
  const store = accountingStore();
  const operator = accountingContext('operator_a', ['finance_operator'], [
    'accounting.read', 'accounting.draft_write', 'accounting.post'
  ]);
  const reviewer = accountingContext('reviewer_a', ['reviewer'], [
    'accounting.read', 'accounting.review', 'accounting.post'
  ]);
  const admin = accountingContext('admin_a', ['organization_admin'], [
    'accounting.read', 'accounting.review', 'accounting.post'
  ]);
  const linkedTask = approvedT80BookkeepingTask(store, operator, reviewer);
  const created = createAccountingVoucherDraft(store, operator, {
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    period: '2026-07',
    occurredAt: '2026-07-12',
    summary: 'T80 联动正式凭证',
    lines: [
      { accountCode: '1002', accountName: '银行存款', debitCents: 100, creditCents: 0 },
      { accountCode: '6001', accountName: '主营业务收入', debitCents: 0, creditCents: 100 }
    ]
  });
  const submitted = submitAccountingVoucherForReview(store, operator, {
    voucherDraftId: created.voucherDraft.voucherDraftId,
    version: created.voucherDraft.version
  });
  const approved = approveAccountingVoucherDraft(store, reviewer, {
    voucherDraftId: submitted.voucherDraft.voucherDraftId,
    version: submitted.voucherDraft.version
  });
  const requested = requestAccountingVoucherPosting(store, reviewer, {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    idempotencyKey: 'postgres_t80_posting',
    t80TaskId: linkedTask.id,
    t80ExpectedVersion: linkedTask.version
  });
  decideApprovalRequest(store, admin, {
    approvalRequestId: requested.businessCommand.approvalRequestId,
    decision: 'approve'
  });
  const repository = {
    persisted: [],
    async loadMutationStore() {
      return {
        store: structuredClone(store),
        scope: { enterpriseId: 'enterprise_a', accountBookId: 'book_a' }
      };
    },
    async persistChanges(before, after) {
      const previousEventIds = new Set(before.taxTaskEvents.map((event) => event.id));
      const linkedEvent = after.taxTaskEvents.find((event) => !previousEventIds.has(event.id));
      if (linkedEvent?.actorUserId !== 'reviewer_a') {
        const error = new Error('tax_task_events_actor_user_id_fkey');
        error.code = '23503';
        throw error;
      }
      this.persisted.push({ before, after });
    }
  };
  const service = new PostgresAccountingService(repository, auth({
    id: 'reviewer_a',
    organizationId: 'org_a',
    roles: ['reviewer'],
    permissions: ['accounting.read', 'accounting.review', 'accounting.post']
  }));

  const result = await service.handle('/api/accounting/vouchers/post', 'token', {
    voucherDraftId: approved.voucherDraft.voucherDraftId,
    businessCommandId: requested.businessCommand.businessCommandId,
    serviceIdentity: 'forged-request-service'
  });

  const after = repository.persisted[0].after;
  const persistedTask = after.taxTasks.find((task) => task.id === linkedTask.id);
  assert.equal(
    persistedTask.t80Execution.state.accountingServiceWriteId,
    result.executionRecord.executionRecordId
  );
  assert.equal(result.t80Execution.id, persistedTask.t80Execution.id);
  assert.equal(after.taxTaskEvents[0].actorUserId, 'reviewer_a');
  assert.equal(
    after.taxTaskEvents[0].before.serviceActor.serviceIdentity,
    'accounting-service'
  );
  assert.equal(
    after.auditLogs.find((log) => log.action === 't80:workflow_execution:transitioned').actorUserId,
    'accounting-service'
  );
  assert.equal(
    after.auditLogs.find((log) => log.action === 't80:workflow_execution:transitioned')
      .details.serviceIdentity,
    'accounting-service'
  );
});

function auth(actor) {
  return { async authenticate() { return { actor, session: { id: 'session_a', authenticationLevel: 'full' } }; } };
}

function accountingContext(actorUserId, roles, permissions) {
  return {
    actorUserId,
    organizationId: 'org_a',
    roles,
    permissions,
    allowedEnterpriseIds: ['enterprise_a'],
    sessionId: `session_${actorUserId}`
  };
}

function approvedT80BookkeepingTask(store, operator, reviewer) {
  const createdAt = '2026-07-30T08:00:00.000Z';
  const task = {
    id: 'task_t80_postgres_accounting',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    type: 'bookkeeping',
    title: '做账审核与正式入账',
    summary: '',
    status: 'created',
    statusLabel: '已登记',
    source: 'postgres_accounting_test',
    sourceMessage: '',
    createdBy: operator.actorUserId,
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey: 't80:postgres-accounting:2026-07',
    version: 1,
    createdAt,
    updatedAt: createdAt
  };
  attachT80TaskWorkflowExecution(store, operator, task, {
    workflowId: 'bookkeeping_review_posting',
    agentId: 'bookkeeping-agent',
    businessPeriod: '2026-07',
    now: createdAt
  });
  store.taxTasks.push(task);
  for (const [index, action] of ['assign', 'start', 'submit_review'].entries()) {
    transitionT80TaxTaskWorkflow(store, operator, {
      taskId: task.id,
      expectedVersion: task.version,
      action,
      actorRole: 'accounting_operator',
      reason: `T80 做账流程 ${action}`,
      now: `2026-07-30T08:0${index + 1}:00.000Z`
    });
  }
  transitionT80TaxTaskWorkflow(store, reviewer, {
    taskId: task.id,
    expectedVersion: task.version,
    action: 'approve_review',
    actorRole: 'reviewer',
    reason: '独立审核通过',
    now: '2026-07-30T08:04:00.000Z'
  });
  return task;
}

function accountingStore() {
  return {
    organizations: [{ id: 'org_a', status: 'active' }],
    enterprises: [{ id: 'enterprise_a', organizationId: 'org_a', name: '客户甲', status: 'active' }],
    userEnterpriseAccess: [{ organizationId: 'org_a', enterpriseId: 'enterprise_a', userId: 'operator_a' }],
    accountBooks: [{ accountBookId: 'book_a', tenantId: 'org_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', name: '客户甲账套' }],
    accountingPeriods: [], accountingDocuments: [], accountingVoucherDrafts: [], accountingVoucherEntries: [],
    accountingLedgerEntries: [], accountingTrialBalances: [], accountingFinancialStatements: [],
    accountingReportExports: [], accountingFilingPreparations: [], accountingFilingReceipts: [],
    accountingOpeningBalances: [], accountingServiceEvents: [], businessCommands: [], approvalRequests: [],
    executionRecords: [], executionControlEvents: [], taxTasks: [], t80WorkflowExecutions: [],
    taxTaskEvents: [], auditLogs: []
  };
}
