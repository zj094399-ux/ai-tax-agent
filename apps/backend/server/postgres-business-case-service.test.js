import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PostgresBusinessCaseService } from './business-cases/postgres-service.js';

test('postgres business case customer confirmation persists object case events and audits', async () => {
  const store = fixtureStore();
  const repository = fakeRepository(store);
  const service = new PostgresBusinessCaseService(repository, fakeAuth(store.users[0]));

  const result = await service.confirm('token', 'object_a', { comment: '确认完成' });

  assert.equal(result.status, 'customer_confirmed');
  assert.equal(repository.persisted.length, 1);
  assert.equal(repository.persisted[0].businessCase.status, 'customer_confirmed');
  assert.equal(repository.persisted[0].expectedObjectUpdatedAt, '2026-07-11T00:00:00.000Z');
  assert.equal(repository.persisted[0].expectedCaseUpdatedAt, '2026-07-11T00:00:00.000Z');
  assert.equal(repository.persisted[0].businessObjectEvents.length, 1);
  assert.equal(repository.persisted[0].businessCaseEvents.length, 1);
});

test('postgres business case dispute creates a high priority operations ticket', async () => {
  const store = fixtureStore();
  const repository = fakeRepository(store);
  const service = new PostgresBusinessCaseService(repository, fakeAuth(store.users[0]));

  const result = await service.dispute('token', 'object_a', { reason: '回执金额不一致' });

  assert.equal(result.status, 'customer_disputed');
  assert.equal(result.ticket.priority, 'high');
  assert.equal(repository.persisted[0].tickets[0].businessObjectId, 'object_a');
  assert.equal(repository.persisted[0].ticketEvents[0].eventType, 'ticket_created');
});

test('postgres T80 customer confirm and dispute fail closed after reopen or against a non-approved current receipt', async () => {
  for (const operation of ['confirm', 'dispute']) {
    const reopenedStore = t80FixtureStore({
      mainStatus: 'processing',
      receiptId: null,
      currentReviewStatus: 'approved'
    });
    const reopenedRepository = fakeRepository(reopenedStore);
    const reopenedService = new PostgresBusinessCaseService(
      reopenedRepository,
      fakeAuth(reopenedStore.users[0])
    );
    await assert.rejects(
      () => reopenedService[operation](
        'token',
        'object_a',
        operation === 'confirm'
          ? { comment: '确认旧周期' }
          : { reason: '异议旧周期' }
      ),
      (error) => error.code === 'BUSINESS_CASE_CONFIRMATION_STATE_INVALID'
    );
    assert.equal(reopenedRepository.persisted.length, 0);

    const unapprovedStore = t80FixtureStore({
      mainStatus: 'completed',
      receiptId: 'evidence_current',
      currentReviewStatus: 'uploaded'
    });
    const unapprovedRepository = fakeRepository(unapprovedStore);
    const unapprovedService = new PostgresBusinessCaseService(
      unapprovedRepository,
      fakeAuth(unapprovedStore.users[0])
    );
    await assert.rejects(
      () => unapprovedService[operation](
        'token',
        'object_a',
        operation === 'confirm'
          ? { comment: '确认未审核当前回执' }
          : { reason: '当前回执尚未审核' }
      ),
      (error) => error.code === 'BUSINESS_CASE_RECEIPT_NOT_APPROVED'
    );
    assert.equal(unapprovedRepository.persisted.length, 0);
  }
});

test('postgres T80 customer confirmation accepts the one approved evidence selected by current receipt id', async () => {
  const store = t80FixtureStore({
    mainStatus: 'completed',
    receiptId: 'evidence_current',
    currentReviewStatus: 'approved'
  });
  const repository = fakeRepository(store);
  const service = new PostgresBusinessCaseService(repository, fakeAuth(store.users[0]));

  const result = await service.confirm('token', 'object_a', {
    comment: '已核对当前周期回执'
  });

  assert.equal(result.status, 'customer_confirmed');
  assert.equal(repository.persisted.length, 1);
});

test('postgres business case customer routes run before aggregate store loading', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const native = source.indexOf('await handlePostgresBusinessCaseApi(req, res, url, body)');
  const aggregateRead = source.indexOf('const store = await readStore();', source.indexOf('const body = await readBody(req)'));
  assert.notEqual(native, -1);
  assert.equal(native < aggregateRead, true);
});

function fixtureStore() {
  return {
    organizations: [{ id: 'org_a', status: 'active' }],
    enterprises: [{ id: 'enterprise_a', organizationId: 'org_a', status: 'active' }],
    users: [{ id: 'customer_a', organizationId: 'org_a', status: 'active', role: 'customer', roles: ['enterprise_user'], permissions: ['conversation.read'] }],
    userEnterpriseAccess: [{ id: 'access_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', userId: 'customer_a', accessLevel: 'write' }],
    sessions: [{ id: 'conversation_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', customerUserId: 'customer_a', messages: [] }],
    taxTasks: [{ id: 'task_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', status: 'completed_with_evidence', createdBy: 'customer_a' }],
    businessObjects: [{ id: 'object_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', sourceTaskId: 'task_a', status: 'customer_confirming', payload: { businessCaseId: 'case_a' }, updatedAt: '2026-07-11T00:00:00.000Z' }],
    businessObjectEvents: [],
    businessCases: [{ id: 'case_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', sourceTaskId: 'task_a', businessObjectId: 'object_a', status: 'customer_confirming', draftStatus: 'ready', reviewStatus: 'approved', executionStatus: 'receipt_approved', customerConfirmationStatus: 'pending', currentOwnerUserId: 'operator_a', payload: {}, updatedAt: '2026-07-11T00:00:00.000Z' }],
    businessCaseEvents: [],
    executionEvidenceRecords: [{ organizationId: 'org_a', enterpriseId: 'enterprise_a', taskId: 'task_a', reviewStatus: 'approved' }],
    tickets: [], ticketEvents: [], auditLogs: []
  };
}

function t80FixtureStore({ mainStatus, receiptId, currentReviewStatus }) {
  const store = fixtureStore();
  store.taxTasks[0] = {
    ...store.taxTasks[0],
    status: 'processing',
    t80Execution: {
      id: 't80_execution_task_a',
      taxTaskId: 'task_a',
      organizationId: 'org_a',
      enterpriseId: 'enterprise_a',
      workflowId: 'invoice_application_review',
      agentId: 'invoice-agent',
      businessPeriod: '2026-07',
      state: { mainStatus, receiptId }
    }
  };
  store.businessObjects[0].payload = {
    businessCaseId: 'case_a',
    t80WorkflowId: 'invoice_application_review',
    t80MainStatus: 'completed'
  };
  store.executionEvidenceRecords = [
    {
      id: 'evidence_old_approved',
      organizationId: 'org_a',
      enterpriseId: 'enterprise_a',
      taskId: 'task_a',
      businessId: 'task_a',
      reviewStatus: 'approved'
    },
    {
      id: 'evidence_current',
      organizationId: 'org_a',
      enterpriseId: 'enterprise_a',
      taskId: 'task_a',
      businessId: 'task_a',
      reviewStatus: currentReviewStatus
    }
  ];
  return store;
}

function fakeRepository(store) {
  return {
    persisted: [],
    async loadCustomerControlStore() { return structuredClone(store); },
    async persistCustomerControl(input) { this.persisted.push(input); }
  };
}

function fakeAuth(actor) {
  return { async authenticate() { return { actor, session: { id: 'auth_a', authenticationLevel: 'full' } }; } };
}
