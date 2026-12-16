import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PostgresAttachmentRepository } from './repositories/postgres-attachment-repository.js';
import {
  createPostgresPool,
  getPostgresConfig,
  hasPostgresConnectionConfig
} from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';

test('attachment repository inserts one scoped metadata row', async () => {
  const queries = [];
  const repository = new PostgresAttachmentRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: /INSERT INTO chat_attachments/.test(text) ? 1 : 0, rows: [] };
  }));

  await repository.create({
    id: 'attachment_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', conversationId: 'conversation_a',
    uploadedBy: 'customer_a', name: 'invoice.pdf', mimeType: 'application/pdf', size: 100,
    contentSha256: 'hash', storageKey: 'org_a/enterprise_a/attachment_a.pdf', createdAt: '2026-07-12T00:00:00.000Z'
  });

  const sql = queries.map((query) => query.text).join('\n');
  assert.match(sql, /INSERT INTO chat_attachments/);
  assert.doesNotMatch(sql, /DELETE FROM/);
  assert.doesNotMatch(sql, /pg_advisory/);
});

test('attachment repository rejects conversation scope mismatch', async () => {
  const repository = new PostgresAttachmentRepository(fakePool(async (text) => ({
    rowCount: /INSERT INTO chat_attachments/.test(text) ? 0 : undefined,
    rows: []
  })));

  await assert.rejects(() => repository.create({
    id: 'attachment_a', organizationId: 'org_a', enterpriseId: 'enterprise_a', conversationId: 'conversation_b',
    uploadedBy: 'customer_a', name: 'invoice.pdf', mimeType: 'application/pdf', size: 100,
    contentSha256: 'hash', storageKey: 'key', createdAt: '2026-07-12T00:00:00.000Z'
  }), (error) => error.code === 'ATTACHMENT_SCOPE_INVALID');
});

test('attachment processing status update sets the tenant scope inside one transaction', async () => {
  const queries = [];
  let released = false;
  const repository = new PostgresAttachmentRepository({
    async connect() {
      return {
        async query(text, values) {
          queries.push({ text, values });
          return { rowCount: /UPDATE chat_attachments/.test(text) ? 1 : 0, rows: [] };
        },
        release() {
          released = true;
        }
      };
    }
  });

  await repository.updateProcessingStatus({
    organizationId: 'org_a',
    attachmentId: 'attachment_a',
    status: 'processing',
    updatedAt: '2026-07-29T00:00:00.000Z'
  });

  assert.deepEqual(queries.map((query) => query.text.trim()), [
    'BEGIN',
    "SELECT set_config('app.tenant_id', $1, true)",
    'UPDATE chat_attachments SET processing_status = $3, updated_at = $4\n        WHERE id = $1 AND organization_id = $2',
    'COMMIT'
  ]);
  assert.equal(released, true);
});

test('attachment repository persists a tenant-scoped immutable access audit', async () => {
  const queries = [];
  const repository = new PostgresAttachmentRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));

  await repository.appendAudit({
    id: 'audit_attachment_access_a',
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    actorUserId: 'reviewer_a',
    sessionId: 'auth_session_a',
    action: 'attachment:content_downloaded',
    resourceType: 'attachment',
    resourceId: 'attachment_a',
    result: 'success',
    requestId: 'request_a',
    details: {
      purpose: 'execution_receipt',
      taskId: 'task_a',
      conversationId: 'session_t80_receipt_a'
    },
    createdAt: '2026-08-01T00:00:00.000Z'
  });

  const sql = queries.map((query) => query.text).join('\n');
  assert.match(sql, /set_config\('app\.tenant_id'/);
  assert.match(sql, /INSERT INTO audit_logs/);
  const insert = queries.find((query) => /INSERT INTO audit_logs/.test(query.text));
  assert.equal(insert.values[1], 'org_a');
  assert.equal(insert.values[3], 'reviewer_a');
  assert.equal(insert.values[5], 'attachment:content_downloaded');
  assert.match(insert.values[10], /"taskId":"task_a"/);
});

