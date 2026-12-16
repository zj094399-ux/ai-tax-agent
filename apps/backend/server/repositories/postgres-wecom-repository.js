import crypto from 'node:crypto';

export class PostgresWecomRepository {
  constructor(pool) { this.pool = pool; }

  async createConnection(input) {
    return this.write(input.organizationId, async (client) => {
      const now = new Date().toISOString();
      const row = (await client.query(`
        INSERT INTO external_channel_connections (
          id,organization_id,platform,name,external_organization_id_hash,
          connection_mode,credential_ref,verified_capabilities,status,version,
          created_by,created_at,updated_by,updated_at
        ) VALUES ($1,$2,'wecom',$3,$4,$5,$6,$7,$8,1,$9,$10,$9,$10)
        RETURNING *
      `, [input.id, input.organizationId, input.name, input.externalOrganizationIdHash,
        input.connectionMode, input.credentialRef, JSON.stringify(input.verifiedCapabilities || []),
        input.status, input.actorUserId, now])).rows[0];
      await audit(client, input, 'wecom_connection:created', input.id, { mode: input.connectionMode, status: input.status }, now);
      return mapConnection(row);
    });
  }

  async getConnection({ organizationId, connectionId }) {
    return this.read(organizationId, async (client) => {
      const row = (await client.query('SELECT * FROM external_channel_connections WHERE organization_id=$1 AND id=$2', [organizationId, connectionId])).rows[0];
      return row ? mapConnection(row) : null;
    });
  }

