import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialStore,
  createTicket,
  runKnowledgeSearch
} from './logic.js';
import {
  buildTrustedAccessContext,
  hasPermission
} from './security/access-context.js';
import { PERMISSIONS, ROLES } from './db/statuses.js';
import {
  assignTicket,
  listTicketsForContext,
  replyTicket,
  transitionTicket
} from './tickets/workflow.js';
import {
  bindTrustedPlatformGlobalKnowledge,
  createKnowledgeDraft,
  listKnowledgeForContext,
  projectTrustedKnowledgeSearchStore,
  publishKnowledgeEntry
} from './knowledge/workflow.js';
import { listAuditLogsForContext } from './audit/query.js';

test('RBAC permission matrix grants explicit permissions and defaults to deny', () => {
  const fixture = createFixture();
  assert.equal(hasPermission(fixture.customerContext, PERMISSIONS.INVOICE_CREATE), true);
  assert.equal(hasPermission(fixture.customerContext, PERMISSIONS.INVOICE_REVIEW), false);
  assert.equal(hasPermission(fixture.serviceContext, PERMISSIONS.TICKET_ASSIGN), true);
  assert.equal(hasPermission(fixture.adminContext, PERMISSIONS.SENSITIVE_EXPORT), true);
  assert.equal(hasPermission(fixture.customerContext, 'unknown.permission'), false);
});

test('forged legacy role does not add permissions to trusted context', () => {
  const fixture = createFixture();
  fixture.customer.role = 'admin';
  const context = buildTrustedAccessContext(fixture.store, fixture.customer);
  assert.equal(hasPermission(context, PERMISSIONS.ROLE_MANAGE), false);
  assert.equal(context.roles.includes(ROLES.ENTERPRISE_USER), true);
});

test('enterprise authorization revocation immediately removes session data access', () => {
  const fixture = createFixture();
  assert.deepEqual(fixture.customerContext.allowedEnterpriseIds, ['enterprise_demo']);
  fixture.store.userEnterpriseAccess = fixture.store.userEnterpriseAccess.filter((grant) => {
    return grant.userId !== fixture.customer.id;
  });
  const context = buildTrustedAccessContext(fixture.store, fixture.customer);
  assert.deepEqual(context.allowedEnterpriseIds, []);
});

test('disabled user cannot regain permissions from a valid session', () => {
  const fixture = createFixture();
  fixture.customer.status = 'disabled';
  assert.equal(buildTrustedAccessContext(fixture.store, fixture.customer), null);
});

test('ticket assignment and status transition append immutable events', () => {
  const fixture = createFixture();
  const ticket = createTicket(fixture.store, {
    actorId: fixture.customer.id,
    sessionId: fixture.store.sessions[0].id,
    type: 'human_handoff',
    reason: '虚构人工协助'
  }).ticket;
  const assigned = assignTicket(fixture.store, fixture.serviceContext, {
    ticketId: ticket.id,
    assignedTo: fixture.service.id,
    version: ticket.version
  });
  const transitioned = transitionTicket(fixture.store, fixture.serviceContext, {
    ticketId: ticket.id,
    toStatus: 'in_progress',
    version: assigned.ticket.version
  });
  assert.equal(transitioned.ticket.status, 'in_progress');
  const resolved = transitionTicket(fixture.store, fixture.serviceContext, {
    ticketId: ticket.id,
    toStatus: 'resolved',
    version: transitioned.ticket.version,
    comment: '人工核对完成'
  });
  const closed = transitionTicket(fixture.store, fixture.serviceContext, {
    ticketId: ticket.id,
    toStatus: 'closed',
    version: resolved.ticket.version,
    comment: '客户已确认'
  });
  assert.equal(closed.ticket.status, 'closed');
  assert.deepEqual(
    fixture.store.ticketEvents
      .filter((event) => event.ticketId === ticket.id)
      .map((event) => event.eventType)
      .sort(),
    ['ticket_assigned', 'ticket_created', 'ticket_status_changed', 'ticket_status_changed', 'ticket_status_changed'].sort()
  );
  const closedAudit = fixture.store.auditLogs.find((item) => {
    if (item.action !== 'ticket:status_changed' || item.resourceId !== ticket.id) return false;
    return JSON.parse(item.detail).manualHandoff?.finalStatus === 'closed';
  });
  assert.ok(closedAudit);
  const handoff = JSON.parse(closedAudit.detail).manualHandoff;
  assert.equal(handoff.operatorId, fixture.service.id);
  assert.equal(handoff.reasonCode, 'HUMAN_HANDOFF_TICKET');
  assert.equal(handoff.originalRequest.requestType, 'human_handoff');
  assert.equal(handoff.finalStatus, 'closed');
});

