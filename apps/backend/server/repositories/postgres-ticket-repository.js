const sortColumns = Object.freeze({
  createdAt: 'ticket.created_at',
  updatedAt: 'ticket.updated_at',
  status: 'ticket.status',
  priority: "COALESCE(profile.metadata::jsonb ->> 'priority', '')"
});

export class PostgresTicketRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async listTickets(context, options = {}) {
    const sortColumn = sortColumns[options.sortBy || 'createdAt'];
    if (!sortColumn) throw codedError('INVALID_SORT_FIELD');
    const direction = String(options.sortDirection || 'desc').toLowerCase();
    if (!['asc', 'desc'].includes(direction)) throw codedError('INVALID_SORT_DIRECTION');
    const page = boundedInteger(options.page, 1, 100000, 'PAGE');
    const pageSize = boundedInteger(options.pageSize, 1, 100, 'PAGE_SIZE');
    const offset = (page - 1) * pageSize;
    const roles = Array.isArray(context.roles) ? context.roles : [];
    const elevated = roles.some((role) => ['system_admin', 'organization_admin'].includes(role));
    const customer = roles.includes('enterprise_user');
    const scope = elevated
      ? 'TRUE'
      : customer
        ? 'profile.customer_user_id = $2'
        : `EXISTS (
            SELECT 1 FROM user_enterprise_access access
            WHERE access.organization_id = ticket.organization_id
              AND access.enterprise_id = ticket.enterprise_id
              AND access.user_id = $2
          )`;
    const values = elevated ? [context.organizationId] : [context.organizationId, context.actorId];
    const statusClause = options.status ? `AND ticket.status = $${values.push(String(options.status))}` : '';
    const commonWhere = `
      ticket.organization_id = $1
      AND ticket.deleted_at IS NULL
      AND ${scope}
      ${statusClause}
    `;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [context.organizationId]);
      const count = await client.query(`
        SELECT COUNT(*)::integer AS total
        FROM tickets ticket
        LEFT JOIN ticket_profiles profile ON profile.ticket_id = ticket.id
        WHERE ${commonWhere}
      `, values);
      const limitIndex = values.length + 1;
      const offsetIndex = values.length + 2;
      const rows = await client.query(`
        SELECT ticket.*, profile.customer_user_id, profile.assigned_to,
          profile.status_label, profile.version, profile.metadata
        FROM tickets ticket
        LEFT JOIN ticket_profiles profile ON profile.ticket_id = ticket.id
        WHERE ${commonWhere}
        ORDER BY ${sortColumn} ${direction.toUpperCase()}, ticket.id ${direction.toUpperCase()}
        LIMIT $${limitIndex} OFFSET $${offsetIndex}
      `, [...values, pageSize, offset]);
      await client.query('COMMIT');
      return {
        items: rows.rows.map(mapTicket),
        total: Number(count.rows[0]?.total || 0),
        page,
        pageSize
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async loadTicketMutationStore(organizationId, ticketId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      const ticketResult = await client.query(`
        SELECT ticket.*, profile.customer_user_id, profile.assigned_to,
          profile.status_label, profile.version, profile.metadata
        FROM tickets ticket
        LEFT JOIN ticket_profiles profile ON profile.ticket_id = ticket.id
        WHERE ticket.organization_id = $1 AND ticket.id = $2 AND ticket.deleted_at IS NULL
        FOR UPDATE OF ticket
      `, [organizationId, ticketId]);
      const ticket = ticketResult.rows[0] ? mapTicket(ticketResult.rows[0]) : null;
      if (!ticket) {
        await client.query('COMMIT');
        return { organizations: [], enterprises: [], users: [], userEnterpriseAccess: [], sessions: [], tickets: [], ticketEvents: [], auditLogs: [] };
      }
      const organizationResult = await client.query(
        'SELECT * FROM organizations WHERE id = $1 AND deleted_at IS NULL',
        [organizationId]
      );
      const enterpriseResult = await client.query(
        'SELECT * FROM enterprises WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL',
        [organizationId, ticket.enterpriseId]
      );
      const usersResult = await client.query(`
          SELECT u.*, p.legacy_role, p.role_label, p.company, p.enterprise_id, p.metadata,
            ARRAY(SELECT DISTINCT r.name FROM rbac_user_roles ur JOIN rbac_roles r ON r.id = ur.role_id
              WHERE ur.organization_id = u.organization_id AND ur.user_id = u.id ORDER BY r.name) AS roles,
            ARRAY(SELECT DISTINCT permission.code FROM rbac_user_roles ur
              JOIN role_permissions grant_row ON grant_row.role_id = ur.role_id
              JOIN permissions permission ON permission.id = grant_row.permission_id
              WHERE ur.organization_id = u.organization_id AND ur.user_id = u.id ORDER BY permission.code) AS permissions
          FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id
          WHERE u.organization_id = $1 AND u.deleted_at IS NULL
        `, [organizationId]);
      const accessResult = await client.query(
        'SELECT * FROM user_enterprise_access WHERE organization_id = $1 AND enterprise_id = $2',
        [organizationId, ticket.enterpriseId]
      );
      const conversationResult = ticket.sessionId
        ? await client.query(`
              SELECT conversation.*, profile.customer_user_id, profile.customer_snapshot,
                profile.current_intent, profile.workflow_state, profile.metadata
              FROM conversations conversation
              LEFT JOIN conversation_profiles profile ON profile.conversation_id = conversation.id
              WHERE conversation.organization_id = $1 AND conversation.id = $2
            `, [organizationId, ticket.sessionId])
        : { rows: [] };
      const messagesResult = ticket.sessionId
        ? await client.query(`
              SELECT message.*, metadata.metadata
              FROM messages message LEFT JOIN message_metadata metadata ON metadata.message_id = message.id
              WHERE message.organization_id = $1 AND message.conversation_id = $2
              ORDER BY message.created_at ASC, message.id ASC
            `, [organizationId, ticket.sessionId])
        : { rows: [] };
      await client.query('COMMIT');
      const conversation = conversationResult.rows[0]
        ? mapConversation(conversationResult.rows[0], messagesResult.rows)
        : null;
      return {
        organizations: organizationResult.rows.map(mapOrganization),
        enterprises: enterpriseResult.rows.map(mapEnterprise),
        users: usersResult.rows.map(mapUser),
        userEnterpriseAccess: accessResult.rows.map(mapAccess),
        sessions: conversation ? [conversation] : [],
        tickets: [ticket],
        ticketEvents: [],
        auditLogs: []
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async persistTicketMutation({ organizationId, expectedVersion, ticket, conversation, existingMessageIds = [], ticketEvents = [], auditRows = [] }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      const profileResult = await client.query(`
        UPDATE ticket_profiles
        SET assigned_to = $4, status_label = $5, version = $6, metadata = $7
        WHERE ticket_id = $1 AND organization_id = $2 AND version = $3
      `, [ticket.id, organizationId, expectedVersion, ticket.assignedTo || null, ticket.statusLabel || '', ticket.version, JSON.stringify(ticketMetadata(ticket))]);
      if (profileResult.rowCount !== 1) throw codedError('STORE_VERSION_CONFLICT', 409);
      await client.query(`
        UPDATE tickets SET status = $3, updated_at = $4
        WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
      `, [ticket.id, organizationId, ticket.status, ticket.updatedAt]);
      if (conversation) {
        await client.query(`
          UPDATE conversations SET updated_at = $3
          WHERE id = $1 AND organization_id = $2
        `, [conversation.id, organizationId, conversation.updatedAt]);
        await client.query(`
          UPDATE conversation_profiles SET workflow_state = $3
          WHERE conversation_id = $1 AND organization_id = $2
        `, [conversation.id, organizationId, conversation.workflowState || '']);
        const existing = new Set(existingMessageIds);
        for (const message of conversation.messages || []) {
          if (existing.has(message.id)) continue;
          await client.query(`
            INSERT INTO messages (
              id, organization_id, enterprise_id, conversation_id, created_by, role, content, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          `, [message.id, organizationId, conversation.enterpriseId, conversation.id, message.actorUserId || conversation.customerUserId, message.role, message.content, message.createdAt]);
          await client.query(`
            INSERT INTO message_metadata (message_id, organization_id, enterprise_id, metadata)
            VALUES ($1, $2, $3, $4) ON CONFLICT (message_id) DO NOTHING
          `, [message.id, organizationId, conversation.enterpriseId, JSON.stringify(messageMetadata(message))]);
        }
      }
      for (const event of ticketEvents) {
        await client.query(`
          INSERT INTO ticket_events (
            id, organization_id, enterprise_id, ticket_id, actor_user_id, event_type, details, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING
        `, [event.id, organizationId, event.enterpriseId, event.ticketId, event.actorUserId, event.eventType, JSON.stringify(event.details || {}), event.createdAt]);
      }
      for (const audit of auditRows) await insertAudit(client, audit);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function mapTicket(row) {
  return {
    id: row.id,
    tenantId: row.organization_id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    sessionId: row.conversation_id,
    customerUserId: row.customer_user_id,
    createdBy: row.created_by,
    assignedTo: row.assigned_to,
    type: row.type,
    status: row.status,
    statusLabel: row.status_label,
    reason: row.reason,
    version: Number(row.version || 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...parseObject(row.metadata)
  };
}

function boundedInteger(value, minimum, maximum, field) {
  const number = Number(value ?? (field === 'PAGE' ? 1 : 50));
  if (!Number.isInteger(number) || number < minimum || number > maximum) throw codedError(`INVALID_${field}`);
  return number;
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try { return JSON.parse(value || '{}'); } catch { return {}; }
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  if (arguments.length > 1) error.httpStatus = arguments[1];
  return error;
}

function mapOrganization(row) { return { id: row.id, name: row.name, status: row.status, deletedAt: row.deleted_at }; }
function mapEnterprise(row) { return { id: row.id, organizationId: row.organization_id, name: row.name, status: row.status, deletedAt: row.deleted_at }; }
function mapUser(row) {
  return { id: row.id, organizationId: row.organization_id, tenantId: row.organization_id, username: row.username, name: row.display_name, status: row.status, role: row.legacy_role, roleLabel: row.role_label, enterpriseId: row.enterprise_id || undefined, roles: Array.isArray(row.roles) ? row.roles : [], permissions: Array.isArray(row.permissions) ? row.permissions : [], ...parseObject(row.metadata) };
}
function mapAccess(row) { return { id: row.id, organizationId: row.organization_id, userId: row.user_id, enterpriseId: row.enterprise_id, accessLevel: row.access_level, createdAt: row.created_at, createdBy: row.created_by }; }
function mapConversation(row, messageRows) {
  return {
    id: row.id, organizationId: row.organization_id, tenantId: row.organization_id, enterpriseId: row.enterprise_id,
    customerUserId: row.customer_user_id || row.created_by, customer: parseObject(row.customer_snapshot),
    currentIntent: row.current_intent || 'idle', workflowState: row.workflow_state || '', status: row.status,
    createdAt: row.created_at, updatedAt: row.updated_at, ...parseObject(row.metadata),
    messages: messageRows.map((message) => ({ id: message.id, role: message.role, content: message.content, createdAt: message.created_at, ...parseObject(message.metadata) }))
  };
}
function ticketMetadata(ticket) {
  const excluded = new Set(['id','tenantId','organizationId','enterpriseId','sessionId','createdBy','customerUserId','assignedTo','type','status','statusLabel','reason','version','createdAt','updatedAt','deletedAt']);
  return Object.fromEntries(Object.entries(ticket).filter(([key]) => !excluded.has(key)));
}
function messageMetadata(message) {
  const { id, role, content, createdAt, ...metadata } = message;
  return metadata;
}
async function insertAudit(client, audit) {
  await client.query(`
    INSERT INTO audit_logs (id, organization_id, enterprise_id, actor_user_id, session_id, action, resource_type, resource_id, result, ip_address, user_agent, request_id, details, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (id) DO NOTHING
  `, [audit.id, audit.organizationId, audit.enterpriseId || null, audit.actorUserId || audit.actorId, audit.sessionId || null, audit.action, audit.resourceType || 'ticket', audit.resourceId || null, audit.result || 'success', audit.ipAddress || '', audit.userAgent || '', audit.requestId || '', typeof audit.detail === 'string' ? audit.detail : JSON.stringify(audit.detail || {}), audit.createdAt]);
}
