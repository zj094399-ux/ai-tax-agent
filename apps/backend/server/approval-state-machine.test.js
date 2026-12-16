import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createApprovalDraft,
  listApprovalsForContext,
  listUnifiedApprovalsForContext,
  simulateApprovedExecution,
  transitionApproval
} from './approvals/state-machine.js';
import { createInitialStore } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';

test('approval draft cannot execute directly', () => {
  const fixture = approvalFixture();
  const result = simulateApprovedExecution(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id
  });
  assert.equal(result.error, 'APPROVAL_NOT_APPROVED');
});

test('pending review approval cannot execute', () => {
  const fixture = approvalFixture();
  submit(fixture);
  const result = simulateApprovedExecution(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id
  });
  assert.equal(result.error, 'APPROVAL_NOT_APPROVED');
});

test('internal operator with confirmation permission can handle and confirm the same high-risk request', () => {
  const fixture = approvalFixture();
  const created = createApprovalDraft(fixture.store, fixture.reviewerContext, {
    enterpriseId: 'enterprise_demo',
    businessType: 'invoice_issue',
    businessId: 'invoice_fictional_single_operator',
    idempotencyKey: 'idem-fictional-single-operator'
  });
  transitionApproval(fixture.store, fixture.reviewerContext, {
    approvalId: created.approval.id,
    toState: 'pending_review',
    version: created.approval.version
  });
  const result = transitionApproval(fixture.store, fixture.reviewerContext, {
    approvalId: created.approval.id,
    toState: 'approved',
    version: created.approval.version,
    comment: '单人机构确认后由 AI 继续执行'
  });
  assert.equal(result.ok, true);
  assert.equal(result.approval.currentState, 'approved');
  assert.equal(result.approval.submittedBy, fixture.reviewerContext.actorUserId);
  assert.equal(result.approval.reviewedBy, fixture.reviewerContext.actorUserId);
});

test('user without reviewer role cannot approve', () => {
  const fixture = approvalFixture();
  submit(fixture);
  const result = transitionApproval(fixture.store, fixture.operatorContext, {
    approvalId: fixture.approval.id,
    toState: 'approved',
    version: fixture.approval.version
  });
  assert.equal(result.error, 'REVIEW_ROLE_REQUIRED');
});

test('reviewer from another enterprise cannot view or approve request', () => {
  const fixture = approvalFixture();
  submit(fixture);
  assert.throws(() => transitionApproval(fixture.store, fixture.otherEnterpriseReviewerContext, {
    approvalId: fixture.approval.id,
    toState: 'approved',
    version: fixture.approval.version
  }), /APPROVAL_NOT_FOUND/);
  assert.deepEqual(listApprovalsForContext(fixture.store, fixture.otherEnterpriseReviewerContext), []);
});

test('reviewer from another organization cannot approve request', () => {
  const fixture = approvalFixture();
  submit(fixture);
  assert.throws(() => transitionApproval(fixture.store, fixture.otherOrganizationContext, {
    approvalId: fixture.approval.id,
    toState: 'approved',
    version: fixture.approval.version
  }), /APPROVAL_NOT_FOUND/);
});

test('rejected approval cannot execute', () => {
  const fixture = approvalFixture();
  submit(fixture);
  review(fixture, 'rejected');
  assert.equal(simulateApprovedExecution(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id
  }).error, 'APPROVAL_NOT_APPROVED');
});

test('cancelled approval cannot execute', () => {
  const fixture = approvalFixture();
  transitionApproval(fixture.store, fixture.submitterContext, {
    approvalId: fixture.approval.id,
    toState: 'cancelled',
    version: fixture.approval.version
  });
  assert.equal(simulateApprovedExecution(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id
  }).error, 'APPROVAL_NOT_APPROVED');
});

test('succeeded approval cannot execute twice', () => {
  const fixture = approvedFixture();
  assert.equal(simulateApprovedExecution(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id
  }).approval.currentState, 'succeeded');
  assert.equal(simulateApprovedExecution(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id
  }).error, 'APPROVAL_NOT_APPROVED');
});

test('same idempotency key returns original draft and creates no duplicate', () => {
  const fixture = approvalFixture();
  const duplicate = createApprovalDraft(fixture.store, fixture.submitterContext, {
    enterpriseId: fixture.approval.enterpriseId,
    businessType: fixture.approval.businessType,
    businessId: 'another-business-id',
    idempotencyKey: fixture.approval.idempotencyKey
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.approval.id, fixture.approval.id);
  assert.equal(fixture.store.approvals.length, 1);
});

test('illegal state transition returns stable error and preserves state', () => {
  const fixture = approvalFixture();
  const result = transitionApproval(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id,
    toState: 'approved',
    version: fixture.approval.version
  });
  assert.equal(result.error, 'ILLEGAL_APPROVAL_TRANSITION');
  assert.equal(fixture.approval.currentState, 'draft');
});