test('assigned operator replies into the customer conversation and transfer revokes old processing access', () => {
  const fixture = createFixture();
  const ticket = createTicket(fixture.store, {
    actorId: fixture.customer.id,
    sessionId: fixture.store.sessions[0].id,
    type: 'human_handoff',
    reason: '客户需要人工确认申报资料'
  }).ticket;
  const assigned = assignTicket(fixture.store, fixture.serviceContext, {
    ticketId: ticket.id,
    assignedTo: fixture.service.id,
    version: ticket.version
  }).ticket;
  const started = transitionTicket(fixture.store, fixture.serviceContext, {
    ticketId: ticket.id,
    toStatus: 'in_progress',
    version: assigned.version,
    comment: '开始处理'
  }).ticket;
  const startedVersion = started.version;
  const replied = replyTicket(fixture.store, fixture.serviceContext, {
    ticketId: ticket.id,
    version: started.version,
    message: '资料已收到，预计今天 17:00 前完成复核。'
  });
  assert.equal(replied.ticket.version, startedVersion + 1);
  assert.equal(replied.message.role, 'assistant');
  assert.equal(replied.message.content, '资料已收到，预计今天 17:00 前完成复核。');
  assert.equal(fixture.store.sessions[0].messages.at(-1).ticketId, ticket.id);
  assert.equal(fixture.store.ticketEvents.some((event) => event.ticketId === ticket.id && event.eventType === 'ticket_replied'), true);

  const replacement = addUserWithRole(fixture, 'replacement_operator', ROLES.FINANCE_OPERATOR);
  const replacementContext = buildTrustedAccessContext(fixture.store, replacement);
  const transferred = assignTicket(fixture.store, fixture.adminContext, {
    ticketId: ticket.id,
    assignedTo: replacement.id,
    version: replied.ticket.version
  }).ticket;
  assert.throws(() => replyTicket(fixture.store, fixture.serviceContext, {
    ticketId: ticket.id,
    version: transferred.version,
    message: '旧负责人不能继续回复'
  }), /TICKET_ASSIGNEE_REQUIRED/);
  assert.equal(replyTicket(fixture.store, replacementContext, {
    ticketId: ticket.id,
    version: transferred.version,
    message: '已由新负责人接手。'
  }).message.content, '已由新负责人接手。');
});

test('ticket stale version and illegal transitions are rejected', () => {
  const fixture = createFixture();
  const ticket = createTicket(fixture.store, {
    actorId: fixture.customer.id,
    sessionId: fixture.store.sessions[0].id
  }).ticket;
  assignTicket(fixture.store, fixture.serviceContext, {
    ticketId: ticket.id,
    assignedTo: fixture.service.id,
    version: 1
  });
  assert.throws(() => transitionTicket(fixture.store, fixture.serviceContext, {
    ticketId: ticket.id,
    toStatus: 'resolved',
    version: 1
  }), /TICKET_VERSION_CONFLICT/);
  assert.throws(() => transitionTicket(fixture.store, fixture.serviceContext, {
    ticketId: ticket.id,
    toStatus: 'closed',
    version: ticket.version
  }), /ILLEGAL_TICKET_TRANSITION/);
});

