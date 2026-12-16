import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresAccountingRepository } from './repositories/postgres-accounting-repository.js';

test('accounting repository loads only trusted account book collections', async () => {
  const queries = [];
  const repository = new PostgresAccountingRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM enterprises enterprise/.test(text)) {
      return { rows: [{ id: 'enterprise_a', organization_id: 'org_a', name: '客户甲', status: 'active', deleted_at: null }] };
    }
    if (/FROM formal_service_records record/.test(text)) return { rows: [] };
    return { rows: [{ id: 'org_a', status: 'active', deleted_at: null }] };
  }));

  const store = await repository.loadReadStore({
    actorId: 'operator_a', organizationId: 'org_a', roles: ['finance_operator']
  }, { enterpriseId: 'enterprise_a', accountBookId: 'book_a' });

  const formal = queries.find((item) => /FROM formal_service_records record/.test(item.text));
  assert.match(formal.text, /record\.organization_id = \$1/);
  assert.match(formal.text, /record\.enterprise_id = \$3/);
  assert.match(formal.text, /record\.account_book_id = \$4/);
  assert.deepEqual(formal.values.slice(0, 4), ['org_a', expectCollections(), 'enterprise_a', 'book_a']);
  assert.equal(store.enterprises.length, 1);
  assert.deepEqual(store.accountBooks, []);
});

test('accounting repository refuses an enterprise outside trusted grants', async () => {
  const repository = new PostgresAccountingRepository(fakePool(async (text) => {
    if (/FROM enterprises enterprise/.test(text)) return { rows: [] };
    return { rows: [] };
  }));

  await assert.rejects(() => repository.loadReadStore({
    actorId: 'operator_a', organizationId: 'org_a', roles: ['finance_operator']
  }, { enterpriseId: 'enterprise_b', accountBookId: 'book_b' }), (error) => error.code === 'ENTERPRISE_NOT_FOUND');
});

test('accounting repository resolves a voucher id to its trusted account book', async () => {
  const queries = [];
  const repository = new PostgresAccountingRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/record\.record_id = \$2/.test(text)) return { rows: [{ payload_json: JSON.stringify({ enterpriseId: 'enterprise_a', accountBookId: 'book_a' }) }] };
    if (/FROM enterprises enterprise/.test(text)) return { rows: [{ id: 'enterprise_a', organization_id: 'org_a', name: '客户甲', status: 'active' }] };
    if (/FROM formal_service_records record/.test(text)) return { rows: [] };
    return { rows: [{ id: 'org_a', status: 'active' }] };
  }));

  const loaded = await repository.loadMutationStore({
    actorId: 'operator_a', organizationId: 'org_a', roles: ['finance_operator']
  }, { voucherDraftId: 'voucher_a' });

  assert.equal(loaded.scope.enterpriseId, 'enterprise_a');
  assert.equal(loaded.scope.accountBookId, 'book_a');
  assert.equal(queries.some((item) => item.values?.includes('voucher_a')), true);
});

test('accounting repository writes only changed formal records in one transaction', async () => {
  const queries = [];
  const repository = new PostgresAccountingRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/UPDATE formal_service_records/.test(text)) return { rowCount: 1, rows: [] };
    return { rowCount: 1, rows: [] };
  }));
  const before = mutationStore('draft', 1);
  const after = structuredClone(before);
  after.accountingVoucherDrafts[0].status = 'pending_review';
  after.accountingVoucherDrafts[0].version = 2;
  after.accountingVoucherDrafts[0].updatedAt = 'after';
  after.accountingServiceEvents.push({
    eventId: 'event_a', organizationId: 'org_a', enterpriseId: 'enterprise_a',
    accountBookId: 'book_a', action: 'accounting:voucher_submitted_for_review', createdAt: 'after'
  });

  await repository.persistChanges(before, after);

  assert.equal(queries.filter((item) => /UPDATE formal_service_records/.test(item.text)).length, 1);
  assert.equal(queries.some((item) => /INSERT INTO formal_service_records/.test(item.text)), true);
  assert.equal(queries.some((item) => /DELETE FROM/.test(item.text)), false);
});