test('failed approval cannot be changed directly to succeeded', () => {
  const fixture = approvedFixture();
  simulateApprovedExecution(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id,
    simulateFailure: true
  });
  const result = transitionApproval(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id,
    toState: 'succeeded',
    version: fixture.approval.version,
    internalExecution: true
  });
  assert.equal(result.error, 'ILLEGAL_APPROVAL_TRANSITION');
  assert.equal(fixture.approval.currentState, 'failed');
});

test('client supplied reviewer identity is ignored in favor of trusted context', () => {
  const fixture = approvalFixture();
  submit(fixture);
  const result = transitionApproval(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id,
    toState: 'approved',
    version: fixture.approval.version,
    reviewedBy: fixture.submitterContext.actorUserId
  });
  assert.equal(result.ok, true);
  assert.equal(result.approval.reviewedBy, fixture.reviewerContext.actorUserId);
});

test('client cannot forge succeeded state without internal execution', () => {
  const fixture = approvedFixture();
  transitionApproval(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id,
    toState: 'executing',
    version: fixture.approval.version
  });
  const result = transitionApproval(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id,
    toState: 'succeeded',
    version: fixture.approval.version
  });
  assert.equal(result.error, 'INTERNAL_EXECUTION_ONLY');
  assert.equal(fixture.approval.currentState, 'executing');
});

test('approval version conflict rejects stale writes', () => {
  const fixture = approvalFixture();
  const result = transitionApproval(fixture.store, fixture.submitterContext, {
    approvalId: fixture.approval.id,
    toState: 'pending_review',
    version: 999
  });
  assert.equal(result.error, 'APPROVAL_VERSION_CONFLICT');
  assert.equal(fixture.approval.currentState, 'draft');
});

test('every state transition appends immutable approval event', () => {
  const fixture = approvedFixture();
  simulateApprovedExecution(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id
  });
  const events = fixture.store.approvalEvents
    .filter((event) => event.approvalId === fixture.approval.id)
    .reverse();
  assert.deepEqual(events.map((event) => event.toState), [
    'draft',
    'pending_review',
    'approved',
    'executing',
    'succeeded'
  ]);
  assert.ok(events.every((event) => event.actorUserId));
});

test('every transition and denial appends scoped audit log', () => {
  const fixture = approvalFixture();
  submit(fixture);
  transitionApproval(fixture.store, fixture.submitterContext, {
    approvalId: fixture.approval.id,
    toState: 'approved',
    version: fixture.approval.version
  });
  const logs = fixture.store.auditLogs.filter((log) => log.resourceId === fixture.approval.id);
  assert.ok(logs.some((log) => log.action === 'approval:pending_review' && log.result === 'success'));
  assert.ok(logs.some((log) => log.action === 'approval:review_denied' && log.result === 'denied'));
  assert.ok(logs.every((log) => log.organizationId === fixture.approval.organizationId));
});

test('simulation records that no external API was called', () => {
  const fixture = approvedFixture();
  const result = simulateApprovedExecution(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id
  });
  assert.equal(result.ok, true);
  assert.equal(result.approval.executionResult.mode, 'simulation');
  assert.equal(result.approval.executionResult.externalApiCalled, false);
});

test('unified approval queue summarizes multiple business sources and only links to business detail', () => {
  const fixture = approvalFixture();
  submit(fixture);
  fixture.store.businessCommands = [{
    businessCommandId: 'command_posting_1',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    operation: 'accounting.voucher_entry.post',
    resourceId: 'voucher_draft_1',
    requestedBy: fixture.submitterContext.actorUserId
  }];
  fixture.store.approvalRequests = [{
    approvalRequestId: 'approval_request_posting_1',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    businessCommandId: 'command_posting_1',
    status: 'pending',
    requestedBy: fixture.submitterContext.actorUserId,
    version: 1,
    createdAt: new Date(Date.now() + 1000).toISOString()
  }];
  const items = listUnifiedApprovalsForContext(fixture.store, fixture.reviewerContext);
  assert.deepEqual(items.map((item) => item.sourceType), ['accounting_execution', 'business_approval']);
  assert.equal(items[0].title, '正式入账审批');
  assert.equal(items[0].destination.workspace, 'customers');
  assert.equal(items[0].destination.enterpriseId, 'enterprise_demo');
  assert.equal('reviewAction' in items[0], false);
});