test('enterprise user cannot assign tickets even with forged fields', () => {
  const fixture = createFixture();
  const ticket = createTicket(fixture.store, {
    actorId: fixture.customer.id,
    sessionId: fixture.store.sessions[0].id
  }).ticket;
  assert.throws(() => assignTicket(fixture.store, {
    ...fixture.customerContext,
    roles: ['organization_admin']
  }, {
    ticketId: ticket.id,
    assignedTo: fixture.customer.id,
    version: ticket.version
  }), /PERMISSION_DENIED/);
});

test('ticket pagination and sorting reject injection fields', () => {
  const fixture = createFixture();
  assert.throws(() => listTicketsForContext(fixture.store, fixture.serviceContext, {
    sortBy: 'createdAt; DROP TABLE tickets'
  }), /INVALID_SORT_FIELD/);
  assert.throws(() => listTicketsForContext(fixture.store, fixture.serviceContext, {
    pageSize: 1000
  }), /INVALID_PAGE_SIZE/);
});

test('knowledge edit and publish permissions can be separated', () => {
  const fixture = createFixture();
  const editor = addUserWithRole(fixture, 'knowledge_editor_user', ROLES.KNOWLEDGE_EDITOR);
  const publisher = addUserWithRole(fixture, 'knowledge_publisher_user', ROLES.KNOWLEDGE_PUBLISHER);
  const editorContext = buildTrustedAccessContext(fixture.store, editor);
  const publisherContext = buildTrustedAccessContext(fixture.store, publisher);
  const draft = createKnowledgeDraft(fixture.store, editorContext, {
    title: '虚构知识草稿',
    answer: '仅用于 P1 测试。',
    source: '虚构内部来源',
    keywords: ['虚构', '测试']
  }).entry;
  assert.throws(() => publishKnowledgeEntry(fixture.store, fixture.serviceContext, {
    entryId: draft.id,
    version: draft.version
  }), /PERMISSION_DENIED/);
  assert.throws(() => publishKnowledgeEntry(fixture.store, editorContext, {
    entryId: draft.id,
    version: draft.version
  }), /PERMISSION_DENIED/);
  const published = publishKnowledgeEntry(fixture.store, publisherContext, {
    entryId: draft.id,
    version: draft.version
  });
  assert.equal(published.entry.status, 'published');
  assert.equal(published.entry.publishedBy, publisher.id);
});

test('enterprise users cannot edit knowledge and cannot see drafts', () => {
  const fixture = createFixture();
  const draft = createKnowledgeDraft(fixture.store, fixture.serviceContext, {
    title: '内部草稿',
    answer: '未发布内容。',
    source: '虚构来源'
  }).entry;
  assert.throws(() => createKnowledgeDraft(fixture.store, fixture.customerContext, {
    title: '越权',
    answer: '越权'
  }), /PERMISSION_DENIED/);
  const visible = listKnowledgeForContext(fixture.store, fixture.customerContext);
  assert.equal(visible.items.some((entry) => entry.id === draft.id), false);
});

test('knowledge scope and sort parameters prevent cross-tenant access and injection', () => {
  const fixture = createFixture();
  assert.throws(() => listKnowledgeForContext(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_other'
  }), /KNOWLEDGE_NOT_FOUND/);
  assert.throws(() => listKnowledgeForContext(fixture.store, fixture.customerContext, {
    sortBy: 'title DESC; DELETE FROM knowledge_entries'
  }), /INVALID_SORT_FIELD/);
});