test('accounting repository persists bookkeeping review and formal draft together', async () => {
  const queries = [];
  const repository = new PostgresAccountingRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/UPDATE voucher_drafts/.test(text)) return { rowCount: 1, rows: [] };
    return { rowCount: 1, rows: [] };
  }));
  const before = mutationStore('draft', 1);
  before.voucherDrafts = [bookkeepingDraft('draft', 1)];
  before.voucherDraftEvents = [];
  before.bookkeepingDocuments = [{ id: 'document_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', status: 'ocr_completed', updatedAt: 'before' }];
  const after = structuredClone(before);
  after.voucherDrafts[0] = bookkeepingDraft('approved', 2);
  after.voucherDraftEvents.push({
    id: 'voucher_event_a', voucherDraftId: 'suggestion_a', organizationId: 'org_a',
    enterpriseId: 'enterprise_a', actorUserId: 'reviewer_a', action: 'voucher:approved',
    before: {}, after: {}, createdAt: 'after'
  });
  after.accountingVoucherDrafts.push({
    voucherDraftId: 'accounting_a', organizationId: 'org_a', tenantId: 'org_a',
    enterpriseId: 'enterprise_a', accountBookId: 'book_a', status: 'pending_review',
    version: 1, createdAt: 'after', updatedAt: 'after'
  });

  await repository.persistChanges(before, after);

  assert.equal(queries.some((item) => /UPDATE voucher_drafts/.test(item.text)), true);
  assert.equal(queries.some((item) => /INSERT INTO voucher_draft_events/.test(item.text)), true);
  assert.equal(queries.some((item) => item.values?.includes('accountingVoucherDrafts')), true);
});

test('accounting repository loads a linked T80 task from the trusted accounting scope', async () => {
  const queries = [];
  const repository = new PostgresAccountingRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/record\.record_id = \$2/.test(text)) {
      return { rows: [{ payload_json: JSON.stringify({ enterpriseId: 'enterprise_a', accountBookId: 'book_a' }) }] };
    }
    if (/FROM enterprises enterprise/.test(text)) {
      return { rows: [{ id: 'enterprise_a', organization_id: 'org_a', name: '客户甲', status: 'active' }] };
    }
    if (/FROM tax_tasks/.test(text)) return { rows: [t80TaskRow()] };
    if (/FROM formal_service_records record/.test(text)) return { rows: [] };
    return { rows: [{ id: 'org_a', status: 'active' }] };
  }));

  const loaded = await repository.loadMutationStore({
    actorId: 'reviewer_a',
    organizationId: 'org_a',
    roles: ['reviewer']
  }, {
    businessCommandId: 'command_a',
    t80TaskId: 'task_t80_accounting',
    t80ExpectedVersion: 5
  });

  assert.equal(loaded.store.taxTasks[0].id, 'task_t80_accounting');
  assert.equal(loaded.store.taxTasks[0].t80Execution.workflowId, 'bookkeeping_review_posting');
  const taskQuery = queries.find((item) => /FROM tax_tasks/.test(item.text));
  assert.match(taskQuery.text, /organization_id = \$1 AND enterprise_id = \$2 AND id = \$3/);
  assert.deepEqual(taskQuery.values, ['org_a', 'enterprise_a', 'task_t80_accounting']);
});

