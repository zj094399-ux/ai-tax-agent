export class PostgresAttachmentRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async create(attachment) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [attachment.organizationId]);
      const result = await client.query(`
        INSERT INTO chat_attachments (
          id, organization_id, enterprise_id, conversation_id, uploaded_by,
          file_name, mime_type, size_bytes, content_sha256, storage_key,
          processing_status, created_at, updated_at
        )
        SELECT $1, $2, $3, conversation.id, $5, $6, $7, $8, $9, $10, 'stored', $11, $11
        FROM conversations conversation
        WHERE conversation.id = $4
          AND conversation.organization_id = $2
          AND conversation.enterprise_id = $3
          AND EXISTS (
            SELECT 1 FROM user_enterprise_access access
            WHERE access.organization_id = $2
              AND access.enterprise_id = $3
              AND access.user_id = $5
          )
      `, [
        attachment.id, attachment.organizationId, attachment.enterpriseId,
        attachment.conversationId, attachment.uploadedBy, attachment.name,
        attachment.mimeType, attachment.size, attachment.contentSha256,
        attachment.storageKey, attachment.createdAt
      ]);
      if (result.rowCount !== 1) throw codedError('ATTACHMENT_SCOPE_INVALID', 403);
      await client.query('COMMIT');
      return attachment;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async updateProcessingStatus({ organizationId, attachmentId, status, updatedAt }) {
    const allowed = new Set(['stored', 'processing', 'processed', 'failed']);
    if (!allowed.has(status)) throw codedError('ATTACHMENT_STATUS_INVALID', 400);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      const result = await client.query(`
        UPDATE chat_attachments SET processing_status = $3, updated_at = $4
        WHERE id = $1 AND organization_id = $2
      `, [attachmentId, organizationId, status, updatedAt]);
      if (result.rowCount !== 1) throw codedError('ATTACHMENT_NOT_FOUND', 404);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async findAuthorized({ organizationId, actorId, roles = [], attachmentId }) {
    const normalizedRoles = Array.isArray(roles) ? roles : [];
    const elevated = normalizedRoles.some((role) =>
      ['system_admin', 'organization_owner', 'organization_admin'].includes(role));
    const customer = normalizedRoles.includes('enterprise_user');
    const values = [organizationId, attachmentId];
    const authorization = elevated
      ? 'TRUE'
      : customer
        ? `COALESCE(profile.customer_user_id, conversation.created_by) = $${values.push(actorId)}`
        : `EXISTS (
            SELECT 1 FROM user_enterprise_access access
            WHERE access.organization_id = attachment.organization_id
              AND access.enterprise_id = attachment.enterprise_id
              AND access.user_id = $${values.push(actorId)}
          )`;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      const result = await client.query(`
        SELECT attachment.*,
          attachment_audit.details AS audit_details
        FROM chat_attachments attachment
        JOIN conversations conversation
          ON conversation.id = attachment.conversation_id
          AND conversation.organization_id = attachment.organization_id
          AND conversation.enterprise_id = attachment.enterprise_id
        LEFT JOIN conversation_profiles profile
          ON profile.conversation_id = conversation.id
        LEFT JOIN LATERAL (
          SELECT audit.details
          FROM audit_logs audit
          WHERE audit.organization_id = attachment.organization_id
            AND audit.enterprise_id = attachment.enterprise_id
            AND audit.session_id = attachment.conversation_id
            AND audit.actor_user_id = attachment.uploaded_by
            AND audit.resource_type = 'attachment'
            AND audit.resource_id = attachment.id
            AND audit.action = 'attachment:uploaded'
            AND audit.result = 'success'
          ORDER BY audit.created_at DESC, audit.id DESC
          LIMIT 1
        ) attachment_audit ON TRUE
        WHERE attachment.organization_id = $1
          AND attachment.id = $2
          AND ${authorization}
        LIMIT 1
      `, values);
      await client.query('COMMIT');
      return result.rows[0] ? mapAttachment(result.rows[0]) : null;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async findCommitCandidate({
    organizationId,
    enterpriseId,
    conversationId,
    uploadedBy,
    attachmentId
  }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      const result = await client.query(`
        SELECT attachment.*,
          attachment_audit.details AS audit_details
        FROM chat_attachments attachment
        LEFT JOIN LATERAL (
          SELECT audit.details
          FROM audit_logs audit
          WHERE audit.organization_id = attachment.organization_id
            AND audit.enterprise_id = attachment.enterprise_id
            AND audit.session_id = attachment.conversation_id
            AND audit.actor_user_id = attachment.uploaded_by
            AND audit.resource_type = 'attachment'
            AND audit.resource_id = attachment.id
            AND audit.action = 'attachment:uploaded'
            AND audit.result = 'success'
          ORDER BY audit.created_at DESC, audit.id DESC
          LIMIT 1
        ) attachment_audit ON TRUE
        WHERE attachment.organization_id = $1
          AND attachment.id = $2
          AND attachment.enterprise_id = $3
          AND attachment.conversation_id = $4
          AND attachment.uploaded_by = $5
        LIMIT 1
      `, [
        organizationId,
        attachmentId,
        enterpriseId,
        conversationId,
        uploadedBy
      ]);
      await client.query('COMMIT');
      return result.rows[0] ? mapAttachment(result.rows[0]) : null;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async appendAudit(audit) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        audit.organizationId
      ]);
      await client.query(`
        INSERT INTO audit_logs (
          id, organization_id, enterprise_id, actor_user_id, session_id,
          action, resource_type, resource_id, result, ip_address, user_agent,
          request_id, details, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, '', '', $10, $11, $12
        ) ON CONFLICT (id) DO NOTHING
      `, [
        audit.id,
        audit.organizationId,
        audit.enterpriseId || null,
        audit.actorUserId,
        audit.sessionId || null,
        audit.action,
        audit.resourceType,
        audit.resourceId || null,
        audit.result || 'success',
        audit.requestId || '',
        JSON.stringify(audit.details || {}),
        audit.createdAt
      ]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function mapAttachment(row) {
  const auditDetails = parseAuditDetails(row.audit_details);
  return {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    conversationId: row.conversation_id,
    uploadedBy: row.uploaded_by,
    name: row.file_name,
    mimeType: row.mime_type,
    size: Number(row.size_bytes || 0),
    contentSha256: row.content_sha256,
    storageKey: row.storage_key,
    storageVersionId: mapStorageVersionId(auditDetails.storageVersionId),
    processingStatus: row.processing_status,
    purpose: ['customer_material', 'execution_receipt'].includes(auditDetails.purpose)
      ? auditDetails.purpose
      : 'customer_material',
    taskId: String(auditDetails.taskId || '').slice(0, 160) || null,
    securityScan: mapSecurityScanEvidence(auditDetails.securityScan),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapStorageVersionId(value) {
  const normalized = String(value || '').trim();
  return normalized
    && normalized.length <= 1024
    && !hasDisallowedVersionCharacter(normalized)
    && /^[A-Za-z0-9._=:+/-]+$/.test(normalized)
    ? normalized
    : null;
}

function hasDisallowedVersionCharacter(value) {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint <= 0x1f || codePoint === 0x7f || character.trim() === '';
  });
}

function mapSecurityScanEvidence(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const contentSha256 = String(value.contentSha256 || '').trim().toLowerCase();
  if (value.verdict !== 'clean' || !/^[a-f0-9]{64}$/.test(contentSha256)) return null;
  return {
    provider: String(value.provider || '').slice(0, 64),
    verdict: 'clean',
    contentSha256,
    scannedBytes: Number(value.scannedBytes || 0),
    engineVersion: String(value.engineVersion || '').slice(0, 80),
    signatureVersion: String(value.signatureVersion || '').slice(0, 80),
    ruleVersion: String(value.ruleVersion || '').slice(0, 80) || null,
    attemptCount: Number(value.attemptCount || 1),
    scannedAt: String(value.scannedAt || '').slice(0, 40)
  };
}

function parseAuditDetails(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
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
