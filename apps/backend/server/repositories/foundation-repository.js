import crypto from 'node:crypto';
import { transaction } from '../db/connection.js';
import {
  APPROVAL_STATES,
  ENTERPRISE_STATUSES,
  ORGANIZATION_STATUSES,
  ROLES,
  USER_STATUSES,
  assertEnum
} from '../db/statuses.js';

const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

export class FoundationRepository {
  constructor(database) {
    this.database = database;
  }

  createOrganization({ id = newId('org'), name, status = 'active' }) {
    assertRequiredText(name, 'name');
    assertEnum(status, ORGANIZATION_STATUSES, 'organization_status');
    const timestamp = now();
    this.database.prepare(`
      INSERT INTO organizations (id, name, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, name.trim(), status, timestamp, timestamp);
    return this.getOrganization(id);
  }

  getOrganization(id) {
    return this.database.prepare(`
      SELECT * FROM organizations WHERE id = ? AND deleted_at IS NULL
    `).get(id);
  }

  createEnterprise({
    id = newId('enterprise'),
    organizationId,
    name,
    taxpayerIdentifier,
    status = 'active'
  }) {
    assertRequiredText(name, 'name');
    assertRequiredText(taxpayerIdentifier, 'taxpayer_identifier');
    assertEnum(status, ENTERPRISE_STATUSES, 'enterprise_status');
    const timestamp = now();
    this.database.prepare(`
      INSERT INTO enterprises (
        id, organization_id, name, taxpayer_identifier, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, organizationId, name.trim(), taxpayerIdentifier.trim(), status, timestamp, timestamp);
    return this.getEnterprise({ organizationId, enterpriseId: id });
  }

  getEnterprise({ organizationId, enterpriseId }) {
    return this.database.prepare(`
      SELECT * FROM enterprises
      WHERE id = ? AND organization_id = ? AND deleted_at IS NULL
    `).get(enterpriseId, organizationId);
  }

  createUser({
    id = newId('user'),
    organizationId,
    username,
    passwordHash,
    displayName,
    status = 'active'
  }) {
    assertRequiredText(username, 'username');
    assertRequiredText(passwordHash, 'password_hash');
    assertRequiredText(displayName, 'display_name');
    assertEnum(status, USER_STATUSES, 'user_status');
    const timestamp = now();
    this.database.prepare(`
      INSERT INTO users (
        id, organization_id, username, password_hash, display_name, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, organizationId, username.trim(), passwordHash, displayName.trim(), status, timestamp, timestamp);
    return this.getUser({ organizationId, userId: id });
  }

  getUser({ organizationId, userId }) {
    return this.database.prepare(`
      SELECT * FROM users
      WHERE id = ? AND organization_id = ? AND deleted_at IS NULL
    `).get(userId, organizationId);
  }

  ensureRoles() {
    const insert = this.database.prepare(`
      INSERT OR IGNORE INTO roles (id, name, created_at) VALUES (?, ?, ?)
    `);
    [
      ROLES.SYSTEM_ADMIN,
      ROLES.ORGANIZATION_ADMIN,
      ROLES.FINANCE_OPERATOR,
      ROLES.ENTERPRISE_USER,
      ROLES.REVIEWER
    ].forEach((role) => insert.run(`role_${role}`, role, now()));
  }

  assignRole({ organizationId, userId, role, createdAt = now() }) {
    assertEnum(role, Object.values(ROLES), 'role');
    this.ensureRoles();
    this.database.prepare(`
      INSERT OR IGNORE INTO user_roles (user_id, role_id, organization_id, created_at)
      VALUES (?, ?, ?, ?)
    `).run(userId, `role_${role}`, organizationId, createdAt);
  }

  grantEnterpriseAccess({
    id = newId('access'),
    organizationId,
    userId,
    enterpriseId,
    accessLevel = 'read',
    createdBy
  }) {
    assertEnum(accessLevel, ['read', 'write', 'review', 'admin'], 'access_level');
    this.database.prepare(`
      INSERT INTO user_enterprise_access (
        id, organization_id, user_id, enterprise_id, access_level, created_at, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (organization_id, user_id, enterprise_id)
      DO UPDATE SET access_level = excluded.access_level
    `).run(id, organizationId, userId, enterpriseId, accessLevel, now(), createdBy);
  }

  getAccessContext({ userId, sessionId }) {
    const user = this.database.prepare(`
      SELECT u.*, o.status AS organization_status
      FROM users u
      JOIN organizations o ON o.id = u.organization_id
      WHERE u.id = ? AND u.deleted_at IS NULL AND o.deleted_at IS NULL
    `).get(userId);
    if (!user || user.status !== 'active' || user.organization_status !== 'active') return null;
    if (sessionId) {
      const session = this.database.prepare(`
        SELECT id FROM sessions
        WHERE id = ? AND user_id = ? AND organization_id = ?
          AND status = 'active' AND expires_at > ?
      `).get(sessionId, userId, user.organization_id, now());
      if (!session) return null;
    }
    const roles = this.database.prepare(`
      SELECT r.name
      FROM user_roles ur
      JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ? AND ur.organization_id = ?
    `).all(userId, user.organization_id).map((row) => row.name);
    const allowedEnterpriseIds = this.database.prepare(`
      SELECT enterprise_id
      FROM user_enterprise_access
      WHERE user_id = ? AND organization_id = ?
    `).all(userId, user.organization_id).map((row) => row.enterprise_id);
    return {
      actorUserId: user.id,
      organizationId: user.organization_id,
      roles,
      allowedEnterpriseIds,
      sessionId: sessionId || null
    };
  }

  listEnterprisesForUser(context) {
    if (!context) return [];
    const elevated = context.roles.includes(ROLES.SYSTEM_ADMIN)
      || context.roles.includes(ROLES.ORGANIZATION_ADMIN);
    if (elevated) {
      return this.database.prepare(`
        SELECT * FROM enterprises
        WHERE organization_id = ? AND deleted_at IS NULL
        ORDER BY created_at DESC
      `).all(context.organizationId);
    }
    if (!context.allowedEnterpriseIds.length) return [];
    const placeholders = context.allowedEnterpriseIds.map(() => '?').join(', ');
    return this.database.prepare(`
      SELECT * FROM enterprises
      WHERE organization_id = ? AND id IN (${placeholders}) AND deleted_at IS NULL
      ORDER BY created_at DESC
    `).all(context.organizationId, ...context.allowedEnterpriseIds);
  }

  appendAuditLog({
    id = newId('audit'),
    organizationId,
    enterpriseId = null,
    actorUserId,
    sessionId = null,
    action,
    resourceType,
    resourceId = null,
    result,
    ipAddress = '',
    userAgent = '',
    details = {}
  }) {
    this.database.prepare(`
      INSERT INTO audit_logs (
        id, organization_id, enterprise_id, actor_user_id, session_id, action,
        resource_type, resource_id, result, ip_address, user_agent, details, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      organizationId,
      enterpriseId,
      actorUserId,
      sessionId,
      action,
      resourceType,
      resourceId,
      result,
      ipAddress,
      userAgent,
      JSON.stringify(sanitizeDetails(details)),
      now()
    );
    return id;
  }

  listAuditLogs({ organizationId, enterpriseId = null }) {
    if (enterpriseId) {
      return this.database.prepare(`
        SELECT * FROM audit_logs
        WHERE organization_id = ? AND enterprise_id = ?
        ORDER BY created_at DESC
      `).all(organizationId, enterpriseId);
    }
    return this.database.prepare(`
      SELECT * FROM audit_logs
      WHERE organization_id = ?
      ORDER BY created_at DESC
    `).all(organizationId);
  }

  createApproval({
    id = newId('approval'),
    organizationId,
    enterpriseId,
    businessType,
    businessId,
    submittedBy,
    idempotencyKey
  }) {
    assertRequiredText(idempotencyKey, 'idempotency_key');
    const timestamp = now();
    return transaction(this.database, () => {
      this.database.prepare(`
        INSERT INTO approval_instances (
          id, organization_id, enterprise_id, business_type, business_id, current_state,
          submitted_by, idempotency_key, version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, 1, ?, ?)
      `).run(
        id,
        organizationId,
        enterpriseId,
        businessType,
        businessId,
        submittedBy,
        idempotencyKey,
        timestamp,
        timestamp
      );
      this.appendApprovalEvent({
        approvalId: id,
        organizationId,
        enterpriseId,
        fromState: null,
        toState: 'draft',
        actorUserId: submittedBy,
        actorRole: 'requester',
        comment: '创建高风险业务草稿'
      });
      return this.getApproval({ organizationId, enterpriseId, approvalId: id });
    });
  }

  getApproval({ organizationId, enterpriseId, approvalId }) {
    return this.database.prepare(`
      SELECT * FROM approval_instances
      WHERE id = ? AND organization_id = ? AND enterprise_id = ?
    `).get(approvalId, organizationId, enterpriseId);
  }

  updateApprovalState({
    organizationId,
    enterpriseId,
    approvalId,
    expectedVersion,
    fromState,
    toState,
    actorUserId,
    actorRole,
    comment = '',
    reviewedBy = null,
    executionResult = null,
    failureReason = null
  }) {
    assertEnum(fromState, APPROVAL_STATES, 'from_state');
    assertEnum(toState, APPROVAL_STATES, 'to_state');
    return transaction(this.database, () => {
      const timestamp = now();
      const result = this.database.prepare(`
        UPDATE approval_instances
        SET current_state = ?,
            reviewed_by = COALESCE(?, reviewed_by),
            reviewed_at = CASE WHEN ? IS NOT NULL THEN ? ELSE reviewed_at END,
            review_comment = CASE WHEN ? IS NOT NULL THEN ? ELSE review_comment END,
            submitted_at = CASE WHEN ? = 'pending_review' THEN ? ELSE submitted_at END,
            execution_result = COALESCE(?, execution_result),
            failure_reason = COALESCE(?, failure_reason),
            version = version + 1,
            updated_at = ?
        WHERE id = ? AND organization_id = ? AND enterprise_id = ?
          AND current_state = ? AND version = ?
      `).run(
        toState,
        reviewedBy,
        reviewedBy,
        timestamp,
        reviewedBy,
        comment,
        toState,
        timestamp,
        executionResult,
        failureReason,
        timestamp,
        approvalId,
        organizationId,
        enterpriseId,
        fromState,
        expectedVersion
      );
      if (result.changes !== 1) {
        const error = new Error('APPROVAL_VERSION_CONFLICT');
        error.code = 'APPROVAL_VERSION_CONFLICT';
        throw error;
      }
      this.appendApprovalEvent({
        approvalId,
        organizationId,
        enterpriseId,
        fromState,
        toState,
        actorUserId,
        actorRole,
        comment
      });
      return this.getApproval({ organizationId, enterpriseId, approvalId });
    });
  }

  appendApprovalEvent({
    id = newId('approval_event'),
    approvalId,
    organizationId,
    enterpriseId,
    fromState,
    toState,
    actorUserId,
    actorRole,
    comment = '',
    details = {}
  }) {
    this.database.prepare(`
      INSERT INTO approval_events (
        id, approval_id, organization_id, enterprise_id, from_state, to_state,
        actor_user_id, actor_role, comment, details, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      approvalId,
      organizationId,
      enterpriseId,
      fromState,
      toState,
      actorUserId,
      actorRole,
      comment,
      JSON.stringify(sanitizeDetails(details)),
      now()
    );
  }

  listApprovalEvents({ organizationId, enterpriseId, approvalId }) {
    return this.database.prepare(`
      SELECT * FROM approval_events
      WHERE approval_id = ? AND organization_id = ? AND enterprise_id = ?
      ORDER BY created_at ASC, id ASC
    `).all(approvalId, organizationId, enterpriseId);
  }

  recordIdempotentExecution({
    id = newId('idempotency'),
    organizationId,
    enterpriseId,
    idempotencyKey,
    businessType,
    businessId,
    result
  }) {
    this.database.prepare(`
      INSERT INTO idempotency_records (
        id, organization_id, enterprise_id, idempotency_key,
        business_type, business_id, result, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      organizationId,
      enterpriseId,
      idempotencyKey,
      businessType,
      businessId,
      JSON.stringify(sanitizeDetails(result)),
      now()
    );
  }
}

function assertRequiredText(value, field) {
  if (!String(value || '').trim()) {
    const error = new Error(`REQUIRED_${String(field).toUpperCase()}`);
    error.code = error.message;
    throw error;
  }
}

function sanitizeDetails(value) {
  const text = JSON.stringify(value ?? {});
  const sanitized = text
    .replace(/("(?:password|token|apiKey|cookie|authorization)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/\b(?:Bearer\s+)?[a-f0-9]{32,}\b/gi, '[redacted-token]');
  return JSON.parse(sanitized);
}
