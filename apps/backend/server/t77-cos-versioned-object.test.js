import test from 'node:test';
import assert from 'node:assert/strict';
import { createTencentCosAdapter } from './providers/tencent-cos-adapter.js';

const env = {
  OBJECT_STORAGE_ENDPOINT: 'https://cos.ap-guangzhou.myqcloud.com',
  OBJECT_STORAGE_BUCKET: 'zhangling-private-1234567890',
  OBJECT_STORAGE_REGION: 'ap-guangzhou',
  OBJECT_STORAGE_CREDENTIAL_REF: 'file:cos-credentials'
};

test('Tencent COS attachment operations stay bound to the exact object version', async () => {
  const calls = [];
  const body = Buffer.from('versioned attachment');
  const adapter = createTencentCosAdapter({
    env,
    credentialResolver: async () => JSON.stringify({
      secretId: 'synthetic-id',
      secretKey: 'synthetic-key'
    }),
    clientFactory: () => ({
      putObject(params, callback) {
        calls.push(['put', params]);
        callback(null, {
          ETag: '"etag-v1"',
          VersionId: 'version-v1',
          headers: { 'x-cos-request-id': 'request-put' }
        });
        return { abort() {} };
      },
      getObject(params, callback) {
        calls.push(['get', params]);
        callback(null, {
          Body: body,
          VersionId: params.VersionId,
          headers: {
            'content-length': String(body.length),
            'content-type': 'application/pdf',
            'x-cos-request-id': 'request-get',
            'x-cos-version-id': params.VersionId
          }
        });
        return { abort() {} };
      },
      headObject(params, callback) {
        calls.push(['head', params]);
        callback(null, {
          VersionId: params.VersionId,
          headers: {
            'content-length': String(body.length),
            'content-type': 'application/pdf',
            'x-cos-request-id': 'request-head',
            'x-cos-version-id': params.VersionId
          }
        });
        return { abort() {} };
      },
      deleteObject(params, callback) {
        calls.push(['delete', params]);
        callback(null, {
          VersionId: params.VersionId,
          headers: { 'x-cos-request-id': 'request-delete' }
        });
        return { abort() {} };
      }
    })
  });

  const stored = await adapter.put({
    storageKey: 'org_a/enterprise_a/attachment_a.pdf',
    buffer: body,
    contentType: 'application/pdf'
  });
  assert.equal(stored.versionId, 'version-v1');

  const read = await adapter.get({
    storageKey: stored.storageKey,
    versionId: stored.versionId
  });
  const head = await adapter.head({
    storageKey: stored.storageKey,
    versionId: stored.versionId
  });
  const deleted = await adapter.delete({
    storageKey: stored.storageKey,
    versionId: stored.versionId
  });

  assert.equal(read.versionId, 'version-v1');
  assert.equal(head.versionId, 'version-v1');
  assert.equal(deleted.versionId, 'version-v1');
  for (const [operation, params] of calls.slice(1)) {
    assert.equal(params.VersionId, 'version-v1', operation);
  }
  assert.equal(calls.find(([operation]) => operation === 'get')[1].Range, 'bytes=0-1048576');
});

test('Tencent COS refuses unversioned attachment reads and deletes', async () => {
  let clientCalls = 0;
  const adapter = createTencentCosAdapter({
    env,
    credentialResolver: async () => JSON.stringify({
      secretId: 'synthetic-id',
      secretKey: 'synthetic-key'
    }),
    clientFactory: () => {
      clientCalls += 1;
      return {};
    }
  });

  for (const operation of ['get', 'head', 'delete']) {
    await assert.rejects(
      () => adapter[operation]({ storageKey: 'org_a/enterprise_a/attachment_a.pdf' }),
      (error) => error.code === 'OBJECT_STORAGE_VERSION_ID_REQUIRED'
    );
  }
  assert.equal(clientCalls, 0);
});