  async getCallbackConnection({ connectionId }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.system_scope','auth',true)");
      const row = (await client.query('SELECT * FROM external_channel_connections WHERE id=$1 AND platform=\'wecom\'', [connectionId])).rows[0];
      await client.query('COMMIT');
      return row ? mapConnection(row) : null;
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async resolveRoute({ organizationId, connectionId, externalChannelType, externalChannelIdHash }) {
    return this.write(organizationId, async (client) => {
      const route = (await client.query(`
        SELECT route.*,connection.status AS connection_status,enterprise.status AS enterprise_status,
          customer.status AS customer_status
        FROM external_channel_routes route
        JOIN external_channel_connections connection ON connection.organization_id=route.organization_id AND connection.id=route.connection_id
        JOIN enterprises enterprise ON enterprise.organization_id=route.organization_id AND enterprise.id=route.enterprise_id
        JOIN users customer ON customer.organization_id=route.organization_id AND customer.id=route.customer_user_id
        WHERE route.organization_id=$1 AND route.connection_id=$2
          AND route.external_channel_type=$3 AND route.external_channel_id_hash=$4
        FOR UPDATE OF route
      `, [organizationId, connectionId, externalChannelType, externalChannelIdHash])).rows[0];
      if (!route || route.connection_status !== 'enabled' || route.status !== 'active'
        || route.enterprise_status !== 'active' || route.customer_status !== 'active') return null;
      let sessionId = route.session_id;
      if (!sessionId) {
        const existing = (await client.query(`
          SELECT conversation.id FROM conversations conversation
          LEFT JOIN conversation_profiles profile ON profile.conversation_id=conversation.id
          WHERE conversation.organization_id=$1 AND conversation.enterprise_id=$2
            AND COALESCE(profile.customer_user_id,conversation.created_by)=$3
            AND conversation.status='active'
          ORDER BY conversation.created_at ASC LIMIT 1
        `, [organizationId, route.enterprise_id, route.customer_user_id])).rows[0];
        sessionId = existing?.id || `conversation_wecom_${crypto.randomUUID()}`;
        if (!existing) {
          const now = new Date().toISOString();
          await client.query(`INSERT INTO conversations (id,organization_id,enterprise_id,created_by,status,created_at,updated_at)
            VALUES ($1,$2,$3,$4,'active',$5,$5)`, [sessionId, organizationId, route.enterprise_id, route.customer_user_id, now]);
          await client.query(`INSERT INTO conversation_profiles (conversation_id,organization_id,customer_user_id,customer_snapshot,current_intent,workflow_state,metadata)
            VALUES ($1,$2,$3,'{}','idle','等待客户输入','{}')`, [sessionId, organizationId, route.customer_user_id]);
        }
        await client.query(`UPDATE external_channel_routes SET session_id=$3,version=version+1,updated_at=$4 WHERE organization_id=$1 AND id=$2`, [organizationId, route.id, sessionId, new Date().toISOString()]);
      }
      return { ...mapRoute(route), sessionId };
    });
  }

  async listConnections({ organizationId }) {
    return this.read(organizationId, async (client) => (await client.query(`
      SELECT * FROM external_channel_connections WHERE organization_id=$1 ORDER BY created_at DESC
    `, [organizationId])).rows.map(mapConnection));
  }

  async assertEnterpriseCustomer({ organizationId, enterpriseId, customerUserId }) {
    return this.read(organizationId, async (client) => Boolean((await client.query(`
      SELECT 1 FROM enterprises enterprise
      JOIN user_enterprise_access access ON access.organization_id=enterprise.organization_id AND access.enterprise_id=enterprise.id
      JOIN users customer ON customer.organization_id=access.organization_id AND customer.id=access.user_id
      JOIN user_profiles profile ON profile.organization_id=customer.organization_id AND profile.user_id=customer.id
      WHERE enterprise.organization_id=$1 AND enterprise.id=$2 AND customer.id=$3
        AND enterprise.status='active' AND enterprise.deleted_at IS NULL
        AND customer.status='active' AND customer.deleted_at IS NULL AND profile.legacy_role='customer'
    `, [organizationId, enterpriseId, customerUserId])).rows[0]));
  }

  async upsertRoute(input) {
    return this.write(input.organizationId, async (client) => {
      const now = new Date().toISOString();
      const row = (await client.query(`
        INSERT INTO external_channel_routes (
          id,organization_id,connection_id,enterprise_id,customer_user_id,
          external_channel_type,external_channel_id_hash,external_channel_id_ref,
          session_id,status,version,created_by,created_at,updated_by,updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9,1,$10,$11,$10,$11)
        ON CONFLICT (organization_id,connection_id,external_channel_type,external_channel_id_hash)
        DO UPDATE SET enterprise_id=EXCLUDED.enterprise_id,customer_user_id=EXCLUDED.customer_user_id,
          session_id=NULL,status='paused',version=external_channel_routes.version+1,
          updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at
        RETURNING *
      `, [input.id, input.organizationId, input.connectionId, input.enterpriseId,
        input.customerUserId, input.externalChannelType, input.externalChannelIdHash,
        input.externalChannelIdRef, input.status, input.actorUserId, now])).rows[0];
      await audit(client, input, 'wecom_route:upserted', row.id, { connectionId: input.connectionId, enterpriseId: input.enterpriseId, status: row.status }, now);
      return mapRoute(row);
    });
  }

  async updateConnectionStatus(input) {
    return this.write(input.organizationId, async (client) => {
      const row = (await client.query(`
        UPDATE external_channel_connections
        SET status=$3,last_verified_at=$4,connected_at=CASE WHEN $3='connected' THEN COALESCE(connected_at,$4) ELSE connected_at END,
          version=version+1,updated_by=$5,updated_at=$4
        WHERE organization_id=$1 AND id=$2 RETURNING *
      `, [input.organizationId, input.connectionId, input.status, input.verifiedAt, input.actorUserId])).rows[0];
      if (!row) throw coded('WECOM_CONNECTION_NOT_FOUND', 404);
      await audit(client, input, 'wecom_connection:tested', row.id, { status: input.status, failureCode: input.failureCode || '' }, input.verifiedAt);
      return mapConnection(row);
    });
  }

  async read(organizationId, operation) { return this.transaction(organizationId, operation, true); }
  async write(organizationId, operation) { return this.transaction(organizationId, operation, false); }
  async transaction(organizationId, operation, readOnly) {
    const client = await this.pool.connect();
    try {
      await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [organizationId]);
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }
}

async function audit(client, input, action, resourceId, details, createdAt) {
  await client.query(`INSERT INTO audit_logs (id,organization_id,actor_user_id,action,resource_type,resource_id,result,request_id,details,created_at)
    VALUES ($1,$2,$3,$4,'wecom',$5,'success',$6,$7,$8)`, [
    `audit_${crypto.randomUUID()}`, input.organizationId, input.actorUserId, action, resourceId,
    input.requestId || '', JSON.stringify(details), createdAt
  ]);
}
function mapConnection(row) { return { id: row.id, organizationId: row.organization_id, platform: row.platform, name: row.name, externalOrganizationIdHash: row.external_organization_id_hash, connectionMode: row.connection_mode, credentialRef: row.credential_ref, verifiedCapabilities: parse(row.verified_capabilities, []), status: row.status, connectedAt: row.connected_at, lastVerifiedAt: row.last_verified_at, version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at }; }
function mapRoute(row) { return { id: row.id, organizationId: row.organization_id, connectionId: row.connection_id, enterpriseId: row.enterprise_id, customerUserId: row.customer_user_id, externalChannelType: row.external_channel_type, externalChannelIdHash: row.external_channel_id_hash, externalChannelIdRef: row.external_channel_id_ref, sessionId: row.session_id || null, status: row.status, version: Number(row.version), createdAt: row.created_at, updatedAt: row.updated_at }; }
function parse(value, fallback) { try { return JSON.parse(value); } catch { return fallback; } }
function coded(code, httpStatus) { return Object.assign(new Error(code), { code, httpStatus }); }
