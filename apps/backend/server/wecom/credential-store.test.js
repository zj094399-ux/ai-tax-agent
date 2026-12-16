import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createWecomCredentialStore } from './credential-store.js';

test('WeCom credential store encrypts secrets at rest and returns only an opaque reference', async (t) => {
  const credentialRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zhangling-t83-wecom-'));
  t.after(() => fs.rm(credentialRoot, { recursive: true, force: true }));
  const store = createWecomCredentialStore({
    credentialRoot,
    encryptionKey: 't83-test-only-encryption-key-at-least-32-characters'
  });
  const payload = {
    corpId: 'ww-test-corp',
    agentId: '1000002',
    secret: 'plaintext-provider-secret',
    callbackToken: 'plaintext-callback-token',
    encodingAesKey: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG'
  };

  const reference = await store.write({ connectionId: 'connection-a', payload });
  const file = path.join(credentialRoot, 'connection-a.json');
  const persisted = await fs.readFile(file, 'utf8');
  const mode = (await fs.stat(file)).mode & 0o777;

  assert.equal(reference, 'encrypted-file:connection-a.json');
  assert.equal(persisted.includes(payload.secret), false);
  assert.equal(persisted.includes(payload.callbackToken), false);
  assert.equal(persisted.includes(payload.encodingAesKey), false);
  assert.equal(mode, 0o600);
  assert.deepEqual(await store.read(reference), payload);
});

test('WeCom credential store fails closed without a strong encryption key', () => {
  assert.throws(
    () => createWecomCredentialStore({ credentialRoot: '/tmp/unused-t83-wecom', encryptionKey: 'short' }),
    (error) => error.code === 'WECOM_CREDENTIAL_ENCRYPTION_KEY_REQUIRED' && error.httpStatus === 503
  );
});