test('attachment repository authorizes a customer only through the owned conversation', async () => {
  const queries = [];
  const repository = new PostgresAttachmentRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM chat_attachments attachment/.test(text)) {
      return {
        rowCount: 1,
        rows: [{
          id: 'attachment_a',
          organization_id: 'org_a',
          enterprise_id: 'enterprise_a',
          conversation_id: 'conversation_a',
          uploaded_by: 'customer_a',
          file_name: 'invoice.pdf',
          mime_type: 'application/pdf',
          size_bytes: 100,
          content_sha256: 'hash',
          storage_key: 'org_a/enterprise_a/attachment_a.pdf',
          processing_status: 'processed',
          audit_details: JSON.stringify({
            purpose: 'execution_receipt',
            taskId: 'task_receipt_a',
            storageVersionId: 'cos-version-1',
            securityScan: {
              provider: 'fixture_scanner',
              verdict: 'clean',
              contentSha256: 'a'.repeat(64),
              scannedBytes: 100,
              engineVersion: 'fixture-1.0',
              signatureVersion: 'signatures-20260729',
              attemptCount: 1,
              scannedAt: '2026-07-29T00:00:00.000Z'
            }
          }),
          created_at: '2026-07-12T00:00:00.000Z',
          updated_at: '2026-07-12T00:00:00.000Z'
        }]
      };
    }
    return { rowCount: 0, rows: [] };
  }));

  const result = await repository.findAuthorized({
    organizationId: 'org_a',
    actorId: 'customer_a',
    roles: ['enterprise_user'],
    attachmentId: 'attachment_a'
  });

  assert.equal(result.id, 'attachment_a');
  assert.equal(result.purpose, 'execution_receipt');
  assert.equal(result.taskId, 'task_receipt_a');
  assert.equal(result.storageVersionId, 'cos-version-1');
  assert.equal(result.securityScan.verdict, 'clean');
  assert.equal(result.securityScan.scannedBytes, 100);
  assert.equal(result.securityScan.contentSha256, 'a'.repeat(64));
  const sql = queries.map((query) => query.text).join('\n');
  assert.match(sql, /COALESCE\(profile\.customer_user_id, conversation\.created_by\) = \$3/);
  assert.match(sql, /attachment\.organization_id = \$1/);
  assert.match(sql, /attachment\.id = \$2/);
  assert.match(sql, /attachment:uploaded/);
});

test('customer cannot access an unreviewed T80 receipt in an operator-owned synthetic conversation', async () => {
  const queries = [];
  const syntheticRow = {
    id: 'attachment_t80_unreviewed',
    organization_id: 'org_a',
    enterprise_id: 'enterprise_a',
    conversation_id: 'session_t80_receipt_fictional',
    uploaded_by: 'operator_t80',
    file_name: 'receipt.pdf',
    mime_type: 'application/pdf',
    size_bytes: 100,
    content_sha256: 'hash',
    storage_key: 'org_a/enterprise_a/attachment_t80_unreviewed.pdf',
    processing_status: 'processed',
    audit_details: JSON.stringify({
      purpose: 'execution_receipt',
      taskId: 'task_t80_unreviewed'
    }),
    created_at: '2026-07-30T00:00:00.000Z',
    updated_at: '2026-07-30T00:00:00.000Z'
  };
  const repository = new PostgresAttachmentRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM chat_attachments attachment/.test(text) && values[2] === 'operator_t80') {
      return { rowCount: 1, rows: [syntheticRow] };
    }
    return { rowCount: 0, rows: [] };
  }));

  const customerResult = await repository.findAuthorized({
    organizationId: 'org_a',
    actorId: 'customer_a',
    roles: ['enterprise_user'],
    attachmentId: syntheticRow.id
  });
  const operatorResult = await repository.findAuthorized({
    organizationId: 'org_a',
    actorId: 'operator_t80',
    roles: ['accounting_operator'],
    attachmentId: syntheticRow.id
  });

  assert.equal(customerResult, null);
  assert.equal(operatorResult.id, syntheticRow.id);
  const customerQuery = queries.find((query) => query.values?.[2] === 'customer_a');
  assert.match(
    customerQuery.text,
    /COALESCE\(profile\.customer_user_id, conversation\.created_by\) = \$3/
  );
});

