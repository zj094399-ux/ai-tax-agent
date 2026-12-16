import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { openFoundationDatabase } from './db/connection.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';
import {
  actOnEnterpriseServiceException,
  assignEnterpriseServiceOwner,
  buildOrganizationOperationsSnapshot,
  transitionEnterpriseCustomerLifecycle,
  updateEnterpriseBillingFacts,
  updateEnterpriseServiceProfile
} from './org-operations/service.js';

test('organization admin assigns a concrete service owner with immutable handover history', () => {
  const fixture = createFixture();
  const result = assignEnterpriseServiceOwner(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    responsibleUserId: fixture.serviceUser.id,
    collaboratorUserIds: [fixture.reviewerUser.id],
    effectiveAt: '2026-07-11T08:00:00.000Z',
    reason: '按客户行业调整服务分工',
    version: 1
  });

  assert.equal(result.enterprise.responsibleUserId, fixture.serviceUser.id);
  assert.deepEqual(result.enterprise.collaboratorUserIds, [fixture.reviewerUser.id]);
  assert.equal(result.enterprise.assignmentEffectiveAt, '2026-07-11T08:00:00.000Z');
  assert.equal(result.enterprise.operationVersion, 2);
  assert.equal(result.assignmentEvent.previousResponsibleUserId, null);
  assert.equal(result.assignmentEvent.nextResponsibleUserId, fixture.serviceUser.id);
  assert.equal(result.assignmentEvent.actorUserId, fixture.adminUser.id);
  assert.equal(result.enterprise.assignmentHistory.length, 1);
  assert.equal(fixture.store.auditLogs.some((event) => event.action === 'org:enterprise_owner_assigned'), true);
});

test('assignment rejects cross-organization users and stale versions', () => {
  const fixture = createFixture();
  fixture.store.users.push({
    id: 'other_org_operator',
    organizationId: 'other_org',
    tenantId: 'other_org',
    username: 'other',
    name: '其他机构会计',
    role: 'service',
    roles: ['finance_operator'],
    status: 'active'
  });

  assert.throws(() => assignEnterpriseServiceOwner(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    responsibleUserId: 'other_org_operator',
    collaboratorUserIds: [],
    effectiveAt: '2026-07-11T08:00:00.000Z',
    reason: '非法跨机构分配',
    version: 1
  }), /SERVICE_OWNER_NOT_FOUND/);

  assignEnterpriseServiceOwner(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    responsibleUserId: fixture.serviceUser.id,
    collaboratorUserIds: [],
    effectiveAt: '2026-07-11T08:00:00.000Z',
    reason: '首次分配',
    version: 1
  });
  assert.throws(() => assignEnterpriseServiceOwner(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    responsibleUserId: fixture.reviewerUser.id,
    collaboratorUserIds: [],
    effectiveAt: '2026-07-11T09:00:00.000Z',
    reason: '旧版本覆盖',
    version: 1
  }), /ORG_OPERATION_VERSION_CONFLICT/);
});

test('service profile keeps explicit period, material checklist and due date as business facts', () => {
  const fixture = createFixture();
  const result = updateEnterpriseServiceProfile(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: 1,
    servicePeriod: {
      period: '2026-07',
      startAt: '2026-07-01',
      endAt: '2026-07-31'
    },
    dueAt: '2026-07-15T10:00:00.000Z',
    serviceCadence: 'quarterly',
    planStatus: 'collecting_materials',
    filingRequired: true,
    materialChecklist: [
      { code: 'bank_statement', label: '银行流水', status: 'received', updatedAt: '2026-07-10T08:00:00.000Z' },
      { code: 'expense_invoice', label: '费用发票', status: 'pending_verification', dueAt: '2026-07-12T10:00:00.000Z' }
    ]
  });

  assert.equal(result.enterprise.servicePeriod.period, '2026-07');
  assert.equal(result.enterprise.materialChecklist.length, 2);
  assert.equal(result.enterprise.materialChecklist[1].status, 'pending_verification');
  assert.equal(result.enterprise.dueAt, '2026-07-15T10:00:00.000Z');
  assert.equal(result.enterprise.serviceCadence, 'quarterly');
  assert.equal(result.enterprise.planStatus, 'collecting_materials');
  assert.equal(result.enterprise.filingRequired, true);
  assert.equal(result.enterprise.operationVersion, 2);
});

