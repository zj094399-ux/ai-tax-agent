import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresWecomControlService } from './postgres-control-service.js';

test('agency creates its own WeCom connection with an opaque credential reference', async () => {
  const repository = fakeRepository();
  const credentialStore = fakeCredentialStore();
  const service = new PostgresWecomControlService(repository, fullAgencyAuth('org_a'), credentialStore, {
    publicBaseUrl: 'https://app.tax.example'
  });

  const result = await service.createConnection('token', {
    name: '甲机构企业微信',
    connectionMode: 'self_built_app',
    corpId: 'ww-org-a',
    agentId: '1000002',
    secret: 'agency-secret-value',
    requestId: 'request-a'
  });

  assert.equal(result.connection.organizationId, 'org_a');
  assert.equal(result.connection.status, 'configured');
  assert.match(result.callback.url, /\/api\/wecom\/callback\//);
  assert.equal(result.callback.token.length >= 20, true);
  assert.equal(result.callback.encodingAesKey.length, 43);
  assert.equal(repository.created[0].credentialRef, credentialStore.writes[0].ref);
  assert.equal(JSON.stringify(repository.created).includes('agency-secret-value'), false);
  assert.equal(JSON.stringify(repository.created).includes(result.callback.token), false);
  assert.equal(JSON.stringify(repository.created).includes(result.callback.encodingAesKey), false);
});

test('agency route binds an existing customer without requiring a session', async () => {
  const repository = fakeRepository();
  repository.connections.push(connection('connection_a', 'org_a'));
  const service = new PostgresWecomControlService(repository, fullAgencyAuth('org_a'), fakeCredentialStore());

  const result = await service.upsertRoute('token', {
    connectionId: 'connection_a',
    enterpriseId: 'enterprise_a',
    customerUserId: 'customer_a',
    externalChannelType: 'direct_user',
    externalChannelId: 'external-user-a',
    requestId: 'route-a'
  });

  assert.equal(result.route.organizationId, 'org_a');
  assert.equal(result.route.sessionId, null);
  assert.equal(repository.routes[0].externalChannelIdHash.length, 64);
  assert.equal(JSON.stringify(repository.routes).includes('external-user-a'), false);
});

test('agency cannot mutate another organization WeCom connection', async () => {
  const repository = fakeRepository();
  repository.connections.push(connection('connection_b', 'org_b'));
  const service = new PostgresWecomControlService(repository, fullAgencyAuth('org_a'), fakeCredentialStore());

  await assert.rejects(() => service.upsertRoute('token', {
    connectionId: 'connection_b',
    enterpriseId: 'enterprise_a',
    customerUserId: 'customer_a',
    externalChannelType: 'direct_user',
    externalChannelId: 'external-user-a'
  }), (error) => error.code === 'WECOM_CONNECTION_NOT_FOUND');
  assert.equal(repository.routes.length, 0);
});

test('connection test calls the real WeCom token endpoint and persists only safe status', async () => {
  const repository = fakeRepository();
  repository.connections.push({ ...connection('connection_a', 'org_a'), credentialRef: 'credential-1' });
  const credentialStore = fakeCredentialStore();
  credentialStore.values.set('credential-1', { corpId: 'ww-org-a', secret: 'agency-secret-value' });
  const requests = [];
  const service = new PostgresWecomControlService(repository, fullAgencyAuth('org_a'), credentialStore, {
    fetch: async (url) => {
      requests.push(String(url));
      return { ok: true, async json() { return { errcode: 0, access_token: 'do-not-persist-token', expires_in: 7200 }; } };
    }
  });

  const result = await service.testConnection('token', { connectionId: 'connection_a' });

  assert.equal(result.connection.status, 'connected');
  assert.equal(requests.length, 1);
  assert.match(requests[0], /qyapi\.weixin\.qq\.com\/cgi-bin\/gettoken/);
  assert.equal(JSON.stringify(repository.statusUpdates).includes('agency-secret-value'), false);
  assert.equal(JSON.stringify(repository.statusUpdates).includes('do-not-persist-token'), false);
});

function fullAgencyAuth(organizationId) {
  return { async authenticate() { return {
    actor: { id: 'admin_a', organizationId, roles: ['organization_admin'], permissions: ['user.manage'], status: 'active' },
    session: { id: 'session_a', authenticationLevel: 'full' }
  }; } };
}

function connection(id, organizationId) {
  return { id, organizationId, platform: 'wecom', status: 'configured', version: 1 };
}

function fakeCredentialStore() {
  return {
    writes: [], values: new Map(),
    async write(payload) { const row = { ref: `credential-${this.writes.length + 1}`, payload }; this.writes.push(row); return row.ref; },
    async read(reference) { return this.values.get(reference) || this.writes.find((row) => row.ref === reference)?.payload?.payload || null; },
    async remove() {}
  };
}

function fakeRepository() {
  return {
    created: [], connections: [], routes: [], statusUpdates: [],
    async createConnection(input) { this.created.push(input); const row = { ...input, version: 1 }; this.connections.push(row); return row; },
    async getConnection({ organizationId, connectionId }) { return this.connections.find((row) => row.organizationId === organizationId && row.id === connectionId) || null; },
    async assertEnterpriseCustomer({ organizationId, enterpriseId, customerUserId }) { return organizationId === 'org_a' && enterpriseId === 'enterprise_a' && customerUserId === 'customer_a'; },
    async upsertRoute(input) { const row = { ...input, sessionId: null, status: 'paused', version: 1 }; this.routes.push(row); return row; },
    async updateConnectionStatus(input) { this.statusUpdates.push(input); const row = this.connections.find((item) => item.id === input.connectionId); Object.assign(row, { status: input.status, version: (row.version || 0) + 1 }); return row; }
  };
}

test('WeCom refuses non-HTTPS callback origins before saving credentials', async () => {
  for (const publicBaseUrl of ['http://localhost', 'https://app.tax.example/path', 'invalid']) {
    const service = new PostgresWecomControlService(fakeRepository(), fullAgencyAuth('org_a'), fakeCredentialStore(), { publicBaseUrl });
    await assert.rejects(service.createConnection('token'), { code: 'WECOM_PUBLIC_HTTPS_ORIGIN_REQUIRED' });
  }
});
