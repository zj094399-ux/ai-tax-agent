import crypto from 'node:crypto';
import { assertQuotaAvailable } from '../launch/quotas.js';
import { effectiveTenantCapacityLimit } from '../billing/credits.js';
import { projectSecurityMetadata } from '../security/password-policy.js';

const VERSION_CONFLICT = 'STORE_VERSION_CONFLICT';

export class PostgresIdentityRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async findLoginPrincipal(username) {
    const result = await this.withSystemRead(async (client) => client.query(`
      SELECT
        u.id,
        u.organization_id,
        u.username,
        u.password_hash,
        u.display_name,
        u.status,
        u.created_at,
        u.updated_at,
        p.legacy_role,
        p.role_label,
        p.company,
        p.enterprise_id,
        p.password_changed_at,
        p.metadata,
        o.name AS organization_name,
        COALESCE(lifecycle.lifecycle_state, 'active') AS organization_lifecycle_state,
        ARRAY(
          SELECT DISTINCT r.name
          FROM rbac_user_roles ur
          JOIN rbac_roles r ON r.id = ur.role_id
          WHERE ur.user_id = u.id AND ur.organization_id = u.organization_id
          ORDER BY r.name
        ) AS roles,
        ARRAY(
          SELECT DISTINCT permission.code
          FROM rbac_user_roles ur
          JOIN role_permissions grant_row ON grant_row.role_id = ur.role_id
          JOIN permissions permission ON permission.id = grant_row.permission_id
          WHERE ur.user_id = u.id AND ur.organization_id = u.organization_id
          ORDER BY permission.code
        ) AS permissions
      FROM users u
      LEFT JOIN user_profiles p ON p.user_id = u.id
      LEFT JOIN organizations o ON o.id = u.organization_id AND o.deleted_at IS NULL
      LEFT JOIN organization_lifecycle_requests lifecycle
        ON lifecycle.organization_id = u.organization_id
      WHERE u.username = $1
        AND u.deleted_at IS NULL
      ORDER BY u.created_at ASC
      LIMIT 2
    `, [String(username || '').trim()]));
    if (result.rows.length > 1) throw codedError('USERNAME_AMBIGUOUS', 409);
    return result.rows[0] ? mapPrincipal(result.rows[0]) : null;
  }

  async findSessionPrincipal(tokenHash) {
    const result = await this.withSystemRead(async (client) => client.query(`
      SELECT
        s.id AS session_id,
        s.token_hash,
        s.authentication_level,
        s.mfa_attempt_count,
        s.expires_at,
        s.created_at AS session_created_at,
        u.id,
        u.organization_id,
        u.username,
        u.password_hash,
        u.display_name,
        u.status,
        u.created_at,
        u.updated_at,
        p.legacy_role,
        p.role_label,
        p.company,
        p.enterprise_id,
        p.password_changed_at,
        p.metadata,
        o.name AS organization_name,
        COALESCE(lifecycle.lifecycle_state, 'active') AS organization_lifecycle_state,
        ARRAY(
          SELECT DISTINCT r.name
          FROM rbac_user_roles ur
          JOIN rbac_roles r ON r.id = ur.role_id
          WHERE ur.user_id = u.id AND ur.organization_id = u.organization_id
          ORDER BY r.name
        ) AS roles,
        ARRAY(
          SELECT DISTINCT permission.code
          FROM rbac_user_roles ur
          JOIN role_permissions grant_row ON grant_row.role_id = ur.role_id
          JOIN permissions permission ON permission.id = grant_row.permission_id
          WHERE ur.user_id = u.id AND ur.organization_id = u.organization_id
          ORDER BY permission.code
        ) AS permissions
      FROM sessions s
      JOIN users u ON u.id = s.user_id AND u.organization_id = s.organization_id
      LEFT JOIN user_profiles p ON p.user_id = u.id
      LEFT JOIN organizations o ON o.id = u.organization_id AND o.deleted_at IS NULL
      LEFT JOIN organization_lifecycle_requests lifecycle
        ON lifecycle.organization_id = u.organization_id
      WHERE s.token_hash = $1
        AND s.status = 'active'
        AND s.expires_at::timestamptz > CURRENT_TIMESTAMP
        AND u.deleted_at IS NULL
      LIMIT 1
    `, [tokenHash]));
    const row = result.rows[0];
    if (!row) return null;
    return {
      actor: mapPrincipal(row),
      session: {
        id: row.session_id,
        actorId: row.id,
        organizationId: row.organization_id,
        tokenHash: row.token_hash,
        authenticationLevel: row.authentication_level || 'full',
        mfaAttemptCount: Number(row.mfa_attempt_count || 0),
        expiresAt: row.expires_at,
        createdAt: row.session_created_at
      }
    };
  }

  async isLoginRateLimited(keyHash, at = new Date()) {
    const result = await this.pool.query(`
      SELECT locked_until
      FROM auth_login_attempts
      WHERE key_hash = $1
      LIMIT 1
    `, [keyHash]);
    const lockedUntil = result.rows[0]?.locked_until;
    return Boolean(lockedUntil && new Date(lockedUntil).getTime() > at.getTime());
  }

  async recordLoginAttempt({
    keyHash,
    succeeded,
    maxFailures = 5,
    windowMs = 10 * 60 * 1000,
    lockMs = 10 * 60 * 1000
  }, at = new Date()) {
    const updatedAt = at.toISOString();
    if (succeeded) {
      await this.pool.query('DELETE FROM auth_login_attempts WHERE key_hash = $1', [keyHash]);
      return { failureCount: 0, locked: false };
    }
    const windowStart = new Date(at.getTime() - windowMs).toISOString();
    const lockedUntil = new Date(at.getTime() + lockMs).toISOString();
    const result = await this.pool.query(`
      INSERT INTO auth_login_attempts (
        key_hash, failure_count, started_at, locked_until, updated_at
      ) VALUES ($1, 1, $2, NULL, $2)
      ON CONFLICT (key_hash) DO UPDATE SET
        failure_count = CASE
          WHEN auth_login_attempts.started_at < $3 THEN 1
          ELSE auth_login_attempts.failure_count + 1
        END,
        started_at = CASE
          WHEN auth_login_attempts.started_at < $3 THEN $2
          ELSE auth_login_attempts.started_at
        END,
        locked_until = CASE
          WHEN (CASE
            WHEN auth_login_attempts.started_at < $3 THEN 1
            ELSE auth_login_attempts.failure_count + 1
          END) >= $5 THEN $4
          ELSE NULL
        END,
        updated_at = $2
      RETURNING failure_count, locked_until
    `, [keyHash, updatedAt, windowStart, lockedUntil, maxFailures]);
    return {
      failureCount: Number(result.rows[0]?.failure_count || 0),
      locked: Boolean(result.rows[0]?.locked_until)
    };
  }

  async createSession(session) {
    return this.withTenantTransaction(session.organizationId, async (client) => {
      const result = await client.query(`
        INSERT INTO sessions (
          id, organization_id, user_id, token_hash, status, expires_at, created_at,
          authentication_level, mfa_attempt_count
        )
        SELECT $1, $2, u.id, $4, 'active', $5, $6, $7, $8
        FROM users u
        WHERE u.id = $3 AND u.organization_id = $2 AND u.deleted_at IS NULL
      `, [
        session.id,
        session.organizationId,
        session.actorId,
        session.tokenHash,
        session.expiresAt,
        session.createdAt,
        session.authenticationLevel || 'full',
        Number(session.mfaAttemptCount || 0)
      ]);
      if (result.rowCount !== 1) throw codedError('TENANT_SCOPE_VIOLATION', 403);
    });
  }

  async revokeSession({ sessionId, actorId, organizationId, revokedAt }) {
    return this.withTenantTransaction(organizationId, async (client) => {
      const result = await client.query(`
        UPDATE sessions
        SET status = 'revoked', revoked_at = $4
        WHERE id = $1 AND user_id = $2 AND organization_id = $3 AND status = 'active'
      `, [sessionId, actorId, organizationId, revokedAt]);
      return result.rowCount === 1;
    });
  }

  async revokeUserSessions({ actorId, organizationId, revokedAt }) {
    return this.withTenantTransaction(organizationId, async (client) => {
      const result = await client.query(`
        UPDATE sessions
        SET status = 'revoked', revoked_at = $3
        WHERE user_id = $1 AND organization_id = $2 AND status = 'active'
      `, [actorId, organizationId, revokedAt]);
      return result.rowCount;
    });
  }

  async updateSessionMfaAttemptCount({ sessionId, actorId, organizationId, expectedCount }) {
    return this.withTenantTransaction(organizationId, async (client) => {
      const result = await client.query(`
        UPDATE sessions
        SET mfa_attempt_count = mfa_attempt_count + 1
        WHERE id = $1
          AND user_id = $2
          AND organization_id = $3
          AND mfa_attempt_count = $4
          AND status = 'active'
      `, [sessionId, actorId, organizationId, expectedCount]);
      if (result.rowCount !== 1) throw codedError(VERSION_CONFLICT, 409);
    });
  }

  async appendAudit(audit) {
    return this.withTenantTransaction(audit.organizationId, async (client) => {
      await insertAudit(client, audit);
    });
  }

  async createCustomerAccount(input) {
    const organizationId = input.actor.organizationId;
    return this.withTenantTransaction(organizationId, async (client) => {
      const replay = await findAccountCreationReplay(client, {
        organizationId,
        requestId: input.requestId,
        action: 'customers:create'
      });
      if (replay) return replay;
      await client.query("SELECT pg_advisory_xact_lock(hashtext('launch:customers:' || $1))", [organizationId]);
      const lockedReplay = await findAccountCreationReplay(client, {
        organizationId,
        requestId: input.requestId,
        action: 'customers:create'
      });
      if (lockedReplay) return lockedReplay;
      const packageCapacity = await readTenantPackageCapacity(client, organizationId);
      const countResult = await client.query(`
        SELECT COUNT(DISTINCT u.id)::integer AS count
        FROM users u
        JOIN rbac_user_roles ur
          ON ur.user_id = u.id AND ur.organization_id = u.organization_id
        JOIN rbac_roles r ON r.id = ur.role_id
        LEFT JOIN user_profiles p ON p.user_id = u.id AND p.organization_id = u.organization_id
        WHERE u.organization_id = $1
          AND u.deleted_at IS NULL
          AND r.name = 'enterprise_user'
          AND (u.status = 'active' OR COALESCE(p.metadata::jsonb ->> 'approvalStatus', '') = 'pending')
      `, [organizationId]);
      assertQuotaAvailable({
        resource: 'customer_account',
        current: Number(countResult.rows[0]?.count || 0),
        requested: 1,
        limit: effectiveTenantCapacityLimit({
          resource: 'customer_account',
          planLimit: packageCapacity.enterpriseLimit,
          enforceLaunchLimit: true
        })
      });

      const ownerResult = await client.query(`
        SELECT u.id /* SERVICE_OWNER */
        FROM users u
        JOIN rbac_user_roles ur
          ON ur.user_id = u.id AND ur.organization_id = u.organization_id
        JOIN rbac_roles r ON r.id = ur.role_id
        WHERE u.id = $1
          AND u.organization_id = $2
          AND u.status = 'active'
          AND u.deleted_at IS NULL
          AND r.name IN ('organization_admin', 'finance_operator', 'reviewer')
        LIMIT 1
      `, [input.responsibleUserId, organizationId]);
      const responsibleUserId = ownerResult.rows[0]?.id;
      if (!responsibleUserId) throw codedError('SERVICE_OWNER_NOT_FOUND', 400);

      const timestamp = new Date().toISOString();
      const enterprise = input.enterprise;
      const customer = input.customer;
      const taxpayerIdentifier = enterprise.taxpayerIdentifier
        || `TEMP${String(enterprise.id).replace(/[^A-Za-z0-9]/g, '').slice(-24).toUpperCase()}`;
      await client.query(`
        INSERT INTO enterprises (
          id, organization_id, name, taxpayer_identifier, status, created_at, updated_at, deleted_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $6, NULL)
      `, [enterprise.id, organizationId, enterprise.name, taxpayerIdentifier, enterprise.status || 'active', timestamp]);
      await client.query(`
        INSERT INTO enterprise_profiles (enterprise_id, organization_id, metadata)
        VALUES ($1, $2, $3)
      `, [enterprise.id, organizationId, JSON.stringify({
        contactName: customer.name,
        responsibleUserId,
        approvalStatus: customer.approvalStatus,
        operationVersion: 1
      })]);
      await client.query(`
        INSERT INTO users (
          id, organization_id, username, password_hash, display_name, status, created_at, updated_at, deleted_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, NULL)
      `, [customer.id, organizationId, customer.username, customer.passwordHash, customer.name, customer.status || 'active', timestamp]);
      await client.query(`
        INSERT INTO user_profiles (
          user_id, organization_id, legacy_role, role_label, company, enterprise_id, password_changed_at, metadata
        ) VALUES ($1, $2, 'customer', $3, $4, $5, NULL, $6)
      `, [customer.id, organizationId, customer.roleLabel || '企业客户', customer.company, enterprise.id, JSON.stringify({
        approvalStatus: customer.approvalStatus,
        security: {
          schemaVersion: 1,
          passwordPolicyVersion: customer.mustChangePassword ? 1 : 2,
          mustChangePassword: Boolean(customer.mustChangePassword)
        }
      })]);
      await insertRole(client, { organizationId, userId: customer.id, role: 'enterprise_user', actorUserId: input.actor.id, timestamp });
      await insertAccess(client, { organizationId, userId: customer.id, enterpriseId: enterprise.id, level: 'write', actorUserId: input.actor.id, timestamp });
      await insertAccess(client, { organizationId, userId: responsibleUserId, enterpriseId: enterprise.id, level: 'write', actorUserId: input.actor.id, timestamp });
      if (input.actor.id !== responsibleUserId && input.actor.id !== customer.id) {
        await insertAccess(client, { organizationId, userId: input.actor.id, enterpriseId: enterprise.id, level: 'admin', actorUserId: input.actor.id, timestamp });
      }
      await insertAudit(client, {
        organizationId,
        enterpriseId: enterprise.id,
        actorUserId: input.actor.id,
        sessionId: input.sessionId,
        action: 'customers:create',
        resourceType: 'enterprise',
        resourceId: enterprise.id,
        result: 'success',
        requestId: input.requestId,
        details: { approvalStatus: customer.approvalStatus, createdUserId: customer.id },
        createdAt: timestamp
      });
      return { responsibleUserId, customer: publicCreatedAccount(customer), enterprise };
    });
  }

  async getCustomerImportContext({
    organizationId,
    responsibleUserId,
    usernames = [],
    companyNames = []
  }) {
    return this.withTenantTransaction(organizationId, async (client) => {
      const packageCapacity = await readTenantPackageCapacity(client, organizationId);
      const countResult = await client.query(`
          SELECT COUNT(DISTINCT u.id)::integer AS count
          FROM users u
          JOIN rbac_user_roles ur
            ON ur.user_id = u.id AND ur.organization_id = u.organization_id
          JOIN rbac_roles r ON r.id = ur.role_id
          LEFT JOIN user_profiles p
            ON p.user_id = u.id AND p.organization_id = u.organization_id
          WHERE u.organization_id = $1
            AND u.deleted_at IS NULL
            AND r.name = 'enterprise_user'
            AND (
              u.status = 'active'
              OR COALESCE(p.metadata::jsonb ->> 'approvalStatus', '') = 'pending'
            )
        `, [organizationId]);
      const usernameResult = await client.query(`
          SELECT username
          FROM users
          WHERE organization_id = $1
            AND deleted_at IS NULL
            AND LOWER(username) = ANY($2::text[])
        `, [organizationId, normalizedValues(usernames)]);
      const companyResult = await client.query(`
          SELECT name
          FROM enterprises
          WHERE organization_id = $1
            AND deleted_at IS NULL
            AND LOWER(name) = ANY($2::text[])
        `, [organizationId, normalizedValues(companyNames)]);
      const ownerResult = await client.query(`
          SELECT u.id
          FROM users u
          JOIN rbac_user_roles ur
            ON ur.user_id = u.id AND ur.organization_id = u.organization_id
          JOIN rbac_roles r ON r.id = ur.role_id
          WHERE u.id = $1
            AND u.organization_id = $2
            AND u.status = 'active'
            AND u.deleted_at IS NULL
            AND r.name IN ('organization_admin', 'finance_operator', 'reviewer')
          LIMIT 1
        `, [responsibleUserId, organizationId]);
      return {
        currentCustomerCount: Number(countResult.rows[0]?.count || 0),
        customerLimit: effectiveTenantCapacityLimit({
          resource: 'customer_account',
          planLimit: packageCapacity.enterpriseLimit,
          enforceLaunchLimit: true
        }),
        existingUsernames: usernameResult.rows.map((row) => row.username),
        existingCompanyNames: companyResult.rows.map((row) => row.name),
        responsibleUserValid: Boolean(ownerResult.rows[0]?.id)
      };
    });
  }

  async commitCustomerBatchImport(input) {
    const organizationId = input.organizationId;
    return this.withTenantTransaction(organizationId, async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('launch:customers:' || $1))",
        [organizationId]
      );
      const packageCapacity = await readTenantPackageCapacity(client, organizationId);
      const replay = await client.query(`
        SELECT *
        FROM platform_import_jobs
        WHERE organization_id = $1
          AND import_type = 'customers'
          AND payload_summary::jsonb ->> 'idempotencyKey' = $2
        ORDER BY created_at DESC
        LIMIT 1
      `, [organizationId, input.idempotencyKey]);
      if (replay.rows[0]) {
        const job = mapImportJob(replay.rows[0]);
        if (job.payloadSummary.preflightHash !== input.preflightHash) {
          throw codedError('IMPORT_IDEMPOTENCY_CONFLICT', 409);
        }
        return {
          replayed: true,
          job,
          accounts: []
        };
      }

      const countResult = await client.query(`
        SELECT COUNT(DISTINCT u.id)::integer AS count
        FROM users u
        JOIN rbac_user_roles ur
          ON ur.user_id = u.id AND ur.organization_id = u.organization_id
        JOIN rbac_roles r ON r.id = ur.role_id
        LEFT JOIN user_profiles p
          ON p.user_id = u.id AND p.organization_id = u.organization_id
        WHERE u.organization_id = $1
          AND u.deleted_at IS NULL
          AND r.name = 'enterprise_user'
          AND (
            u.status = 'active'
            OR COALESCE(p.metadata::jsonb ->> 'approvalStatus', '') = 'pending'
          )
      `, [organizationId]);
      assertQuotaAvailable({
        resource: 'customer_account',
        current: Number(countResult.rows[0]?.count || 0),
        requested: input.customers.length,
        limit: effectiveTenantCapacityLimit({
          resource: 'customer_account',
          planLimit: packageCapacity.enterpriseLimit,
          enforceLaunchLimit: true
        })
      });

      const ownerResult = await client.query(`
        SELECT u.id
        FROM users u
        JOIN rbac_user_roles ur
          ON ur.user_id = u.id AND ur.organization_id = u.organization_id
        JOIN rbac_roles r ON r.id = ur.role_id
        WHERE u.id = $1
          AND u.organization_id = $2
          AND u.status = 'active'
          AND u.deleted_at IS NULL
          AND r.name IN ('organization_admin', 'finance_operator', 'reviewer')
        LIMIT 1
      `, [input.responsibleUserId, organizationId]);
      const responsibleUserId = ownerResult.rows[0]?.id;
      if (!responsibleUserId) throw codedError('SERVICE_OWNER_NOT_FOUND', 400);

      const usernames = normalizedValues(input.customers.map((item) => item.username));
      const companies = normalizedValues(input.customers.map((item) => item.company));
      const conflicts = await client.query(`
        SELECT 'username' AS kind
        FROM users
        WHERE organization_id = $1
          AND deleted_at IS NULL
          AND LOWER(username) = ANY($2::text[])
        UNION ALL
        SELECT 'company' AS kind
        FROM enterprises
        WHERE organization_id = $1
          AND deleted_at IS NULL
          AND LOWER(name) = ANY($3::text[])
        LIMIT 1
      `, [organizationId, usernames, companies]);
      if (conflicts.rows.length) throw codedError('IMPORT_DUPLICATE_CONFLICT', 409);

      const timestamp = new Date().toISOString();
      const job = {
        id: `import_${crypto.randomUUID()}`,
        organizationId,
        enterpriseId: null,
        connectorId: input.connectorId,
        importType: 'customers',
        status: 'completed',
        source: input.source,
        payloadSummary: {
          totalRows: input.customers.length,
          importedRows: input.customers.length,
          errorRows: 0,
          preflightHash: input.preflightHash,
          idempotencyKey: input.idempotencyKey
        },
        createdBy: input.actor.id,
        createdAt: timestamp,
        updatedAt: timestamp
      };

      for (const customer of input.customers) {
        await insertImportedCustomer(client, {
          organizationId,
          actorUserId: input.actor.id,
          responsibleUserId,
          customer,
          timestamp
        });
        await insertAudit(client, {
          organizationId,
          enterpriseId: customer.enterpriseId,
          actorUserId: input.actor.id,
          sessionId: input.sessionId,
          action: 'customers:create',
          resourceType: 'enterprise',
          resourceId: customer.enterpriseId,
          result: 'success',
          requestId: input.traceId,
          details: {
            source: 'customer_batch_import',
            importJobId: job.id
          },
          createdAt: timestamp
        });
      }

      await client.query(`
        INSERT INTO platform_import_jobs (
          id, organization_id, enterprise_id, connector_id, import_type, status,
          source, payload_summary, created_by, created_at, updated_at
        ) VALUES ($1, $2, NULL, $3, 'customers', 'completed', $4, $5, $6, $7, $7)
      `, [
        job.id,
        organizationId,
        job.connectorId,
        job.source,
        JSON.stringify(job.payloadSummary),
        job.createdBy,
        timestamp
      ]);
      await insertAudit(client, {
        organizationId,
        actorUserId: input.actor.id,
        sessionId: input.sessionId,
        action: 'customer_import:completed',
        resourceType: 'platform_import_job',
        resourceId: job.id,
        result: 'success',
        requestId: input.traceId,
        details: {
          importedRows: input.customers.length,
          preflightHash: input.preflightHash
        },
        createdAt: timestamp
      });
      return {
        replayed: false,
        job,
        accounts: input.customers.map((customer) => ({
          id: customer.id,
          enterpriseId: customer.enterpriseId,
          company: customer.company,
          contactName: customer.name,
          username: customer.username,
          initialPassword: customer.initialPassword
        }))
      };
    });
  }

  async findCustomerImportJobByIdempotency({ organizationId, idempotencyKey }) {
    return this.withTenantTransaction(organizationId, async (client) => {
      const result = await client.query(`
        SELECT *
        FROM platform_import_jobs
        WHERE organization_id = $1
          AND import_type = 'customers'
          AND payload_summary::jsonb ->> 'idempotencyKey' = $2
        ORDER BY created_at DESC
        LIMIT 1
      `, [organizationId, idempotencyKey]);
      return result.rows[0] ? mapImportJob(result.rows[0]) : null;
    });
  }

  async listCustomerImportJobs({ organizationId, limit = 20 }) {
    return this.withTenantTransaction(organizationId, async (client) => {
      const result = await client.query(`
        SELECT *
        FROM platform_import_jobs
        WHERE organization_id = $1
          AND import_type = 'customers'
        ORDER BY created_at DESC, id DESC
        LIMIT $2
      `, [organizationId, limit]);
      return result.rows.map(mapImportJob);
    });
  }

  async createFinanceUser(input) {
    const organizationId = input.actor.organizationId;
    return this.withTenantTransaction(organizationId, async (client) => {
      const replay = await findAccountCreationReplay(client, {
        organizationId,
        requestId: input.requestId,
        action: 'operators:create'
      });
      if (replay) return replay;
      await client.query("SELECT pg_advisory_xact_lock(hashtext('launch:finance-users:' || $1))", [organizationId]);
      const lockedReplay = await findAccountCreationReplay(client, {
        organizationId,
        requestId: input.requestId,
        action: 'operators:create'
      });
      if (lockedReplay) return lockedReplay;
      const packageCapacity = await readTenantPackageCapacity(client, organizationId);
      const countResult = await client.query(`
        SELECT COUNT(DISTINCT u.id)::integer AS count
        FROM users u
        JOIN rbac_user_roles ur
          ON ur.user_id = u.id AND ur.organization_id = u.organization_id
        JOIN rbac_roles r ON r.id = ur.role_id
        WHERE u.organization_id = $1
          AND u.status = 'active'
          AND u.deleted_at IS NULL
          AND r.name IN ('organization_admin', 'finance_operator', 'reviewer')
          AND NOT EXISTS (
            SELECT 1
            FROM rbac_user_roles system_ur
            JOIN rbac_roles system_role ON system_role.id = system_ur.role_id
            WHERE system_ur.user_id = u.id
              AND system_ur.organization_id = u.organization_id
              AND system_role.name = 'system_admin'
          )
      `, [organizationId]);
      assertQuotaAvailable({
        resource: 'finance_user',
        current: Number(countResult.rows[0]?.count || 0),
        requested: 1,
        limit: effectiveTenantCapacityLimit({
          resource: 'finance_user',
          planLimit: packageCapacity.staffLimit,
          enforceLaunchLimit: true
        })
      });

      const operator = input.operator;
      const timestamp = new Date().toISOString();
      await client.query(`
        INSERT INTO users (
          id, organization_id, username, password_hash, display_name, status, created_at, updated_at, deleted_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, NULL)
      `, [operator.id, organizationId, operator.username, operator.passwordHash, operator.name, operator.status || 'active', timestamp]);
      await client.query(`
        INSERT INTO user_profiles (
          user_id, organization_id, legacy_role, role_label, company, enterprise_id, password_changed_at, metadata
        ) VALUES ($1, $2, $3, $4, $5, NULL, NULL, $6)
      `, [operator.id, organizationId, operator.role, operator.roleLabel, operator.company, JSON.stringify({
        position: operator.position,
        positionLabel: operator.positionLabel,
        security: {
          schemaVersion: 1,
          passwordPolicyVersion: operator.mustChangePassword ? 1 : 2,
          mustChangePassword: Boolean(operator.mustChangePassword)
        }
      })]);
      for (const role of operator.roles) {
        await insertRole(client, { organizationId, userId: operator.id, role, actorUserId: input.actor.id, timestamp });
      }
      await insertAudit(client, {
        organizationId,
        actorUserId: input.actor.id,
        sessionId: input.sessionId,
        action: 'operators:create',
        resourceType: 'user',
        resourceId: operator.id,
        result: 'success',
        requestId: input.requestId,
        details: { position: operator.position, createdUserId: operator.id },
        createdAt: timestamp
      });
      return { operator: publicCreatedAccount(operator) };
    });
  }

  async listManagedAccounts({ organizationId, systemScope = false }) {
    const operation = async (client) => {
      const result = await client.query(`
        SELECT
          u.id,
          u.organization_id,
          u.username,
          u.display_name,
          u.status,
          u.created_at,
          u.updated_at,
          p.legacy_role,
          p.role_label,
          p.company,
          p.enterprise_id,
          p.password_changed_at,
          p.metadata,
          ARRAY(
            SELECT DISTINCT r.name
            FROM rbac_user_roles ur
            JOIN rbac_roles r ON r.id = ur.role_id
            WHERE ur.user_id = u.id AND ur.organization_id = u.organization_id
            ORDER BY r.name
          ) AS roles
        FROM users u
        LEFT JOIN user_profiles p
          ON p.user_id = u.id AND p.organization_id = u.organization_id
        WHERE u.organization_id = $1
          AND u.deleted_at IS NULL
        ORDER BY u.created_at ASC, u.id ASC
      `, [organizationId]);
      return result.rows.map(mapManagedAccount);
    };
    if (systemScope) return this.withSystemRead(operation);
    return this.withTenantTransaction(organizationId, operation);
  }

  async resetManagedPassword(input) {
    const operation = async (client) => {
      const updated = await client.query(`
        UPDATE users
        SET password_hash = $4, updated_at = $5
        WHERE id = $1
          AND organization_id = $2
          AND updated_at = $3
          AND deleted_at IS NULL
      `, [
        input.targetUserId,
        input.targetOrganizationId,
        input.expectedUpdatedAt,
        input.passwordHash,
        input.changedAt
      ]);
      if (updated.rowCount !== 1) throw codedError(VERSION_CONFLICT, 409);
      await client.query(`
        UPDATE user_profiles
        SET password_changed_at = $3, metadata = $4
        WHERE user_id = $1 AND organization_id = $2
      `, [
        input.targetUserId,
        input.targetOrganizationId,
        input.passwordChangedAt,
        JSON.stringify(input.profileMetadata)
      ]);
      const revoked = await client.query(`
        UPDATE sessions
        SET status = 'revoked', revoked_at = $3
        WHERE user_id = $1 AND organization_id = $2 AND status = 'active'
      `, [input.targetUserId, input.targetOrganizationId, input.changedAt]);
      await insertAudit(client, {
        organizationId: input.auditOrganizationId,
        actorUserId: input.actor.id,
        sessionId: input.sessionId,
        action: 'accounts:password_reset',
        resourceType: 'user',
        resourceId: input.targetUserId,
        result: 'success',
        requestId: input.traceId,
        details: {
          targetOrganizationId: input.targetOrganizationId,
          sessionsRevoked: Number(revoked.rowCount || 0)
        },
        createdAt: input.changedAt
      });
      return { revokedSessionCount: Number(revoked.rowCount || 0) };
    };
    if (input.actor.roles?.includes('system_admin')) {
      return this.withSystemTransaction(operation);
    }
    return this.withTenantTransaction(input.targetOrganizationId, operation);
  }

  async updateUserSecurityState(input) {
    return this.withTenantTransaction(input.organizationId, async (client) => {
      const result = await client.query(`
        UPDATE users
        SET password_hash = COALESCE($4, password_hash), updated_at = $5
        WHERE id = $1 AND organization_id = $2 AND updated_at = $3 AND deleted_at IS NULL
      `, [
        input.userId,
        input.organizationId,
        input.expectedUpdatedAt,
        input.passwordHash || null,
        input.updatedAt
      ]);
      if (result.rowCount !== 1) throw codedError(VERSION_CONFLICT, 409);
      if (input.profileMetadata !== undefined || input.passwordChangedAt !== undefined) {
        await client.query(`
          UPDATE user_profiles
          SET password_changed_at = COALESCE($3, password_changed_at),
              metadata = COALESCE($4, metadata)
          WHERE user_id = $1 AND organization_id = $2
        `, [
          input.userId,
          input.organizationId,
          input.passwordChangedAt || null,
          input.profileMetadata === undefined ? null : JSON.stringify(input.profileMetadata)
        ]);
      }
    });
  }

  async withTenantTransaction(organizationId, operation) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async withSystemRead(operation) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.system_scope', 'auth', true)");
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async withSystemTransaction(operation) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.system_scope', 'platform', true)");
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function mapPrincipal(row) {
  const metadata = parseObject(row.metadata);
  const security = {
    ...projectSecurityMetadata(metadata),
    mustChangePassword: false
  };
  return {
    id: row.id,
    organizationId: row.organization_id,
    tenantId: row.organization_id,
    username: row.username,
    passwordHash: row.password_hash,
    name: row.display_name,
    displayName: row.display_name,
    status: row.status,
    role: row.legacy_role,
    roleLabel: row.role_label || row.display_name,
    company: row.company || '',
    enterpriseId: row.enterprise_id || undefined,
    roles: arrayValue(row.roles),
    permissions: arrayValue(row.permissions),
    passwordChangedAt: row.password_changed_at || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    organizationLifecycleState: row.organization_lifecycle_state || 'active',
    organizationName: row.organization_name || '',
    organizationShortName: row.organization_name || '',
    ...metadata,
    security,
    passwordPolicyVersion: security.passwordPolicyVersion,
    mustChangePassword: false
  };
}