test('accounting repository reloads frozen command provenance and loads its authoritative T80 task', async () => {
  const queries = [];
  const command = t80PostingCommand();
  const repository = new PostgresAccountingRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/record\.record_id = \$2/.test(text)) {
      return { rows: [{ payload_json: JSON.stringify(command) }] };
    }
    if (/FROM enterprises enterprise/.test(text)) {
      return { rows: [{ id: 'enterprise_a', organization_id: 'org_a', name: '客户甲', status: 'active' }] };
    }
    if (/FROM tax_tasks/.test(text)) return { rows: [t80TaskRow()] };
    if (/FROM formal_service_records record/.test(text)
      && values?.some((value) => Array.isArray(value) && value.includes('businessCommands'))) {
      return { rows: [{
        collection_key: 'businessCommands',
        record_id: command.businessCommandId,
        updated_at: command.updatedAt,
        payload_json: JSON.stringify(command)
      }] };
    }
    if (/FROM formal_service_records record/.test(text)) return { rows: [] };
    return { rows: [{ id: 'org_a', status: 'active' }] };
  }));

  const loaded = await repository.loadMutationStore({
    actorId: 'reviewer_a',
    organizationId: 'org_a',
    roles: ['reviewer']
  }, {
    businessCommandId: command.businessCommandId
  });

  assert.equal(
    loaded.store.businessCommands[0].authorizationContext.t80AccountingProvenance.taskId,
    'task_t80_accounting'
  );
  assert.equal(loaded.store.taxTasks[0].id, 'task_t80_accounting');
  const taskQuery = queries.find((item) => /FROM tax_tasks/.test(item.text));
  assert.deepEqual(taskQuery.values, ['org_a', 'enterprise_a', 'task_t80_accounting']);
});

test('accounting repository persists frozen T80 provenance inside the formal business command payload', async () => {
  const queries = [];
  const repository = new PostgresAccountingRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));
  const before = mutationStore('approved', 3);
  before.businessCommands = [];
  const after = structuredClone(before);
  after.businessCommands.push(t80PostingCommand());

  await repository.persistChanges(before, after);

  const insert = queries.find((item) => /INSERT INTO formal_service_records/.test(item.text)
    && item.values?.[1] === 'businessCommands');
  assert.ok(insert);
  const persisted = JSON.parse(insert.values[6]);
  assert.equal(
    persisted.authorizationContext.t80AccountingProvenance.workflowExecutionId,
    't80_execution_task_t80_accounting'
  );
  assert.equal(persisted.authorizationContext.t80AccountingProvenance.voucherDraftId, 'voucher_a');
  assert.equal(persisted.authorizationContext.t80AccountingProvenance.accountBookId, 'book_a');
  assert.equal(persisted.authorizationContext.t80AccountingProvenance.businessPeriod, '2026-07');
});

test('accounting repository persists formal facts and linked T80 state, event and audit in one transaction', async () => {
  const queries = [];
  const repository = new PostgresAccountingRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));
  const before = mutationStore('approved', 3);
  before.taxTasks = [t80Task()];
  before.taxTaskEvents = [];
  const after = structuredClone(before);
  after.accountingVoucherDrafts[0].status = 'posted';
  after.accountingVoucherDrafts[0].version = 4;
  after.accountingVoucherDrafts[0].updatedAt = 'after';
  after.taxTasks[0].version = 6;
  after.taxTasks[0].updatedAt = 'after';
  after.taxTasks[0].t80Execution.state.version = 6;
  after.taxTasks[0].t80Execution.state.accountingServiceWriteId = 'execution_record_a';
  after.taxTaskEvents.push({
    id: 'tax_task_event_a',
    taxTaskId: 'task_t80_accounting',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    actorUserId: 'reviewer_a',
    action: 'updated',
    before: {
      t80Action: 'record_accounting_service_write',
      taskVersion: 5,
      serviceActor: {
        actorType: 'service',
        serviceIdentity: 'accounting-service',
        userId: 'accounting-service',
        role: 'accounting_service'
      }
    },
    after: {
      t80Action: 'record_accounting_service_write',
      taskVersion: 6,
      serviceActor: {
        actorType: 'service',
        serviceIdentity: 'accounting-service',
        userId: 'accounting-service',
        role: 'accounting_service'
      }
    },
    createdAt: 'after'
  });
  after.auditLogs.push({
    id: 'audit_t80_accounting',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    actorUserId: 'accounting-service',
    action: 't80:workflow_execution:transitioned',
    resourceType: 'tax_task',
    resourceId: 'task_t80_accounting',
    details: {
      action: 'record_accounting_service_write',
      serviceIdentity: 'accounting-service',
      initiatedByUserId: 'reviewer_a',
      beforeState: { accountingServiceWriteId: null },
      afterState: { accountingServiceWriteId: 'execution_record_a' }
    },
    createdAt: 'after'
  });

  await repository.persistChanges(before, after);

  assert.equal(queries.some((item) => /UPDATE formal_service_records/.test(item.text)), true);
  assert.equal(queries.some((item) => /UPDATE tax_tasks/.test(item.text)), true);
  assert.equal(queries.some((item) => /INSERT INTO tax_task_events/.test(item.text)
    && item.values?.[4] === 'reviewer_a'), true);
  assert.equal(queries.some((item) => /INSERT INTO audit_logs/.test(item.text)
    && item.values?.includes('accounting-service')), true);
  assert.equal(queries.some((item) => /INSERT INTO audit_logs/.test(item.text)
    && item.values?.includes(JSON.stringify(after.auditLogs[0].details))), true);
  assert.equal(queries.at(-1).text, 'COMMIT');
});