test('customer acceptance and handover must be complete before service can start', () => {
  const fixture = createFixture();
  const assigned = assignEnterpriseServiceOwner(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    responsibleUserId: fixture.serviceUser.id,
    collaboratorUserIds: [fixture.reviewerUser.id],
    effectiveAt: '2026-07-11T08:00:00.000Z',
    reason: '确认主办会计与独立复核人',
    version: 1
  });
  const move = (nextStage, version, extra = {}) => transitionEnterpriseCustomerLifecycle(
    fixture.store,
    fixture.adminContext,
    {
      enterpriseId: fixture.enterprise.id,
      version,
      nextStage,
      reason: `进入${nextStage}`,
      ...extra
    }
  );
  const accepted = move('accepted', assigned.enterprise.operationVersion);
  const profiled = move('profile_ready', accepted.enterprise.operationVersion);
  const handover = move('handover_pending', profiled.enterprise.operationVersion, {
    handoverChecklist: [
      { code: 'contract', label: '服务合同', status: 'verified', required: true, evidenceRefs: ['file_contract'] },
      { code: 'tax_profile', label: '税务信息', status: 'pending', required: true }
    ]
  });

  assert.throws(() => move('service_ready', handover.enterprise.operationVersion, {
    contractConfirmed: true,
    feeConfirmed: true,
    taxProfileConfirmed: true,
    authorizationConfirmed: true,
    responsibleUserConfirmed: true
  }), /CUSTOMER_HANDOVER_INCOMPLETE/);

  const ready = move('service_ready', handover.enterprise.operationVersion, {
    contractConfirmed: true,
    feeConfirmed: true,
    taxProfileConfirmed: true,
    authorizationConfirmed: true,
    responsibleUserConfirmed: true,
    handoverChecklist: [
      { code: 'contract', label: '服务合同', status: 'verified', required: true, evidenceRefs: ['file_contract'] },
      { code: 'tax_profile', label: '税务信息', status: 'verified', required: true, evidenceRefs: ['file_tax_profile'] }
    ]
  });
  const active = move('service_active', ready.enterprise.operationVersion);

  assert.equal(active.enterprise.customerLifecycle.stage, 'service_active');
  assert.equal(active.enterprise.customerLifecycle.history.length, 5);
  assert.equal(active.enterprise.customerLifecycle.confirmations.authorizationConfirmed, true);
  assert.equal(fixture.store.auditLogs.some((event) => event.action === 'org:customer_lifecycle_transitioned'), true);
});

test('service exceptions retain source evidence and let an authorized single-person agency confirm major risk', () => {
  const fixture = createFixture();
  assert.throws(() => actOnEnterpriseServiceException(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: 1,
    action: 'create',
    sourceType: 'material',
    sourceId: 'material_without_evidence',
    title: '缺少证据的异常',
    severity: 'medium',
    reason: '不得只凭文字登记异常'
  }), /SERVICE_EXCEPTION_EVIDENCE_REQUIRED/);
  const created = actOnEnterpriseServiceException(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: 1,
    action: 'create',
    sourceType: 'material',
    sourceId: 'material_bank_001',
    title: '银行流水金额与票据不一致',
    severity: 'high',
    evidenceRefs: ['file_bank', 'file_invoice'],
    reason: '资料核对发现差异'
  });
  assert.throws(() => actOnEnterpriseServiceException(fixture.store, fixture.serviceContext, {
    enterpriseId: fixture.enterprise.id,
    version: created.enterprise.operationVersion,
    action: 'assign',
    exceptionId: created.exception.id,
    responsibleUserId: fixture.serviceUser.id,
    reason: '经办人自行改变责任分配'
  }), /SERVICE_EXCEPTION_ASSIGN_ROLE_REQUIRED/);
  const assigned = actOnEnterpriseServiceException(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: created.enterprise.operationVersion,
    action: 'assign',
    exceptionId: created.exception.id,
    responsibleUserId: fixture.adminUser.id,
    reason: '由当前负责人核查'
  });
  assert.throws(() => actOnEnterpriseServiceException(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: assigned.enterprise.operationVersion,
    action: 'resolve',
    exceptionId: created.exception.id,
    reason: '没有新增处理证据不得标记已处理'
  }), /SERVICE_EXCEPTION_EVIDENCE_REQUIRED/);
  const resolved = actOnEnterpriseServiceException(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: assigned.enterprise.operationVersion,
    action: 'resolve',
    exceptionId: created.exception.id,
    evidenceRefs: ['file_reconciliation'],
    reason: '已取得客户说明并完成勾稽'
  });
  const reviewed = actOnEnterpriseServiceException(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: resolved.enterprise.operationVersion,
    action: 'review',
    exceptionId: created.exception.id,
    reason: '当前负责人已核对证据并确认'
  });
  const closed = actOnEnterpriseServiceException(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: reviewed.enterprise.operationVersion,
    action: 'close',
    exceptionId: created.exception.id,
    reason: '复查通过，关闭异常'
  });
  assert.throws(() => actOnEnterpriseServiceException(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: closed.enterprise.operationVersion,
    action: 'reopen',
    exceptionId: created.exception.id,
    reason: '没有新证据不得重新打开'
  }), /SERVICE_EXCEPTION_EVIDENCE_REQUIRED/);
  const reopened = actOnEnterpriseServiceException(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: closed.enterprise.operationVersion,
    action: 'reopen',
    exceptionId: created.exception.id,
    evidenceRefs: ['file_customer_followup'],
    reason: '客户补充新证据，重新核查'
  });

  assert.equal(reopened.exception.status, 'assigned');
  assert.equal(reopened.exception.history.length, 6);
  assert.deepEqual(reopened.exception.evidenceRefs, ['file_bank', 'file_invoice', 'file_reconciliation', 'file_customer_followup']);
  assert.equal(fixture.store.auditLogs.filter((event) => event.action === 'org:service_exception_actioned').length, 6);
});