test('attachment repository treats malformed historical audit details as untrusted defaults', async () => {
  const repository = new PostgresAttachmentRepository(fakePool(async (text) => {
    if (/FROM chat_attachments attachment/.test(text)) {
      return {
        rowCount: 1,
        rows: [{
          id: 'attachment_malformed_audit',
          organization_id: 'org_a',
          enterprise_id: 'enterprise_a',
          conversation_id: 'conversation_a',
          uploaded_by: 'customer_a',
          file_name: 'invoice.pdf',
          mime_type: 'application/pdf',
          size_bytes: 100,
          content_sha256: 'hash',
          storage_key: 'org_a/enterprise_a/attachment_malformed_audit.pdf',
          processing_status: 'processed',
          audit_details: '{malformed',
          created_at: '2026-07-12T00:00:00.000Z',
          updated_at: '2026-07-12T00:00:00.000Z'
        }]
      };
    }
    return { rowCount: 0, rows: [] };
  }));

  const result = await repository.findAuthorized({
    organizationId: 'org_a',
    actorId: 'customer_a',
    roles: ['enterprise_user'],
    attachmentId: 'attachment_malformed_audit'
  });

  assert.equal(result.purpose, 'customer_material');
  assert.equal(result.taskId, null);
  assert.equal(result.storageVersionId, null);
  assert.equal(result.securityScan, null);
});

test('attachment repository rejects cross-enterprise access without a scoped grant', async () => {
  const repository = new PostgresAttachmentRepository(fakePool(async (text) => {
    if (/FROM chat_attachments attachment/.test(text)) return { rowCount: 0, rows: [] };
    return { rowCount: 0, rows: [] };
  }));

  const result = await repository.findAuthorized({
    organizationId: 'org_a',
    actorId: 'operator_without_access',
    roles: ['finance_operator'],
    attachmentId: 'attachment_enterprise_b'
  });

  assert.equal(result, null);
});

test('attachment commit reconciliation uses an exact tenant scope without interactive role grants', async () => {
  const queries = [];
  const repository = new PostgresAttachmentRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM chat_attachments attachment/.test(text)) {
      return {
        rowCount: 1,
        rows: [{
          id: 'attachment_commit_a',
          organization_id: 'org_a',
          enterprise_id: 'enterprise_a',
          conversation_id: 'conversation_a',
          uploaded_by: 'customer_a',
          file_name: 'invoice.pdf',
          mime_type: 'application/pdf',
          size_bytes: 100,
          content_sha256: 'hash',
          storage_key: 'org_a/enterprise_a/attachment_commit_a.pdf',
          processing_status: 'processed',
          audit_details: '{}',
          created_at: '2026-07-12T00:00:00.000Z',
          updated_at: '2026-07-12T00:00:00.000Z'
        }]
      };
    }
    return { rowCount: 0, rows: [] };
  }));

  const result = await repository.findCommitCandidate({
    organizationId: 'org_a',
    enterpriseId: 'enterprise_a',
    conversationId: 'conversation_a',
    uploadedBy: 'customer_a',
    attachmentId: 'attachment_commit_a'
  });

  assert.equal(result.id, 'attachment_commit_a');
  const candidateQuery = queries.find((query) => /FROM chat_attachments attachment/.test(query.text));
  assert.deepEqual(candidateQuery.values, [
    'org_a',
    'attachment_commit_a',
    'enterprise_a',
    'conversation_a',
    'customer_a'
  ]);
  assert.match(candidateQuery.text, /attachment\.enterprise_id = \$3/);
  assert.match(candidateQuery.text, /attachment\.conversation_id = \$4/);
  assert.match(candidateQuery.text, /attachment\.uploaded_by = \$5/);
  assert.doesNotMatch(candidateQuery.text, /user_enterprise_access/);
});

