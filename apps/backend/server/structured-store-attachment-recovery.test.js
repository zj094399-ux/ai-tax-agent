import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openFoundationDatabase } from './db/connection.js';
import { createInitialStore } from './logic.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';

const timestamp = '2026-08-01T08:00:00.000Z';
const forgedHash = 'f'.repeat(64);

test('structured SQLite attachment recovery ignores denied and every wrong-scope upload audit', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'attachment-recovery-scope-'));
  const database = openFoundationDatabase(path.join(directory, 'foundation.sqlite'));
  try {
    const repository = new StructuredStoreRepository(database);
    const store = createInitialStore();
    store.chatAttachments = [];
    const scope = trustedAttachmentScope(store);
    store.organizations.push({
      id: 'org_attachment_forged',
      name: '伪造审计组织',
      status: 'active',
      createdAt: timestamp,
      updatedAt: timestamp
    });

    const cases = [
      {
        suffix: 'denied',
        result: 'denied'
      },
      {
        suffix: 'wrong_org',
        organizationId: 'org_attachment_forged'
      },
      {
        suffix: 'wrong_enterprise',
        enterpriseId: 'enterprise_attachment_forged'
      },
      {
        suffix: 'wrong_session',
        sessionId: 'session_attachment_forged'
      },
      {
        suffix: 'wrong_actor',
        actorUserId: 'user_attachment_forged'
      }
    ];

    for (const item of cases) {
      const attachment = attachmentFixture(scope, item.suffix);
      store.chatAttachments.push(attachment);
      store.auditLogs.push(uploadAuditFixture(scope, attachment, {
        id: `audit_attachment_${item.suffix}`,
        ...item
      }));
    }

    repository.saveStore(store, { expectedRevision: 0 });
    const reloaded = repository.loadStore();
    for (const item of cases) {
      const attachment = reloaded.chatAttachments.find(
        (candidate) => candidate.id === `attachment_${item.suffix}`
      );
      assert.equal(attachment.processingStatus, 'processed', item.suffix);
      assert.equal(attachment.storageVersionId, null, item.suffix);
      assert.equal(attachment.purpose, 'customer_material', item.suffix);
      assert.equal(attachment.taskId, null, item.suffix);
      assert.equal(attachment.securityScan, null, item.suffix);
    }
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('structured SQLite attachment recovery restores exact successful metadata with the attachment row hash', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'attachment-recovery-success-'));
  const database = openFoundationDatabase(path.join(directory, 'foundation.sqlite'));
  try {
    const repository = new StructuredStoreRepository(database);
    const store = createInitialStore();
    store.chatAttachments = [];
    const scope = trustedAttachmentScope(store);
    const attachment = attachmentFixture(scope, 'success', {
      contentSha256: 'a'.repeat(64)
    });
    const storageVersionId = 'b'.repeat(64);
    store.chatAttachments.push(attachment);
    store.auditLogs.push(uploadAuditFixture(scope, attachment, {
      id: 'audit_attachment_success',
      details: uploadMetadata(attachment.contentSha256, {
        taskId: 'task_t80_receipt_success',
        processingStatus: 'processed',
        storageVersionId
      })
    }));

    repository.saveStore(store, { expectedRevision: 0 });
    const reloaded = repository.loadStore();
    const restored = reloaded.chatAttachments.find((item) => item.id === attachment.id);

    assert.equal(restored.contentSha256, attachment.contentSha256);
    assert.equal(restored.storageVersionId, storageVersionId);
    assert.equal(restored.processingStatus, 'processed');
    assert.equal(restored.purpose, 'execution_receipt');
    assert.equal(restored.taskId, 'task_t80_receipt_success');
    assert.deepEqual(restored.securityScan, {
      provider: 'fixture_scanner',
      verdict: 'clean',
      contentSha256: attachment.contentSha256,
      scannedBytes: attachment.size,
      engineVersion: 'fixture-1.0',
      signatureVersion: 'signatures-20260801',
      ruleVersion: 'attachment-v1',
      attemptCount: 1,
      scannedAt: timestamp
    });

    const persistedAudit = reloaded.auditLogs.find((item) => item.id === 'audit_attachment_success');
    assert.equal(persistedAudit.result, 'success');
    assert.equal(persistedAudit.details.securityScan.verdict, 'clean');
    assert.equal(
      Object.hasOwn(persistedAudit.details.securityScan, 'contentSha256'),
      false
    );
    assert.equal(
      Object.hasOwn(persistedAudit.details, 'storageVersionId'),
      false
    );
    assert.equal(
      Buffer.from(
        persistedAudit.details.storageVersionIdBase64.replaceAll('.', ''),
        'base64url'
      ).toString('utf8'),
      storageVersionId
    );
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function trustedAttachmentScope(store) {
  const conversation = store.sessions[0];
  return {
    organizationId: conversation.organizationId || conversation.tenantId,
    enterpriseId: conversation.enterpriseId,
    sessionId: conversation.id,
    actorUserId: conversation.customerUserId
  };
}

function attachmentFixture(scope, suffix, overrides = {}) {
  return {
    id: `attachment_${suffix}`,
    organizationId: scope.organizationId,
    enterpriseId: scope.enterpriseId,
    conversationId: scope.sessionId,
    uploadedBy: scope.actorUserId,
    name: `${suffix}.pdf`,
    mimeType: 'application/pdf',
    size: 12,
    contentSha256: forgedHash,
    storageKey: `${scope.organizationId}/${scope.enterpriseId}/${suffix}.pdf`,
    processingStatus: 'processed',
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  };
}

function uploadAuditFixture(scope, attachment, overrides = {}) {
  return {
    id: `audit_${attachment.id}`,
    organizationId: scope.organizationId,
    enterpriseId: scope.enterpriseId,
    actorUserId: scope.actorUserId,
    sessionId: scope.sessionId,
    action: 'attachment:uploaded',
    resourceType: 'attachment',
    resourceId: attachment.id,
    result: 'success',
    details: uploadMetadata(attachment.contentSha256),
    createdAt: timestamp,
    ...overrides
  };
}

function uploadMetadata(contentSha256, overrides = {}) {
  return {
    traceId: 'trace-attachment-recovery',
    purpose: 'execution_receipt',
    taskId: 'task_attachment_forged',
    processingStatus: 'failed',
    storageVersionId: 'storage-version-success',
    securityScan: {
      provider: 'fixture_scanner',
      verdict: 'clean',
      contentSha256,
      scannedBytes: 12,
      engineVersion: 'fixture-1.0',
      signatureVersion: 'signatures-20260801',
      ruleVersion: 'attachment-v1',
      attemptCount: 1,
      scannedAt: timestamp
    },
    ...overrides
  };
}
