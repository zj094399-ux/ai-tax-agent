export class PostgresConversationRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async getConversation(context, conversationId) {
    const roles = Array.isArray(context.roles) ? context.roles : [];
    const elevated = roles.some((role) => ['system_admin', 'organization_admin'].includes(role));
    const customer = roles.includes('enterprise_user');
    const values = elevated
      ? [context.organizationId, conversationId]
      : [context.organizationId, conversationId, context.actorId];
    const scope = elevated
      ? 'TRUE'
      : customer
        ? 'profile.customer_user_id = $3'
        : `EXISTS (
            SELECT 1 FROM user_enterprise_access access
            WHERE access.organization_id = conversation.organization_id
              AND access.enterprise_id = conversation.enterprise_id
              AND access.user_id = $3
          )`;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [context.organizationId]);
      const result = await client.query(`
        SELECT conversation.*, profile.customer_user_id, profile.customer_snapshot,
          profile.current_intent, profile.workflow_state, profile.metadata
        FROM conversations conversation
        LEFT JOIN conversation_profiles profile ON profile.conversation_id = conversation.id
        WHERE conversation.organization_id = $1 AND conversation.id = $2 AND ${scope}
        LIMIT 1
      `, values);
      if (!result.rows[0]) {
        await client.query('COMMIT');
        return null;
      }
      const messages = await client.query(`
        SELECT message.*, message_metadata.metadata
        FROM messages message
        LEFT JOIN message_metadata ON message_metadata.message_id = message.id
        WHERE message.organization_id = $1 AND message.conversation_id = $2
        ORDER BY message.created_at ASC, message.id ASC
      `, [context.organizationId, conversationId]);
      await client.query('COMMIT');
      return mapConversation(result.rows[0], messages.rows);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function mapConversation(row, messages) {
  return {
    id: row.id,
    tenantId: row.organization_id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    customerUserId: row.customer_user_id || row.created_by,
    customer: parseObject(row.customer_snapshot),
    currentIntent: row.current_intent || 'idle',
    workflowState: row.workflow_state || '',
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...parseObject(row.metadata),
    messages: messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      createdAt: message.created_at,
      ...parseObject(message.metadata)
    }))
  };
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try { return JSON.parse(value || '{}'); } catch { return {}; }
}