test('billing facts use integer minor units and payments settle only the matching receivable', () => {
  const fixture = createFixture();
  const configured = updateEnterpriseBillingFacts(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: 1,
    serviceContract: {
      contractId: 'contract_2026',
      startAt: '2026-01-01',
      endAt: '2026-12-31',
      billingCycle: 'monthly',
      amountCents: 120000,
      status: 'active',
      renewalDueAt: '2026-12-15'
    },
    receivable: {
      receivableId: 'receivable_2026_07',
      period: '2026-07',
      amountCents: 10000,
      dueAt: '2026-07-10',
      status: 'pending'
    }
  });
  const paid = updateEnterpriseBillingFacts(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: configured.enterprise.operationVersion,
    payment: {
      paymentId: 'payment_2026_07',
      receivableId: 'receivable_2026_07',
      amountCents: 10000,
      paidAt: '2026-07-09T09:00:00.000Z',
      method: 'bank_transfer',
      reference: '银行回单-0709'
    }
  });

  assert.equal(paid.enterprise.serviceContract.amountCents, 120000);
  assert.equal(paid.enterprise.receivable.amountCents, 10000);
  assert.equal(paid.enterprise.receivable.paidCents, 10000);
  assert.equal(paid.enterprise.receivable.status, 'paid');
  assert.equal(paid.enterprise.payments.length, 1);
  assert.throws(() => updateEnterpriseBillingFacts(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: paid.enterprise.operationVersion,
    payment: {
      paymentId: 'payment_invalid',
      receivableId: 'receivable_other',
      amountCents: 1.5,
      paidAt: '2026-07-09T09:00:00.000Z'
    }
  }), /PAYMENT_AMOUNT_CENTS/);
});

test('operations snapshot traces customer state and team load to server facts', () => {
  const fixture = createFixture();
  assignEnterpriseServiceOwner(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    responsibleUserId: fixture.serviceUser.id,
    collaboratorUserIds: [fixture.reviewerUser.id],
    effectiveAt: '2026-07-11T08:00:00.000Z',
    reason: '试点客户分配',
    version: 1
  });
  updateEnterpriseServiceProfile(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: 2,
    servicePeriod: { period: '2026-07', startAt: '2026-07-01', endAt: '2026-07-31' },
    dueAt: '2026-07-15T10:00:00.000Z',
    materialChecklist: [
      { code: 'bank_statement', label: '银行流水', status: 'received' },
      { code: 'expense_invoice', label: '费用发票', status: 'missing' }
    ]
  });

  const snapshot = buildOrganizationOperationsSnapshot(fixture.store, fixture.adminContext);
  const customer = snapshot.customers.find((item) => item.enterpriseId === fixture.enterprise.id);
  const member = snapshot.team.find((item) => item.userId === fixture.serviceUser.id);

  assert.equal(customer.responsibleUserName, fixture.serviceUser.name);
  assert.deepEqual(customer.materialSummary, { total: 2, received: 1, missing: 1, rejected: 0 });
  assert.equal(customer.materialChecklist[1].label, '费用发票');
  assert.equal(member.assignedCustomerCount >= 1, true);
  assert.equal(snapshot.metrics.serviceCustomerCount, snapshot.customers.filter((item) => item.status === 'active').length);
  assert.equal(snapshot.metrics.trace.customerIds.includes(fixture.enterprise.id), true);
});