test('accounting repository rolls back formal posting when linked T80 CAS loses', async () => {
  const queries = [];
  const repository = new PostgresAccountingRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/UPDATE tax_tasks/.test(text)) return { rowCount: 0, rows: [] };
    return { rowCount: 1, rows: [] };
  }));
  const before = mutationStore('approved', 3);
  before.taxTasks = [t80Task()];
  before.taxTaskEvents = [];
  const after = structuredClone(before);
  after.accountingVoucherDrafts[0].status = 'posted';
  after.accountingVoucherDrafts[0].version = 4;
  after.accountingVoucherDrafts[0].updatedAt = 'after';
  after.taxTasks[0].version = 6;
  after.taxTasks[0].updatedAt = 'after';
  after.taxTasks[0].t80Execution.state.version = 6;
  after.taxTasks[0].t80Execution.state.accountingServiceWriteId = 'execution_record_a';

  await assert.rejects(
    () => repository.persistChanges(before, after),
    (error) => error.code === 'STORE_VERSION_CONFLICT'
  );

  assert.equal(queries.some((item) => /UPDATE formal_service_records/.test(item.text)), true);
  assert.equal(queries.some((item) => /UPDATE tax_tasks/.test(item.text)), true);
  assert.equal(queries.some((item) => item.text === 'ROLLBACK'), true);
  assert.equal(queries.some((item) => item.text === 'COMMIT'), false);
});

function expectCollections() {
  return [
    'accountBooks', 'accountingPeriods', 'accountingDocuments', 'accountingVoucherDrafts',
    'accountingVoucherEntries', 'accountingLedgerEntries', 'accountingTrialBalances',
    'accountingFinancialStatements', 'accountingReportExports', 'accountingFilingPreparations',
    'accountingFilingReceipts', 'accountingOpeningBalances', 'accountingServiceEvents',
    'businessCommands', 'approvalRequests', 'executionRecords', 'executionControlEvents'
  ];
}

function fakePool(handler) { return { async connect() { return { query: handler, release() {} }; } }; }

function mutationStore(status, version) {
  return {
    organizationId: 'org_a',
    __formalMeta: { 'accountingVoucherDrafts:voucher_a': { updatedAt: 'before' } },
    accountingVoucherDrafts: [{
      voucherDraftId: 'voucher_a', organizationId: 'org_a', tenantId: 'org_a',
      enterpriseId: 'enterprise_a', accountBookId: 'book_a', status, version,
      createdAt: 'before', updatedAt: 'before'
    }],
    accountingServiceEvents: [], auditLogs: []
  };
}