function mapManagedAccount(row) {
  const metadata = parseObject(row.metadata);
  const security = projectSecurityMetadata(metadata);
  return {
    id: row.id,
    organizationId: row.organization_id,
    username: row.username,
    name: row.display_name,
    displayName: row.display_name,
    status: row.status,
    role: row.legacy_role,
    roleLabel: row.role_label || row.display_name,
    company: row.company || '',
    enterpriseId: row.enterprise_id || undefined,
    roles: arrayValue(row.roles),
    passwordChangedAt: row.password_changed_at || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...metadata,
    security,
    passwordPolicyVersion: security.passwordPolicyVersion,
    mustChangePassword: false
  };
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function arrayValue(value) {
  return Array.isArray(value) ? value : [];
}

async function insertImportedCustomer(client, {
  organizationId,
  actorUserId,
  responsibleUserId,
  customer,
  timestamp
}) {
  const taxpayerIdentifier = `TEMP${String(customer.enterpriseId)
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(-24)
    .toUpperCase()}`;
  await client.query(`
    INSERT INTO enterprises (
      id, organization_id, name, taxpayer_identifier, status, created_at, updated_at, deleted_at
    ) VALUES ($1, $2, $3, $4, 'active', $5, $5, NULL)
  `, [customer.enterpriseId, organizationId, customer.company, taxpayerIdentifier, timestamp]);
  await client.query(`
    INSERT INTO enterprise_profiles (enterprise_id, organization_id, metadata)
    VALUES ($1, $2, $3)
  `, [customer.enterpriseId, organizationId, JSON.stringify({
    contactName: customer.name,
    responsibleUserId,
    approvalStatus: 'active',
    operationVersion: 1
  })]);
  await client.query(`
    INSERT INTO users (
      id, organization_id, username, password_hash, display_name, status,
      created_at, updated_at, deleted_at
    ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $6, NULL)
  `, [
    customer.id,
    organizationId,
    customer.username,
    customer.passwordHash,
    customer.name,
    timestamp
  ]);
  await client.query(`
    INSERT INTO user_profiles (
      user_id, organization_id, legacy_role, role_label, company,
      enterprise_id, password_changed_at, metadata
    ) VALUES ($1, $2, 'customer', '企业客户', $3, $4, NULL, $5)
  `, [customer.id, organizationId, customer.company, customer.enterpriseId, JSON.stringify({
    approvalStatus: 'active',
    security: {
      schemaVersion: 1,
      passwordPolicyVersion: 2,
      mustChangePassword: false
    }
  })]);
  await insertRole(client, {
    organizationId,
    userId: customer.id,
    role: 'enterprise_user',
    actorUserId,
    timestamp
  });
  await insertAccess(client, {
    organizationId,
    userId: customer.id,
    enterpriseId: customer.enterpriseId,
    level: 'write',
    actorUserId,
    timestamp
  });
  await insertAccess(client, {
    organizationId,
    userId: responsibleUserId,
    enterpriseId: customer.enterpriseId,
    level: 'write',
    actorUserId,
    timestamp
  });
  if (actorUserId !== responsibleUserId && actorUserId !== customer.id) {
    await insertAccess(client, {
      organizationId,
      userId: actorUserId,
      enterpriseId: customer.enterpriseId,
      level: 'admin',
      actorUserId,
      timestamp
    });
  }
}

function normalizedValues(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value || '').trim().toLocaleLowerCase('zh-CN'))
    .filter(Boolean))];
}

