import { FoundationRepository } from '../repositories/foundation-repository.js';
import { ROLES } from './statuses.js';
import { transaction } from './connection.js';

const DEFAULT_ORGANIZATION_ID = 'org_demo';
const DEFAULT_ENTERPRISE_ID = 'enterprise_demo';
const FICTIONAL_TAXPAYER_IDENTIFIER = '91330000FICTION001';

export function planLegacyMigration(store = {}) {
  const users = Array.isArray(store.users) ? store.users : [];
  const customerUsers = users.filter((user) => user.role === 'customer');
  return {
    organizations: new Set(users.map((user) => organizationId(user))).size || 1,
    enterprises: customerUsers.length || 1,
    users: users.length,
    sessions: Array.isArray(store.sessions) ? store.sessions.length : 0,
    messages: (store.sessions || []).reduce((sum, session) => sum + (session.messages || []).length, 0),
    tickets: Array.isArray(store.tickets) ? store.tickets.length : 0,
    invoices: Array.isArray(store.invoices) ? store.invoices.length : 0,
    knowledgeEntries: Array.isArray(store.knowledgeBase) ? store.knowledgeBase.length : 0,
    auditLogs: Array.isArray(store.auditLogs) ? store.auditLogs.length : 0,
    approvals: Array.isArray(store.approvals) ? store.approvals.length : 0
  };
}