test('non-organization-admin cannot mutate or read organization operating facts', () => {
  const fixture = createFixture();
  assert.throws(() => buildOrganizationOperationsSnapshot(fixture.store, fixture.serviceContext), /ORG_OPERATIONS_ADMIN_REQUIRED/);
  assert.throws(() => assignEnterpriseServiceOwner(fixture.store, fixture.serviceContext, {
    enterpriseId: fixture.enterprise.id,
    responsibleUserId: fixture.serviceUser.id,
    collaboratorUserIds: [],
    effectiveAt: '2026-07-11T08:00:00.000Z',
    reason: '越权分配',
    version: 1
  }), /ORG_OPERATIONS_ADMIN_REQUIRED/);
});

test('enterprise operating profile persists through structured SQLite reload', async () => {
  const fixture = createFixture();
  assignEnterpriseServiceOwner(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    responsibleUserId: fixture.serviceUser.id,
    collaboratorUserIds: [],
    effectiveAt: '2026-07-11T08:00:00.000Z',
    reason: '持久化验证',
    version: 1
  });
  updateEnterpriseServiceProfile(fixture.store, fixture.adminContext, {
    enterpriseId: fixture.enterprise.id,
    version: 2,
    servicePeriod: { period: '2026-07', startAt: '2026-07-01', endAt: '2026-07-31' },
    dueAt: '2026-07-15T10:00:00.000Z',
    materialChecklist: [{ code: 'bank_statement', label: '银行流水', status: 'received' }]
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'org-operations-store-'));
  const database = openFoundationDatabase(path.join(directory, 'operations.sqlite'));
  try {
    const repository = new StructuredStoreRepository(database);
    repository.saveStore(fixture.store, { expectedRevision: 0 });
    const reloaded = repository.loadStore();
    const enterprise = reloaded.enterprises.find((item) => item.id === fixture.enterprise.id);
    assert.equal(enterprise.responsibleUserId, fixture.serviceUser.id);
    assert.equal(enterprise.operationVersion, 3);
    assert.equal(enterprise.servicePeriod.period, '2026-07');
    assert.equal(enterprise.materialChecklist[0].status, 'received');
    assert.equal(enterprise.assignmentHistory.length, 1);
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function createFixture() {
  const store = createInitialStore();
  const adminUser = store.users.find((user) => user.roles?.includes('organization_admin'));
  const serviceUser = store.users.find((user) => user.roles?.includes('finance_operator'));
  const reviewerUser = store.users.find((user) => user.roles?.includes('reviewer') && user.id !== serviceUser.id)
    || adminUser;
  const enterprise = store.enterprises.find((item) => item.organizationId === adminUser.organizationId);
  enterprise.responsibleUserId = null;
  enterprise.collaboratorUserIds = [];
  enterprise.assignmentEffectiveAt = null;
  enterprise.assignmentHistory = [];
  enterprise.servicePeriod = null;
  enterprise.materialChecklist = [];
  enterprise.serviceCadence = 'monthly';
  enterprise.planStatus = 'draft';
  enterprise.filingRequired = false;
  enterprise.customerLifecycle = null;
  enterprise.serviceExceptions = [];
  enterprise.dueAt = null;
  enterprise.serviceContract = null;
  enterprise.receivable = null;
  enterprise.payments = [];
  enterprise.operationVersion = 1;
  return {
    store,
    adminUser,
    serviceUser,
    reviewerUser,
    enterprise,
    adminContext: buildTrustedAccessContext(store, adminUser),
    serviceContext: buildTrustedAccessContext(store, serviceUser)
  };
}