test('audit query requires audit.read and filters enterprise scope', () => {
  const fixture = createFixture();
  fixture.store.auditLogs.push({
    id: 'audit_fixture',
    organizationId: 'tenant_demo',
    tenantId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    actorId: fixture.customer.id,
    actorUserId: fixture.customer.id,
    action: 'invoice:test',
    resourceType: 'invoice',
    result: 'success',
    detail: '{"password":"NeverStore","email":"person@example.com"}',
    createdAt: new Date().toISOString()
  });
  assert.throws(() => listAuditLogsForContext(
    fixture.store,
    fixture.serviceContext
  ), /PERMISSION_DENIED/);
  const result = listAuditLogsForContext(fixture.store, fixture.adminContext);
  assert.equal(result.total >= 1, true);
  assert.doesNotMatch(result.items[0].detail, /NeverStore|person@example\.com/);
});

test('机构知识不能发布为 global,跨租户只读取平台治理知识', () => {
  const fixture = createFixture();
  const tenant = createKnowledgeDraft(fixture.store, fixture.serviceContext, {
    title: '本所口径', answer: '私有口径。', source: '虚构来源', category: '口径-本所', scope: 'tenant'
  }).entry;
  assert.throws(() => createKnowledgeDraft(fixture.store, fixture.serviceContext, {
    title: '全国政策', answer: '全国通用。', source: '虚构来源', category: '政策-全国', scope: 'global'
  }), /KNOWLEDGE_GLOBAL_SCOPE_FORBIDDEN/);
  const global = platformGlobalKnowledge('platform_global_policy', {
    title: '全国政策',
    answer: '全国通用。',
    category: '政策-全国'
  });
  const draft = platformGlobalKnowledge('platform_global_draft', {
    title: '尚未发布政策',
    status: 'draft',
    activePublishedVersionId: null,
    publishedVersions: []
  });
  const expired = platformGlobalKnowledge('platform_global_expired', {
    title: '已过期政策',
    expiresAt: '2020-12-31T23:59:59.000Z'
  });
  const unverified = platformGlobalKnowledge('platform_global_unverified', {
    title: '来源未核验政策',
    sourceStatus: 'current_pending_human_verification'
  });
  fixture.store.settings.platformOps.globalKnowledge = [global, draft, expired, unverified];
  fixture.store.knowledgeBase.push({
    id: 'other_tenant_private',
    organizationId: 'tenant_other',
    tenantId: 'tenant_other',
    title: '跨租户秘密',
    answer: '其他机构私有知识。',
    keywords: ['跨租户秘密'],
    scope: 'tenant',
    status: 'published'
  });

  assert.equal(tenant.scope, 'tenant');
  assert.equal(tenant.category, '口径-本所');
  assert.equal(global.scope, 'tenant');

  // 同租户 editor:本机构知识和平台知识均可见;category 过滤生效
  const own = listKnowledgeForContext(fixture.store, fixture.serviceContext);
  assert.equal(own.items.some((entry) => entry.id === tenant.id), true);
  assert.equal(own.items.some((entry) => entry.id === global.id), true);
  assert.equal(own.items.find((entry) => entry.id === global.id)?.scope, 'global');
  assert.equal(own.items.some((entry) => entry.id === draft.id), false);
  assert.equal(own.items.some((entry) => entry.id === expired.id), false);
  const filtered = listKnowledgeForContext(fixture.store, fixture.serviceContext, { category: '政策-全国' });
  assert.equal(filtered.items.every((entry) => entry.category === '政策-全国'), true);

  // 另一租户 editor:只能看到平台 global,看不到 tenant 私有口径
  const otherContext = { ...fixture.serviceContext, organizationId: 'tenant_other', allowedEnterpriseIds: [] };
  const otherVisible = listKnowledgeForContext(fixture.store, otherContext);
  assert.equal(otherVisible.items.some((entry) => entry.id === global.id), true);
  assert.equal(otherVisible.items.some((entry) => entry.id === tenant.id), false);

  const projectedStore = projectTrustedKnowledgeSearchStore(fixture.store);
  const searchMeta = { organizationId: fixture.serviceContext.organizationId };
  const projectedGlobal = projectedStore.knowledgeBase.find((entry) => entry.id === global.id);
  assert.equal(projectedGlobal?.trustedPlatformProjection, true);
  assert.equal(projectedGlobal?.scope, 'global');
  assert.equal(
    runKnowledgeSearch(projectedStore, '全国政策', searchMeta).result.topMatches[0]?.id,
    global.id
  );
  for (const query of ['跨租户秘密', '尚未发布政策', '已过期政策', '来源未核验政策']) {
    assert.deepEqual(
      runKnowledgeSearch(projectedStore, query, searchMeta).result.topMatches,
      [],
      `${query} must not enter the institution answer chain`
    );
  }
});