export function migrateLegacyStore(database, store = {}, { dryRun = false } = {}) {
  const planned = planLegacyMigration(store);
  if (dryRun) {
    return { dryRun: true, planned, inserted: zeroCounts(), skipped: zeroCounts(), failed: 0 };
  }
  const repository = new FoundationRepository(database);
  const inserted = zeroCounts();
  const skipped = zeroCounts();

  transaction(database, () => {
    const timestamp = new Date().toISOString();
    const users = Array.isArray(store.users) ? store.users : [];
    const organizationIds = new Set(users.map((user) => organizationId(user)));
    if (!organizationIds.size) organizationIds.add(DEFAULT_ORGANIZATION_ID);

    for (const id of organizationIds) {
      const result = database.prepare(`
        INSERT OR IGNORE INTO organizations (id, name, status, created_at, updated_at)
        VALUES (?, ?, 'active', ?, ?)
      `).run(id, organizationName(store, id), timestamp, timestamp);
      countResult(result, inserted, skipped, 'organizations');
    }

    const enterpriseByCustomer = new Map();
    const customerUsers = users.filter((user) => user.role === 'customer');
    const seedCustomers = customerUsers.length ? customerUsers : [{
      id: 'user_customer_yunfan',
      tenantId: DEFAULT_ORGANIZATION_ID,
      company: '虚构示例企业'
    }];
    seedCustomers.forEach((user, index) => {
      const enterpriseId = user.enterpriseId || (index === 0 ? DEFAULT_ENTERPRISE_ID : `enterprise_${user.id}`);
      enterpriseByCustomer.set(user.id, enterpriseId);
      const result = database.prepare(`
        INSERT OR IGNORE INTO enterprises (
          id, organization_id, name, taxpayer_identifier, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'active', ?, ?)
      `).run(
        enterpriseId,
        organizationId(user),
        user.company || '虚构示例企业',
        fictionalTaxpayerIdentifier(index),
        timestamp,
        timestamp
      );
      countResult(result, inserted, skipped, 'enterprises');
    });

    for (const user of users) {
      const result = database.prepare(`
        INSERT OR IGNORE INTO users (
          id, organization_id, username, password_hash, display_name, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
      `).run(
        user.id,
        organizationId(user),
        user.username,
        user.passwordHash || 'pbkdf2$210000$migration-placeholder$migration-placeholder',
        user.name || user.username,
        user.createdAt || timestamp,
        user.updatedAt || timestamp
      );
      countResult(result, inserted, skipped, 'users');
    }

    repository.ensureRoles();
    for (const user of users) {
      const role = mapLegacyRole(user.role);
      repository.assignRole({ organizationId: organizationId(user), userId: user.id, role });
      const accessibleEnterpriseIds = user.role === 'customer'
        ? [enterpriseByCustomer.get(user.id)].filter(Boolean)
        : [...enterpriseByCustomer.entries()]
          .filter(([customerId]) => organizationId(users.find((item) => item.id === customerId)) === organizationId(user))
          .map(([, enterpriseId]) => enterpriseId);
      for (const enterpriseId of accessibleEnterpriseIds) {
        repository.grantEnterpriseAccess({
          id: `access_${user.id}_${enterpriseId}`,
          organizationId: organizationId(user),
          userId: user.id,
          enterpriseId,
          accessLevel: user.role === 'customer' ? 'write' : user.role === 'admin' ? 'admin' : 'review',
          createdBy: users.find((item) => item.role === 'admin' && organizationId(item) === organizationId(user))?.id || user.id
        });
      }
    }

    for (const session of store.sessions || []) {
      const orgId = session.tenantId || DEFAULT_ORGANIZATION_ID;
      const enterpriseId = session.enterpriseId
        || enterpriseByCustomer.get(session.customerUserId)
        || DEFAULT_ENTERPRISE_ID;
      const createdBy = session.customerUserId || users.find((user) => organizationId(user) === orgId)?.id;
      if (!createdBy) continue;
      const result = database.prepare(`
        INSERT OR IGNORE INTO conversations (
          id, organization_id, enterprise_id, created_by, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'active', ?, ?)
      `).run(
        session.id,
        orgId,
        enterpriseId,
        createdBy,
        session.createdAt || timestamp,
        session.updatedAt || timestamp
      );
      countResult(result, inserted, skipped, 'sessions');
      for (const message of session.messages || []) {
        const messageResult = database.prepare(`
          INSERT OR IGNORE INTO messages (
            id, organization_id, enterprise_id, conversation_id, created_by, role, content, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          message.id,
          orgId,
          enterpriseId,
          session.id,
          createdBy,
          ['user', 'assistant', 'system'].includes(message.role) ? message.role : 'assistant',
          message.content || '',
          message.createdAt || timestamp
        );
        countResult(messageResult, inserted, skipped, 'messages');
      }
    }

    for (const ticket of store.tickets || []) {
      const scope = legacyBusinessScope(store, ticket, enterpriseByCustomer);
      if (!scope.createdBy) continue;
      const result = database.prepare(`
        INSERT OR IGNORE INTO tickets (
          id, organization_id, enterprise_id, conversation_id, created_by,
          type, status, reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        ticket.id,
        scope.organizationId,
        scope.enterpriseId,
        ticket.sessionId || null,
        scope.createdBy,
        ticket.type || 'human_handoff',
        mapTicketStatus(ticket.status),
        ticket.reason || '迁移的虚构测试工单',
        ticket.createdAt || timestamp,
        ticket.updatedAt || timestamp
      );
      countResult(result, inserted, skipped, 'tickets');
    }

    for (const invoice of store.invoices || []) {
      const scope = legacyBusinessScope(store, invoice, enterpriseByCustomer);
      if (!scope.createdBy) continue;
      const amountCents = Math.max(0, Math.round(Number(invoice.amount || 0) * 100));
      const result = database.prepare(`
        INSERT OR IGNORE INTO invoice_requests (
          id, organization_id, enterprise_id, created_by, status, title,
          taxpayer_identifier, amount_cents, email, version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `).run(
        invoice.id,
        scope.organizationId,
        scope.enterpriseId,
        scope.createdBy,
        mapApprovalState(invoice.status),
        invoice.title || '待补充抬头',
        invoice.taxId || FICTIONAL_TAXPAYER_IDENTIFIER,
        amountCents,
        invoice.email || 'pending@example.invalid',
        invoice.createdAt || timestamp,
        invoice.updatedAt || timestamp
      );
      countResult(result, inserted, skipped, 'invoices');
    }

    for (const entry of store.knowledgeBase || []) {
      const orgId = entry.tenantId || DEFAULT_ORGANIZATION_ID;
      const actor = users.find((user) => user.role === 'admin' && organizationId(user) === orgId)
        || users.find((user) => organizationId(user) === orgId);
      if (!actor) continue;
      const result = database.prepare(`
        INSERT OR IGNORE INTO knowledge_entries (
          id, organization_id, enterprise_id, document_id, title, answer,
          source, created_by, created_at, updated_at
        ) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)
      `).run(
        entry.id,
        orgId,
        entry.title || '迁移知识条目',
        entry.answer || '',
        entry.source || '旧知识库',
        actor.id,
        timestamp,
        timestamp
      );
      countResult(result, inserted, skipped, 'knowledgeEntries');
    }

    for (const log of store.auditLogs || []) {
      const actor = users.find((user) => user.id === log.actorId);
      if (!actor) continue;
      const result = database.prepare(`
        INSERT OR IGNORE INTO audit_logs (
          id, organization_id, enterprise_id, actor_user_id, session_id, action,
          resource_type, resource_id, result, details, created_at
        ) VALUES (?, ?, ?, ?, NULL, ?, 'legacy', NULL, 'success', ?, ?)
      `).run(
        log.id,
        log.tenantId || organizationId(actor),
        log.enterpriseId || enterpriseByCustomer.get(log.customerUserId) || null,
        actor.id,
        log.action || 'legacy:event',
        JSON.stringify({ detail: String(log.detail || '').slice(0, 160) }),
        log.createdAt || timestamp
      );
      countResult(result, inserted, skipped, 'auditLogs');
    }

    for (const approval of store.approvals || []) {
      const result = database.prepare(`
        INSERT OR IGNORE INTO approval_instances (
          id, organization_id, enterprise_id, business_type, business_id, current_state,
          submitted_by, reviewed_by, submitted_at, reviewed_at, review_comment,
          execution_result, failure_reason, idempotency_key, version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        approval.id,
        approval.organizationId,
        approval.enterpriseId,
        approval.businessType,
        approval.businessId,
        approval.currentState,
        approval.submittedBy,
        approval.reviewedBy || null,
        approval.submittedAt || null,
        approval.reviewedAt || null,
        approval.reviewComment || '',
        approval.executionResult ? JSON.stringify(approval.executionResult) : null,
        approval.failureReason || null,
        approval.idempotencyKey,
        approval.version || 1,
        approval.createdAt || timestamp,
        approval.updatedAt || timestamp
      );
      countResult(result, inserted, skipped, 'approvals');
      database.prepare(`
        UPDATE approval_instances SET
          current_state = ?, reviewed_by = ?, submitted_at = ?, reviewed_at = ?,
          review_comment = ?, execution_result = ?, failure_reason = ?, version = ?, updated_at = ?
        WHERE id = ? AND organization_id = ? AND enterprise_id = ?
      `).run(
        approval.currentState,
        approval.reviewedBy || null,
        approval.submittedAt || null,
        approval.reviewedAt || null,
        approval.reviewComment || '',
        approval.executionResult ? JSON.stringify(approval.executionResult) : null,
        approval.failureReason || null,
        approval.version || 1,
        approval.updatedAt || timestamp,
        approval.id,
        approval.organizationId,
        approval.enterpriseId
      );
    }

    for (const event of store.approvalEvents || []) {
      database.prepare(`
        INSERT OR IGNORE INTO approval_events (
          id, approval_id, organization_id, enterprise_id, from_state, to_state,
          actor_user_id, actor_role, comment, details, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        event.id,
        event.approvalId,
        event.organizationId,
        event.enterpriseId,
        event.fromState || null,
        event.toState,
        event.actorUserId,
        event.actorRole || 'unknown',
        event.comment || '',
        JSON.stringify(event.details || {}),
        event.createdAt || timestamp
      );
    }

    for (const record of store.idempotencyRecords || []) {
      database.prepare(`
        INSERT OR IGNORE INTO idempotency_records (
          id, organization_id, enterprise_id, idempotency_key,
          business_type, business_id, result, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.id,
        record.organizationId,
        record.enterpriseId,
        record.idempotencyKey,
        record.businessType,
        record.businessId,
        JSON.stringify({ state: record.result }),
        record.createdAt || timestamp
      );
    }
  });

  return { dryRun: false, planned, inserted, skipped, failed: 0 };
}

export function verifyLegacyMigration(database, store = {}) {
  const planned = planLegacyMigration(store);
  const actual = {
    organizations: count(database, 'organizations'),
    enterprises: count(database, 'enterprises'),
    users: count(database, 'users'),
    sessions: count(database, 'conversations'),
    messages: count(database, 'messages'),
    tickets: count(database, 'tickets'),
    invoices: count(database, 'invoice_requests'),
    knowledgeEntries: count(database, 'knowledge_entries'),
    auditLogs: count(database, 'audit_logs'),
    approvals: count(database, 'approval_instances')
  };
  const checks = Object.entries(planned).map(([key, expected]) => ({
    key,
    expected,
    actual: actual[key],
    ok: actual[key] >= expected
  }));
  return { ok: checks.every((item) => item.ok), planned, actual, checks };
}

function zeroCounts() {
  return {
    organizations: 0,
    enterprises: 0,
    users: 0,
    sessions: 0,
    messages: 0,
    tickets: 0,
    invoices: 0,
    knowledgeEntries: 0,
    auditLogs: 0,
    approvals: 0
  };
}

function countResult(result, inserted, skipped, key) {
  if (result.changes) inserted[key] += result.changes;
  else skipped[key] += 1;
}

function count(database, table) {
  return database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
}

function organizationId(user) {
  return user?.organizationId || user?.tenantId || DEFAULT_ORGANIZATION_ID;
}

function organizationName(store, id) {
  return store.organizations?.find((organization) => organization.id === id)?.name
    || (id === DEFAULT_ORGANIZATION_ID ? '虚构代理记账组织' : `虚构组织 ${id}`);
}

function fictionalTaxpayerIdentifier(index) {
  return `${FICTIONAL_TAXPAYER_IDENTIFIER.slice(0, -2)}${String(index + 1).padStart(2, '0')}`;
}

function mapLegacyRole(role) {
  if (role === 'admin') return ROLES.ORGANIZATION_ADMIN;
  if (role === 'service') return ROLES.FINANCE_OPERATOR;
  return ROLES.ENTERPRISE_USER;
}

function mapTicketStatus(status) {
  return ['open', 'in_progress', 'resolved', 'closed', 'cancelled'].includes(status) ? status : 'open';
}

function mapApprovalState(status) {
  const map = {
    draft: 'draft',
    blocked: 'draft',
    review: 'pending_review',
    submitted: 'pending_review',
    approved: 'approved',
    issued: 'succeeded',
    failed: 'failed',
    cancelled: 'cancelled'
  };
  return map[status] || 'draft';
}

function legacyBusinessScope(store, item, enterpriseByCustomer) {
  const session = (store.sessions || []).find((candidate) => candidate.id === item.sessionId);
  const customerUserId = item.customerUserId || session?.customerUserId;
  return {
    organizationId: item.organizationId || item.tenantId || session?.tenantId || DEFAULT_ORGANIZATION_ID,
    enterpriseId: item.enterpriseId || session?.enterpriseId || enterpriseByCustomer.get(customerUserId) || DEFAULT_ENTERPRISE_ID,
    createdBy: item.createdBy || customerUserId
  };
}
