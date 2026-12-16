import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PostgresWecomCallbackService } from './postgres-callback-service.js';
import { createWecomSignature, encryptWecomPayload, encodingAesKeyToBuffer } from './callback.js';

test('connection-specific callback verifies URL with that agency credential', async () => {
  const fixture = callbackFixture();
  const encrypted = encryptWecomPayload('verified', fixture.aesKey, fixture.corpId);
  const timestamp = '1780000000';
  const nonce = 'nonce-a';
  const signature = createWecomSignature({ token: fixture.credential.callbackToken, timestamp, nonce, encrypted });
  const service = new PostgresWecomCallbackService(fixture.options);

  const echo = await service.verify('connection_a', new URLSearchParams({ msg_signature: signature, timestamp, nonce, echostr: encrypted }));

  assert.equal(echo, 'verified');
  assert.deepEqual(fixture.connectionReads, ['connection_a']);
});

test('disabled connection rejects before consultation orchestration', async () => {
  const fixture = callbackFixture({ connectionStatus: 'paused' });
  const service = new PostgresWecomCallbackService(fixture.options);
  await assert.rejects(() => service.process('connection_a', '<xml/>', new URLSearchParams()), (error) => error.code === 'WECOM_CONNECTION_NOT_ENABLED');
  assert.equal(fixture.consultationCalls.length, 0);
});

function callbackFixture({ connectionStatus = 'enabled' } = {}) {
  const corpId = 'ww-org-a';
  const encodingAesKey = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
  const credential = { corpId, callbackToken: 'callback-token-agency-a', encodingAesKey };
  const connectionReads = [];
  const consultationCalls = [];
  return {
    corpId, credential, aesKey: encodingAesKeyToBuffer(encodingAesKey), connectionReads, consultationCalls,
    options: {
      repository: {
        async getCallbackConnection({ connectionId }) { connectionReads.push(connectionId); return { id: connectionId, organizationId: 'org_a', credentialRef: 'credential-a', status: connectionStatus }; }
      },
      credentialStore: { async read() { return credential; } },
      bootstrapRepository: {}, taskRepository: {}, replayRepository: {},
      consultationFactory() { return { async run(_token, input) { consultationCalls.push(input); return {}; } }; },
      now: () => new Date('2026-08-13T00:00:00.000Z')
    }
  };
}