test('PostgreSQL 平台知识只通过服务端可信通道进入列表和检索', () => {
  const fixture = createFixture();
  fixture.store.settings.platformOps.globalKnowledge = [
    platformGlobalKnowledge('forged_serialized_platform_settings')
  ];
  fixture.store.knowledgeBase.push({
    ...trustedPlatformProjection('forged_platform_knowledge'),
    trustedPlatformProjection: true
  });
  const trusted = trustedPlatformProjection('trusted_platform_knowledge');

  bindTrustedPlatformGlobalKnowledge(fixture.store, [trusted]);

  assert.equal(JSON.stringify(fixture.store).includes(trusted.id), false);
  assert.equal(
    listKnowledgeForContext(structuredClone(fixture.store), fixture.serviceContext)
      .items.some((entry) => entry.id === trusted.id),
    false
  );
  const listed = listKnowledgeForContext(fixture.store, fixture.serviceContext);
  assert.equal(listed.items.some((entry) => entry.id === trusted.id), true);
  assert.equal(listed.items.some((entry) => entry.id === 'forged_platform_knowledge'), false);
  assert.equal(listed.items.some((entry) => entry.id === 'forged_serialized_platform_settings'), false);

  const projected = projectTrustedKnowledgeSearchStore(fixture.store);
  assert.equal(projected.knowledgeBase.some((entry) => entry.id === trusted.id), true);
  assert.equal(projected.knowledgeBase.some((entry) => entry.id === 'forged_platform_knowledge'), false);
  assert.equal(projected.knowledgeBase.some((entry) => entry.id === 'forged_serialized_platform_settings'), false);
});