function t80Task() {
  return {
    id: 'task_t80_accounting',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    type: 'bookkeeping',
    title: '做账审核与正式入账',
    summary: '',
    status: 'created',
    statusLabel: '已登记',
    source: 'test',
    sourceMessage: '',
    createdBy: 'operator_a',
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey: 't80:accounting:2026-07',
    version: 5,
    configurationSnapshot: {
      workflowId: 'bookkeeping_review_posting',
      workflowVersionId: 't80-standard-workflows-v1.0.0',
      agentId: 'bookkeeping-agent',
      agentConfigVersionId: 't80-default-agents-v1.0.0',
      knowledgeVersionIds: []
    },
    t80Execution: {
      id: 't80_execution_task_t80_accounting',
      taxTaskId: 'task_t80_accounting',
      organizationId: 'org_a',
      enterpriseId: 'enterprise_a',
      workflowId: 'bookkeeping_review_posting',
      agentId: 'bookkeeping-agent',
      businessPeriod: '2026-07',
      idempotencyKey: 't80:accounting:2026-07',
      idempotencyFingerprint: 'f'.repeat(64),
      configurationSnapshot: {},
      state: {
        version: 5,
        mainStatus: 'processing',
        businessStage: 'independent_review',
        reviewStatus: 'approved',
        accountingServiceWriteId: null
      },
      createdAt: 'before',
      updatedAt: 'before'
    },
    createdAt: 'before',
    updatedAt: 'before'
  };
}

function t80TaskRow() {
  const task = t80Task();
  return {
    id: task.id,
    organization_id: task.organizationId,
    enterprise_id: task.enterpriseId,
    type: task.type,
    title: task.title,
    summary: task.summary,
    status: task.status,
    status_label: task.statusLabel,
    source: task.source,
    source_message: task.sourceMessage,
    created_by: task.createdBy,
    reviewed_by: null,
    reviewed_at: null,
    idempotency_key: task.idempotencyKey,
    version: task.version,
    configuration_snapshot_json: JSON.stringify(task.configurationSnapshot),
    t80_workflow_id: task.t80Execution.workflowId,
    t80_agent_id: task.t80Execution.agentId,
    t80_business_period: task.t80Execution.businessPeriod,
    t80_idempotency_fingerprint: task.t80Execution.idempotencyFingerprint,
    t80_workflow_state_json: JSON.stringify(task.t80Execution.state),
    created_at: task.createdAt,
    updated_at: task.updatedAt
  };
}

function t80PostingCommand() {
  return {
    businessCommandId: 'command_t80_accounting',
    tenantId: 'org_a',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    accountBookId: 'book_a',
    resourceType: 'voucher_entry',
    resourceId: 'voucher_a',
    operation: 'accounting.voucher_entry.post',
    riskLevel: 'L3',
    sourceType: 'human',
    status: 'approved',
    idempotencyKey: 'posting_t80_accounting',
    authorizationContext: {
      t80AccountingProvenance: {
        provenanceVersion: '2026-08-01.t80-accounting-provenance.v1',
        tenantId: 'org_a',
        organizationId: 'org_a',
        enterpriseId: 'enterprise_a',
        taskId: 'task_t80_accounting',
        taskVersion: 5,
        workflowExecutionId: 't80_execution_task_t80_accounting',
        workflowExecutionFingerprint: 'f'.repeat(64),
        workflowId: 'bookkeeping_review_posting',
        sourceType: 'accounting_voucher_draft',
        sourceResourceType: 'voucher_draft',
        sourceResourceId: 'voucher_a',
        voucherDraftId: 'voucher_a',
        accountBookId: 'book_a',
        businessPeriod: '2026-07'
      }
    },
    authorizationContextFingerprint: 'a'.repeat(64),
    createdAt: 'before',
    updatedAt: 'before',
    version: 3
  };
}

function bookkeepingDraft(status, version) {
  return {
    id: 'suggestion_a', organizationId: 'org_a', enterpriseId: 'enterprise_a',
    documentId: 'document_a', ocrResultId: 'ocr_a', status, title: '建议', summary: '摘要',
    debitAccount: '银行存款', creditAccount: '主营业务收入', amountCents: 100,
    taxAmountCents: 0, currency: 'CNY', occurredAt: '2026-07-12', reviewedBy: 'reviewer_a',
    reviewedAt: 'after', reviewComment: '', version, createdBy: 'operator_a',
    createdAt: 'before', updatedAt: version === 1 ? 'before' : 'after'
  };
}
