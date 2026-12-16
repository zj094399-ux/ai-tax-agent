import test from 'node:test';
import assert from 'node:assert/strict';
import { createAttachmentDownloadAuthorizer } from './attachments/download-authorization.js';

test('attachment download grant is short lived and bound to actor, session, organization and attachment', () => {
  let now = Date.parse('2026-07-29T00:00:00.000Z');
  const authorizer = createAttachmentDownloadAuthorizer({
    signingKey: 'test-only-attachment-download-signing-key-1234567890',
    now: () => now,
    ttlMs: 60_000
  });

  const grant = authorizer.issue({
    attachmentId: 'attachment_12345678',
    organizationId: 'org_a',
    actorUserId: 'customer_a',
    authSessionId: 'auth_a'
  });
  const verified = authorizer.verify(grant.token, {
    organizationId: 'org_a',
    actorUserId: 'customer_a',
    authSessionId: 'auth_a'
  });

  assert.equal(verified.attachmentId, 'attachment_12345678');
  assert.equal(grant.expiresAt, '2026-07-29T00:01:00.000Z');
  assert.throws(() => authorizer.verify(grant.token, {
    organizationId: 'org_a',
    actorUserId: 'customer_b',
    authSessionId: 'auth_a'
  }), /ATTACHMENT_DOWNLOAD_GRANT_SCOPE_INVALID/);

  now += 60_001;
  assert.throws(() => authorizer.verify(grant.token, {
    organizationId: 'org_a',
    actorUserId: 'customer_a',
    authSessionId: 'auth_a'
  }), /ATTACHMENT_DOWNLOAD_GRANT_EXPIRED/);
});

test('attachment download grant rejects tampering and unsafe inputs', () => {
  const authorizer = createAttachmentDownloadAuthorizer({
    signingKey: 'test-only-attachment-download-signing-key-1234567890'
  });
  const grant = authorizer.issue({
    attachmentId: 'attachment_12345678',
    organizationId: 'org_a',
    actorUserId: 'customer_a',
    authSessionId: 'auth_a'
  });

  assert.throws(() => authorizer.verify(`${grant.token}x`, {
    organizationId: 'org_a',
    actorUserId: 'customer_a',
    authSessionId: 'auth_a'
  }), /ATTACHMENT_DOWNLOAD_GRANT_INVALID/);
  assert.throws(() => authorizer.verify('x'.repeat(2049), {
    organizationId: 'org_a',
    actorUserId: 'customer_a',
    authSessionId: 'auth_a'
  }), /ATTACHMENT_DOWNLOAD_GRANT_INVALID/);
  assert.throws(() => authorizer.issue({
    attachmentId: '../secret',
    organizationId: 'org_a',
    actorUserId: 'customer_a',
    authSessionId: 'auth_a'
  }), /ATTACHMENT_DOWNLOAD_GRANT_INPUT_INVALID/);
  assert.throws(() => createAttachmentDownloadAuthorizer({ signingKey: 'short' }),
    /ATTACHMENT_DOWNLOAD_SIGNING_KEY_INVALID/);
});