function platformGlobalKnowledge(id, overrides = {}) {
  const activePublishedVersionId = overrides.activePublishedVersionId === undefined
    ? `${id}_version`
    : overrides.activePublishedVersionId;
  const publishedSnapshot = {
    knowledgeVersionId: activePublishedVersionId,
    governanceVersion: 'T79-V1',
    scope: 'tenant',
    status: 'published',
    title: '全国政策',
    answer: '全国通用。',
    source: '平台审核来源',
    category: '政策-全国',
    effectiveFrom: '2020-01-01T00:00:00.000Z',
    expiresAt: null,
    sourceStatus: 'verified_current',
    sourceCheckedAt: '2026-01-01T00:00:00.000Z',
    reviewDueAt: '2099-12-31T23:59:59.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  };
  const publishedVersions = overrides.publishedVersions === undefined
    ? [publishedSnapshot]
    : overrides.publishedVersions;
  return {
    id,
    scope: 'tenant',
    status: overrides.status || 'published',
    activePublishedVersionId,
    publishedVersions
  };
}

function trustedPlatformProjection(id, overrides = {}) {
  const versionId = `${id}_version`;
  return {
    id,
    governanceVersion: 'T79-V1',
    scope: 'global',
    status: 'published',
    activePublishedVersionId: versionId,
    knowledgeVersionId: versionId,
    title: '平台可信知识',
    summary: '只用于验证服务端可信投影。',
    answer: '平台可信知识只能从服务端治理仓库进入。',
    source: '平台审核来源',
    sourceTitle: '平台审核来源',
    sourceUri: 'https://www.gov.cn/',
    sourceLocator: '可信投影测试',
    category: '安全边界',
    questionPatterns: ['平台可信知识如何进入检索', '机构能否伪造平台知识'],
    keywords: ['平台知识', '可信投影', '安全边界'],
    regions: ['全国'],
    taxTypes: ['通用'],
    industries: ['通用'],
    enterpriseTypes: ['通用'],
    accountingFrameworks: ['通用'],
    allowedCapabilityIds: ['customer_service'],
    humanConfirmationRequired: true,
    humanConfirmationScenarios: ['涉及正式办理', '来源不明确'],
    professionalReview: { approved: true, reviewerUserId: 'professional' },
    independentReview: { approved: true, reviewerUserId: 'independent' },
    sourceStatus: 'verified_current',
    sourceCheckedAt: '2026-01-01T00:00:00.000Z',
    reviewDueAt: '2099-12-31T23:59:59.000Z',
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    ...overrides
  };
}

function createFixture() {
  const store = createInitialStore();
  const customer = store.users.find((user) => user.role === 'customer');
  const service = store.users.find((user) => user.role === 'service');
  const admin = store.users.find((user) => user.role === 'admin');
  return {
    store,
    customer,
    service,
    admin,
    customerContext: buildTrustedAccessContext(store, customer),
    serviceContext: buildTrustedAccessContext(store, service),
    adminContext: buildTrustedAccessContext(store, admin)
  };
}

function addUserWithRole(fixture, id, role) {
  const user = {
    id,
    username: id,
    passwordHash: fixture.service.passwordHash,
    role: 'service',
    roleLabel: role,
    roles: [role],
    name: id,
    company: '虚构代理记账服务组织',
    tenantId: 'tenant_demo',
    organizationId: 'tenant_demo',
    status: 'active'
  };
  fixture.store.users.push(user);
  fixture.store.userEnterpriseAccess.push({
    id: `access_${id}`,
    organizationId: 'tenant_demo',
    userId: id,
    enterpriseId: 'enterprise_demo',
    accessLevel: 'write',
    createdBy: fixture.admin.id,
    createdAt: new Date().toISOString()
  });
  return user;
}

test('T102 shared ticket starts and assigns the current operator in one transition', () => {
  const fixture = createFixture();
  const ticket = createTicket(fixture.store, { actorId: fixture.customer.id, sessionId: fixture.store.sessions[0].id, type: 'human_handoff', reason: '合成咨询' }).ticket;
  ticket.assignedTo = null;
  const version = ticket.version;
  const result = transitionTicket(fixture.store, fixture.serviceContext, { ticketId: ticket.id, version, toStatus: 'in_progress' });
  assert.equal(result.ticket.assignedTo, fixture.service.id);
  assert.equal(result.ticket.status, 'in_progress');
  assert.equal(fixture.store.ticketEvents.filter((event) => event.ticketId === ticket.id && event.eventType === 'ticket_assigned').length, 1);
  assert.throws(() => transitionTicket(fixture.store, fixture.serviceContext, { ticketId: ticket.id, version, toStatus: 'in_progress' }));
  assert.equal(fixture.store.ticketEvents.filter((event) => event.ticketId === ticket.id && event.eventType === 'ticket_assigned').length, 1);
});

test('T102 failed shared claim preserves ticket and event facts', () => {
  const fixture = createFixture();
  const ticket = createTicket(fixture.store, { actorId: fixture.customer.id, sessionId: fixture.store.sessions[0].id, type: 'human_handoff', reason: '合成咨询' }).ticket;
  ticket.assignedTo = null;
  const before = JSON.stringify(ticket);
  const events = fixture.store.ticketEvents.length;
  const context = { ...fixture.serviceContext, permissions: fixture.serviceContext.permissions.filter((permission) => permission !== PERMISSIONS.TICKET_ASSIGN) };
  assert.throws(() => transitionTicket(fixture.store, context, { ticketId: ticket.id, version: ticket.version, toStatus: 'in_progress' }));
  assert.equal(JSON.stringify(ticket), before);
  assert.equal(fixture.store.ticketEvents.length, events);
});
