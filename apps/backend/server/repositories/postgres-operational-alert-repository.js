export class PostgresOperationalAlertRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async loadListingStore(context) {
    return this.withTransaction(context, { readOnly: true }, async (client) => {
      const alertScope = context.platformScope ? '' : 'WHERE organization_id = $1';
      const alertValues = context.platformScope ? [] : [context.organizationId];
      const alerts = await client.query(`
        SELECT * FROM operational_alerts
        ${alertScope}
        ORDER BY last_seen_at DESC, id DESC
      `, alertValues);
      const events = await client.query(`
        SELECT event.*
        FROM operational_alert_events event
        JOIN operational_alerts alert
          ON alert.id = event.alert_id
         AND alert.organization_id = event.organization_id
        ${context.platformScope ? '' : 'WHERE event.organization_id = $1'}
        ORDER BY event.created_at DESC, event.id DESC
      `, alertValues);
      return {
        alerts: alerts.rows.map(mapAlert),
        alertEvents: events.rows.map(mapAlertEvent),
        users: await loadAlertUsers(client, context.organizationId)
      };
    });
  }

  async runEvaluation(context, operation) {
    return this.withTransaction(context, {}, async (client) => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        [`operational_alerts:${context.organizationId}`]
      );
      const attempts = await client.query(`
        SELECT organization_id, status, external_api_called, started_at, finished_at
        FROM business_execution_attempts
        WHERE organization_id = $1
      `, [context.organizationId]);
      const approvals = await client.query(`
        SELECT current_state
        FROM approval_instances
        WHERE organization_id = $1 AND current_state = 'pending_review'
      `, [context.organizationId]);
      const alertRows = await client.query(`
        SELECT * FROM operational_alerts
        WHERE organization_id = $1
        ORDER BY last_seen_at DESC, id DESC
        FOR UPDATE
      `, [context.organizationId]);
      const eventRows = await client.query(`
        SELECT * FROM operational_alert_events
        WHERE organization_id = $1
        ORDER BY created_at DESC, id DESC
      `, [context.organizationId]);
      const existingEventIds = new Set(eventRows.rows.map((row) => row.id));
      const store = {
        businessExecutionAttempts: attempts.rows.map(mapExecutionAttempt),
        approvals: approvals.rows.map((row) => ({
          organizationId: context.organizationId,
          currentState: row.current_state
        })),
        runtimeSignals: {},
        alerts: alertRows.rows.map(mapAlert),
        alertEvents: eventRows.rows.map(mapAlertEvent),
        auditLogs: []
      };
      const result = operation(store);
      for (const alert of store.alerts) await upsertAlert(client, alert);
      for (const event of store.alertEvents) {
        if (!existingEventIds.has(event.id)) await insertAlertEvent(client, event);
      }
      return result;
    });
  }

  async runTransition(context, alertId, operation) {
    return this.withTransaction(context, {}, async (client) => {
      const values = context.platformScope
        ? [String(alertId || '')]
        : [String(alertId || ''), context.organizationId];
      const alertResult = await client.query(`
        SELECT * FROM operational_alerts
        WHERE id = $1
          ${context.platformScope ? '' : 'AND organization_id = $2'}
        FOR UPDATE
      `, values);
      const alert = alertResult.rows[0] ? mapAlert(alertResult.rows[0]) : null;
      if (alert && alert.organizationId !== context.organizationId) {
        throw codedError('ALERT_ACTOR_SCOPE_DENIED', 403);
      }
      const eventRows = alert
        ? await client.query(`
            SELECT * FROM operational_alert_events
            WHERE organization_id = $1 AND alert_id = $2
            ORDER BY created_at DESC, id DESC
          `, [alert.organizationId, alert.id])
        : { rows: [] };
      const existingEventIds = new Set(eventRows.rows.map((row) => row.id));
      const store = {
        organizations: [{ id: context.organizationId, status: 'active' }],
        users: await loadAlertUsers(client, context.organizationId),
        alerts: alert ? [alert] : [],
        alertEvents: eventRows.rows.map(mapAlertEvent),
        auditLogs: []
      };
      const result = operation(store);
      if (alert) await updateAlert(client, alert);
      for (const event of store.alertEvents) {
        if (!existingEventIds.has(event.id)) await insertAlertEvent(client, event);
      }
      for (const audit of store.auditLogs) await insertAudit(client, audit);
      return result;
    });
  }

  async withTransaction(context, options, operation) {
    const client = await this.pool.connect();
    try {
      await client.query(options.readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        context.organizationId
      ]);
      if (context.platformScope) {
        await client.query("SELECT set_config('app.system_scope', 'platform', true)");
      }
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

async function loadAlertUsers(client, organizationId) {
  const result = await client.query(`
    SELECT user_row.*, profile.legacy_role, profile.role_label, profile.metadata,
      ARRAY(
        SELECT DISTINCT role.name
        FROM rbac_user_roles assignment
        JOIN rbac_roles role ON role.id = assignment.role_id
        WHERE assignment.organization_id = user_row.organization_id
          AND assignment.user_id = user_row.id
        ORDER BY role.name
      ) AS roles,
      ARRAY(
        SELECT DISTINCT permission.code
        FROM rbac_user_roles assignment
        JOIN role_permissions grant_row ON grant_row.role_id = assignment.role_id
        JOIN permissions permission ON permission.id = grant_row.permission_id
        WHERE assignment.organization_id = user_row.organization_id
          AND assignment.user_id = user_row.id
        ORDER BY permission.code
      ) AS permissions
    FROM users user_row
    LEFT JOIN user_profiles profile ON profile.user_id = user_row.id
    WHERE user_row.organization_id = $1
      AND user_row.status <> 'disabled'
      AND user_row.deleted_at IS NULL
  `, [organizationId]);
  return result.rows.map(mapUser);
}

async function upsertAlert(client, alert) {
  await client.query(`
    INSERT INTO operational_alerts (
      id, organization_id, enterprise_id, rule_code, severity, status, summary,
      occurrence_count, first_seen_at, last_seen_at, acknowledged_by,
      acknowledged_at, closed_by, closed_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
    )
    ON CONFLICT (id) DO UPDATE SET
      status = EXCLUDED.status,
      summary = EXCLUDED.summary,
      occurrence_count = EXCLUDED.occurrence_count,
      last_seen_at = EXCLUDED.last_seen_at,
      acknowledged_by = EXCLUDED.acknowledged_by,
      acknowledged_at = EXCLUDED.acknowledged_at,
      closed_by = EXCLUDED.closed_by,
      closed_at = EXCLUDED.closed_at
  `, alertValues(alert));
}

async function updateAlert(client, alert) {
  const result = await client.query(`
    UPDATE operational_alerts SET
      status = $3,
      acknowledged_by = $4,
      acknowledged_at = $5,
      closed_by = $6,
      closed_at = $7
    WHERE id = $1 AND organization_id = $2
  `, [
    alert.id,
    alert.organizationId,
    alert.status,
    alert.acknowledgedBy || null,
    alert.acknowledgedAt || null,
    alert.closedBy || null,
    alert.closedAt || null
  ]);
  if (result.rowCount !== 1) throw codedError('ALERT_STATE_CONFLICT', 409);
}

async function insertAlertEvent(client, event) {
  await client.query(`
    INSERT INTO operational_alert_events (
      id, alert_id, organization_id, actor_user_id, action, details, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (id) DO NOTHING
  `, [
    event.id,
    event.alertId,
    event.organizationId,
    event.actorUserId,
    event.action,
    JSON.stringify(event.details || {}),
    event.createdAt
  ]);
}

async function insertAudit(client, audit) {
  await client.query(`
    INSERT INTO audit_logs (
      id, organization_id, enterprise_id, actor_user_id, session_id, action,
      resource_type, resource_id, result, ip_address, user_agent, request_id,
      details, created_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
    )
    ON CONFLICT (id) DO NOTHING
  `, [
    audit.id,
    audit.organizationId,
    audit.enterpriseId || null,
    audit.actorUserId || audit.actorId,
    audit.sessionId || null,
    audit.action,
    audit.resourceType || 'operational_alert',
    audit.resourceId || null,
    audit.result || 'success',
    audit.ipAddress || '',
    audit.userAgent || '',
    audit.requestId || '',
    typeof audit.detail === 'string'
      ? audit.detail
      : JSON.stringify(audit.detail || {}),
    audit.createdAt
  ]);
}

function alertValues(alert) {
  return [
    alert.id,
    alert.organizationId,
    alert.enterpriseId || null,
    alert.ruleCode,
    alert.severity,
    alert.status,
    alert.summary,
    Number(alert.occurrenceCount || 1),
    alert.firstSeenAt,
    alert.lastSeenAt,
    alert.acknowledgedBy || null,
    alert.acknowledgedAt || null,
    alert.closedBy || null,
    alert.closedAt || null
  ];
}

function mapAlert(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    ruleCode: row.rule_code,
    severity: row.severity,
    status: row.status,
    summary: row.summary,
    occurrenceCount: Number(row.occurrence_count || 1),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    acknowledgedBy: row.acknowledged_by,
    acknowledgedAt: row.acknowledged_at,
    closedBy: row.closed_by,
    closedAt: row.closed_at
  };
}

function mapAlertEvent(row) {
  return {
    id: row.id,
    alertId: row.alert_id,
    organizationId: row.organization_id,
    actorUserId: row.actor_user_id,
    action: row.action,
    details: parseObject(row.details),
    createdAt: row.created_at
  };
}

function mapExecutionAttempt(row) {
  return {
    organizationId: row.organization_id,
    status: row.status,
    externalApiCalled: Boolean(row.external_api_called),
    startedAt: row.started_at,
    finishedAt: row.finished_at
  };
}

function mapUser(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    tenantId: row.organization_id,
    username: row.username,
    name: row.display_name,
    status: row.status,
    role: row.legacy_role,
    roles: Array.isArray(row.roles) ? row.roles : [],
    permissions: Array.isArray(row.permissions) ? row.permissions : [],
    ...parseObject(row.metadata)
  };
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    return JSON.parse(value || '{}');
  } catch {
    return {};
  }
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