function approvalFixture() {
  const store = createInitialStore();
  addSecondEnterprise(store);
  addOtherOrganization(store);
  const submitter = store.users.find((user) => user.role === 'customer');
  const reviewer = store.users.find((user) => user.role === 'service');
  const operator = {
    id: 'user_operator_no_review',
    username: 'operator_no_review',
    passwordHash: reviewer.passwordHash,
    role: 'service',
    roleLabel: '财税运营中心',
    roles: ['finance_operator'],
    name: '虚构普通操作员',
    company: '虚构代理记账服务组织',
    tenantId: 'tenant_demo',
    organizationId: 'tenant_demo',
    status: 'active'
  };
  store.users.push(operator);
  store.userEnterpriseAccess.push({
    id: 'access_operator_demo',
    organizationId: 'tenant_demo',
    userId: operator.id,
    enterpriseId: 'enterprise_demo',
    accessLevel: 'write',
    createdBy: 'user_admin',
    createdAt: new Date().toISOString()
  });

  const submitterContext = buildTrustedAccessContext(store, submitter);
  const reviewerContext = buildTrustedAccessContext(store, reviewer);
  const operatorContext = buildTrustedAccessContext(store, operator);
  const otherEnterpriseReviewerContext = buildTrustedAccessContext(
    store,
    store.users.find((user) => user.id === 'reviewer_other_enterprise')
  );
  const otherOrganizationContext = buildTrustedAccessContext(
    store,
    store.users.find((user) => user.id === 'reviewer_other_org')
  );
  const created = createApprovalDraft(store, submitterContext, {
    enterpriseId: 'enterprise_demo',
    businessType: 'invoice_issue',
    businessId: 'invoice_fictional_001',
    idempotencyKey: 'idem-fictional-invoice-001'
  });
  return {
    store,
    approval: created.approval,
    submitterContext,
    reviewerContext,
    operatorContext,
    otherEnterpriseReviewerContext,
    otherOrganizationContext
  };
}

function approvedFixture() {
  const fixture = approvalFixture();
  submit(fixture);
  review(fixture, 'approved');
  return fixture;
}

function submit(fixture) {
  return transitionApproval(fixture.store, fixture.submitterContext, {
    approvalId: fixture.approval.id,
    toState: 'pending_review',
    version: fixture.approval.version
  });
}

function review(fixture, toState) {
  return transitionApproval(fixture.store, fixture.reviewerContext, {
    approvalId: fixture.approval.id,
    toState,
    version: fixture.approval.version,
    comment: `虚构审核：${toState}`
  });
}

function addSecondEnterprise(store) {
  store.enterprises.push({
    id: 'enterprise_other',
    organizationId: 'tenant_demo',
    name: '虚构企业B',
    taxpayerIdentifier: '91330000FICTION002',
    status: 'active'
  });
  store.users.push({
    id: 'reviewer_other_enterprise',
    username: 'reviewer_other_enterprise',
    passwordHash: store.users[1].passwordHash,
    role: 'service',
    roleLabel: '审核员',
    roles: ['reviewer'],
    name: '虚构企业B审核员',
    company: '虚构服务机构',
    tenantId: 'tenant_demo',
    organizationId: 'tenant_demo',
    status: 'active'
  });
  store.userEnterpriseAccess.push({
    id: 'access_other_reviewer',
    organizationId: 'tenant_demo',
    userId: 'reviewer_other_enterprise',
    enterpriseId: 'enterprise_other',
    accessLevel: 'review',
    createdBy: 'user_admin',
    createdAt: new Date().toISOString()
  });
}

function addOtherOrganization(store) {
  store.organizations.push({ id: 'tenant_other', name: '虚构组织B', status: 'active' });
  store.enterprises.push({
    id: 'enterprise_other_org',
    organizationId: 'tenant_other',
    name: '虚构组织B企业',
    taxpayerIdentifier: '91330000FICTION003',
    status: 'active'
  });
  store.users.push({
    id: 'reviewer_other_org',
    username: 'reviewer_other_org',
    passwordHash: store.users[1].passwordHash,
    role: 'service',
    roleLabel: '审核员',
    roles: ['reviewer'],
    name: '虚构组织B审核员',
    company: '虚构组织B',
    tenantId: 'tenant_other',
    organizationId: 'tenant_other',
    status: 'active'
  });
  store.userEnterpriseAccess.push({
    id: 'access_other_org_reviewer',
    organizationId: 'tenant_other',
    userId: 'reviewer_other_org',
    enterpriseId: 'enterprise_other_org',
    accessLevel: 'review',
    createdBy: 'reviewer_other_org',
    createdAt: new Date().toISOString()
  });
}