function mapImportJob(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id || null,
    connectorId: row.connector_id,
    importType: row.import_type,
    status: row.status,
    source: row.source || '',
    payloadSummary: parseObject(row.payload_summary),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function insertRole(client, { organizationId, userId, role, actorUserId, timestamp }) {
  const result = await client.query(`
    INSERT INTO rbac_user_roles (organization_id, user_id, role_id, created_at, created_by)
    SELECT $1, $2, id, $3, $4
    FROM rbac_roles
    WHERE name = $5
  `, [organizationId, userId, timestamp, actorUserId, role]);
  if (result.rowCount !== 1) throw codedError('ROLE_CONFIGURATION_MISSING', 500);
}

async function insertAccess(client, { organizationId, userId, enterpriseId, level, actorUserId, timestamp }) {
  await client.query(`
    INSERT INTO user_enterprise_access (
      id, organization_id, user_id, enterprise_id, access_level, created_at, created_by
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (organization_id, user_id, enterprise_id) DO NOTHING
  `, [`access_${crypto.randomUUID()}`, organizationId, userId, enterpriseId, level, timestamp, actorUserId]);
}

async function insertAudit(client, audit) {
  await client.query(`
    INSERT INTO audit_logs (
      id, organization_id, enterprise_id, actor_user_id, session_id, action,
      resource_type, resource_id, result, ip_address, user_agent, request_id,
      details, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
    ON CONFLICT (id) DO NOTHING
  `, [
    audit.id || `audit_${crypto.randomUUID()}`,
    audit.organizationId,
    audit.enterpriseId || null,
    audit.actorUserId,
    audit.sessionId || null,
    audit.action,
    audit.resourceType || 'auth',
    audit.resourceId || null,
    audit.result || 'success',
    audit.ipAddress || '',
    audit.userAgent || '',
    audit.requestId || '',
    JSON.stringify(audit.details === undefined ? { detail: audit.detail || '' } : audit.details),
    audit.createdAt || new Date().toISOString()
  ]);
}

async function findAccountCreationReplay(client, { organizationId, requestId, action }) {
  if (!requestId) return null;
  const result = await client.query(`
    SELECT a.enterprise_id, a.resource_id, a.details,
      u.id AS user_id, u.username, u.display_name, u.status AS user_status,
      p.legacy_role, p.role_label, p.company, p.enterprise_id AS profile_enterprise_id,
      e.id AS existing_enterprise_id, e.name AS enterprise_name, e.status AS enterprise_status,
      ep.metadata AS enterprise_metadata
    FROM audit_logs a
    LEFT JOIN users u
      ON u.organization_id = a.organization_id
      AND u.id = COALESCE(a.details::jsonb ->> 'createdUserId', CASE WHEN a.resource_type='user' THEN a.resource_id END)
    LEFT JOIN user_profiles p ON p.organization_id=u.organization_id AND p.user_id=u.id
    LEFT JOIN enterprises e
      ON e.organization_id=a.organization_id
      AND e.id=COALESCE(a.enterprise_id, p.enterprise_id)
    LEFT JOIN enterprise_profiles ep
      ON ep.organization_id=e.organization_id AND ep.enterprise_id=e.id
    WHERE a.organization_id=$1 AND a.request_id=$2 AND a.action=$3 AND a.result='success'
    ORDER BY a.created_at ASC
    LIMIT 1
  `, [organizationId, requestId, action]);
  const row = result.rows[0];
  if (!row) return null;
  const enterpriseMetadata = parseObject(row.enterprise_metadata);
  return {
    replayed: true,
    responsibleUserId: enterpriseMetadata.responsibleUserId || null,
    customer: row.user_id ? {
      id: row.user_id,
      organizationId,
      username: row.username,
      name: row.display_name,
      company: row.company || '',
      role: row.legacy_role,
      roleLabel: row.role_label,
      status: row.user_status
    } : undefined,
    operator: row.user_id ? {
      id: row.user_id,
      organizationId,
      username: row.username,
      name: row.display_name,
      company: row.company || '',
      role: row.legacy_role,
      roleLabel: row.role_label,
      status: row.user_status
    } : undefined,
    enterprise: row.existing_enterprise_id ? {
      id: row.existing_enterprise_id,
      organizationId,
      name: row.enterprise_name,
      status: row.enterprise_status
    } : undefined
  };
}

function publicCreatedAccount(account) {
  const { passwordHash, ...safe } = account;
  return safe;
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}

async function readTenantPackageCapacity(client, organizationId) {
  const result = await client.query(`
    SELECT p.staff_limit, p.enterprise_limit
    FROM tenant_plan_bindings b
    JOIN platform_plans p ON p.id = b.plan_id
    WHERE b.organization_id = $1
      AND b.status = 'active'
      AND p.status = 'active'
    ORDER BY b.updated_at DESC
    LIMIT 1
  `, [organizationId]);
  return {
    staffLimit: Number(result.rows[0]?.staff_limit || 0),
    enterpriseLimit: Number(result.rows[0]?.enterprise_limit || 0)
  };
}