test('attachment repository preserves tenant scope and commit reconciliation under real PostgreSQL RLS', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const ids = {
    organization: `org_attachment_${suffix}`,
    enterprise: `enterprise_attachment_${suffix}`,
    user: `user_attachment_${suffix}`,
    conversation: `conversation_attachment_${suffix}`,
    attachment: `attachment_${suffix}`,
    access: `access_attachment_${suffix}`,
    audit: `audit_attachment_${suffix}`
  };
  const now = new Date().toISOString();
  const pool = await createPostgresPool(process.env);
  t.after(async () => {
    const cleanup = await pool.connect();
    try {
      await cleanup.query('BEGIN');
      await cleanup.query("SELECT set_config('app.system_scope', 'migration', true)");
      await cleanup.query('DELETE FROM audit_logs WHERE organization_id=$1', [ids.organization]);
      await cleanup.query('DELETE FROM chat_attachments WHERE organization_id=$1', [ids.organization]);
      await cleanup.query('DELETE FROM user_enterprise_access WHERE organization_id=$1', [ids.organization]);
      await cleanup.query('DELETE FROM conversations WHERE organization_id=$1', [ids.organization]);
      await cleanup.query('DELETE FROM users WHERE organization_id=$1', [ids.organization]);
      await cleanup.query('DELETE FROM enterprises WHERE organization_id=$1', [ids.organization]);
      await cleanup.query('DELETE FROM organizations WHERE id=$1', [ids.organization]);
      await cleanup.query('COMMIT');
    } catch (error) {
      await cleanup.query('ROLLBACK');
      throw error;
    } finally {
      cleanup.release();
      await pool.end();
    }
  });
  await applyPostgresMigrations(pool);
    const seed = await pool.connect();
    try {
      await seed.query('BEGIN');
      await seed.query("SELECT set_config('app.system_scope', 'migration', true)");
      await seed.query(
        'INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)',
        [ids.organization, '附件真实测试机构', 'active', now]
      );
      await seed.query(
        `INSERT INTO enterprises (
          id,organization_id,name,taxpayer_identifier,status,created_at,updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$6)`,
        [ids.enterprise, ids.organization, '附件真实测试企业', suffix, 'active', now]
      );
      await seed.query(
        `INSERT INTO users (
          id,organization_id,username,password_hash,display_name,status,created_at,updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)`,
        [ids.user, ids.organization, `attachment_${suffix}`, 'not-a-real-hash',
          '附件真实测试人员', 'active', now]
      );
      await seed.query(
        `INSERT INTO user_enterprise_access (
          id,organization_id,user_id,enterprise_id,access_level,created_at,created_by
        ) VALUES ($1,$2,$3,$4,$5,$6,$3)`,
        [ids.access, ids.organization, ids.user, ids.enterprise, 'write', now]
      );
      await seed.query(
        `INSERT INTO conversations (
          id,organization_id,enterprise_id,created_by,status,created_at,updated_at
        ) VALUES ($1,$2,$3,$4,'active',$5,$5)`,
        [ids.conversation, ids.organization, ids.enterprise, ids.user, now]
      );
      await seed.query('COMMIT');
    } catch (error) {
      await seed.query('ROLLBACK');
      throw error;
    } finally {
      seed.release();
    }

    const repository = new PostgresAttachmentRepository(pool);
    await repository.create({
      id: ids.attachment,
      organizationId: ids.organization,
      enterpriseId: ids.enterprise,
      conversationId: ids.conversation,
      uploadedBy: ids.user,
      name: 'invoice.pdf',
      mimeType: 'application/pdf',
      size: 100,
      contentSha256: 'hash',
      storageKey: `${ids.organization}/${ids.enterprise}/${ids.attachment}.pdf`,
      createdAt: now
    });
    await repository.updateProcessingStatus({
      organizationId: ids.organization,
      attachmentId: ids.attachment,
      status: 'processed',
      updatedAt: now
    });

    const audit = await pool.connect();
    try {
      await audit.query('BEGIN');
      await audit.query("SELECT set_config('app.system_scope', 'migration', true)");
      await audit.query(
        `INSERT INTO audit_logs (
          id,organization_id,enterprise_id,actor_user_id,session_id,action,
          resource_type,resource_id,result,request_id,details,created_at
        ) VALUES ($1,$2,$3,$4,$5,'attachment:uploaded','attachment',$6,'success','',
          $7,$8)`,
        [
          ids.audit,
          ids.organization,
          ids.enterprise,
          ids.user,
          ids.conversation,
          ids.attachment,
          JSON.stringify({ purpose: 'execution_receipt', taskId: 'task_real_pg' }),
          now
        ]
      );
      await audit.query(
        'DELETE FROM user_enterprise_access WHERE id=$1 AND organization_id=$2',
        [ids.access, ids.organization]
      );
      await audit.query('COMMIT');
    } catch (error) {
      await audit.query('ROLLBACK');
      throw error;
    } finally {
      audit.release();
    }

    const interactive = await repository.findAuthorized({
      organizationId: ids.organization,
      actorId: ids.user,
      roles: ['finance_operator'],
      attachmentId: ids.attachment
    });
    assert.equal(interactive, null);

    const committed = await repository.findCommitCandidate({
      organizationId: ids.organization,
      enterpriseId: ids.enterprise,
      conversationId: ids.conversation,
      uploadedBy: ids.user,
      attachmentId: ids.attachment
    });
    assert.equal(committed.id, ids.attachment);
    assert.equal(committed.processingStatus, 'processed');
    assert.equal(committed.purpose, 'execution_receipt');
    assert.equal(committed.taskId, 'task_real_pg');
});

function fakePool(handler) {
  return {
    async connect() {
      return { query: handler, release() {} };
    },
    async query(text, values) {
      return handler(text, values);
    }
  };
}
