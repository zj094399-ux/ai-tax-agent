import crypto from 'node:crypto';

export class PostgresWecomControlService {
  constructor(repository, authService, credentialStore, options = {}) {
    this.repository = repository;
    this.authService = authService;
    this.credentialStore = credentialStore;
    this.fetch = options.fetch || globalThis.fetch;
    this.publicBaseUrl = String(options.publicBaseUrl || process.env.PUBLIC_APP_URL || '').replace(/\/$/, '');
  }

  async createConnection(token, input = {}) {
    const authenticated = await this.authorize(token);
    if (!URL.canParse(this.publicBaseUrl) || new URL(this.publicBaseUrl).protocol !== 'https:' ||
        new URL(this.publicBaseUrl).origin !== this.publicBaseUrl) {
      throw coded('WECOM_PUBLIC_HTTPS_ORIGIN_REQUIRED', 400);
    }
    const mode = String(input.connectionMode || 'self_built_app');
    if (!['self_built_app', 'intelligent_bot'].includes(mode)) throw coded('WECOM_MODE_UNSUPPORTED', 400);
    const name = required(input.name, 'WECOM_CONNECTION_NAME_REQUIRED');
    const corpId = required(input.corpId, 'WECOM_CORP_ID_REQUIRED');
    const secret = required(input.secret, 'WECOM_SECRET_REQUIRED');
    const connectionId = `wecom_connection_${crypto.randomUUID()}`;
    const tokenValue = crypto.randomBytes(24).toString('base64url');
    const encodingAesKey = crypto.randomBytes(32).toString('base64').replaceAll('+', 'A').replaceAll('/', 'B').slice(0, 43);
    let credentialRef;
    try {
      credentialRef = await this.credentialStore.write({
        connectionId,
        payload: { corpId, agentId: String(input.agentId || ''), secret, callbackToken: tokenValue, encodingAesKey }
      });
      const connection = await this.repository.createConnection({
        id: connectionId,
        organizationId: authenticated.actor.organizationId,
        platform: 'wecom',
        name,
        externalOrganizationIdHash: digest(corpId),
        connectionMode: mode,
        credentialRef,
        verifiedCapabilities: [],
        status: 'configured',
        actorUserId: authenticated.actor.id,
        requestId: String(input.requestId || '')
      });
      return {
        ok: true,
        connection: publicConnection(connection),
        callback: { url: `${this.publicBaseUrl}/api/wecom/callback/${connectionId}`, token: tokenValue, encodingAesKey, displayOnce: true }
      };
    } catch (error) {
      if (credentialRef) await this.credentialStore.remove(credentialRef);
      throw error;
    }
  }

  async listConnections(token) {
    const authenticated = await this.authorize(token);
    const rows = await this.repository.listConnections({ organizationId: authenticated.actor.organizationId });
    return { ok: true, connections: rows.map(publicConnection) };
  }

  async upsertRoute(token, input = {}) {
    const authenticated = await this.authorize(token);
    const organizationId = authenticated.actor.organizationId;
    const connectionId = required(input.connectionId, 'WECOM_CONNECTION_REQUIRED');
    const connection = await this.repository.getConnection({ organizationId, connectionId });
    if (!connection) throw coded('WECOM_CONNECTION_NOT_FOUND', 404);
    const enterpriseId = required(input.enterpriseId, 'ENTERPRISE_REQUIRED');
    const customerUserId = required(input.customerUserId, 'CUSTOMER_REQUIRED');
    if (!await this.repository.assertEnterpriseCustomer({ organizationId, enterpriseId, customerUserId })) {
      throw coded('WECOM_CUSTOMER_SCOPE_DENIED', 403);
    }
    const externalChannelId = required(input.externalChannelId, 'WECOM_EXTERNAL_CHANNEL_REQUIRED');
    const route = await this.repository.upsertRoute({
      id: `wecom_route_${crypto.randomUUID()}`,
      organizationId,
      connectionId,
      enterpriseId,
      customerUserId,
      externalChannelType: String(input.externalChannelType || 'direct_user'),
      externalChannelIdHash: digest(externalChannelId),
      externalChannelIdRef: `sha256:${digest(externalChannelId)}`,
      sessionId: null,
      status: 'paused',
      actorUserId: authenticated.actor.id,
      requestId: String(input.requestId || '')
    });
    return { ok: true, route: publicRoute(route) };
  }

  async testConnection(token, input = {}) {
    const authenticated = await this.authorize(token);
    const organizationId = authenticated.actor.organizationId;
    const connectionId = required(input.connectionId, 'WECOM_CONNECTION_REQUIRED');
    const connection = await this.repository.getConnection({ organizationId, connectionId });
    if (!connection) throw coded('WECOM_CONNECTION_NOT_FOUND', 404);
    const credential = await this.credentialStore.read(connection.credentialRef);
    if (!credential?.corpId || !credential?.secret) throw coded('WECOM_CREDENTIAL_UNAVAILABLE', 503);
    let status = 'permission_denied';
    let failureCode = 'WECOM_CONNECTION_TEST_FAILED';
    try {
      const url = new URL('https://qyapi.weixin.qq.com/cgi-bin/gettoken');
      url.searchParams.set('corpid', credential.corpId);
      url.searchParams.set('corpsecret', credential.secret);
      const response = await this.fetch(url, { method: 'GET', signal: AbortSignal.timeout(8_000) });
      const payload = await response.json();
      if (!response.ok || Number(payload.errcode) !== 0 || !payload.access_token) {
        failureCode = `WECOM_${String(payload.errcode || response.status || 'UNKNOWN')}`;
      } else {
        status = 'connected';
        failureCode = '';
      }
    } catch {
      status = 'paused';
      failureCode = 'WECOM_PROVIDER_UNAVAILABLE';
    }
    const updated = await this.repository.updateConnectionStatus({
      organizationId,
      connectionId,
      status,
      failureCode,
      actorUserId: authenticated.actor.id,
      verifiedAt: new Date().toISOString()
    });
    if (status !== 'connected') throw coded(failureCode, 502);
    return { ok: true, connection: publicConnection(updated) };
  }

  async authorize(token) {
    const authenticated = await this.authService.authenticate(token);
    if (!authenticated?.actor || authenticated.session?.authenticationLevel !== 'full') throw coded('UNAUTHORIZED', 401);
    if (!(authenticated.actor.roles || []).some((role) => ['organization_owner', 'organization_admin'].includes(role))) throw coded('PERMISSION_DENIED', 403);
    return authenticated;
  }
}

function publicConnection(row) {
  const { credentialRef, externalOrganizationIdHash, ...safe } = row;
  return { ...safe, externalOrganizationIdMasked: externalOrganizationIdHash ? `${externalOrganizationIdHash.slice(0, 8)}…` : '' };
}
function publicRoute(row) { const { externalChannelIdRef, externalChannelIdHash, ...safe } = row; return { ...safe, externalChannelIdMasked: externalChannelIdHash ? `${externalChannelIdHash.slice(0, 8)}…` : '' }; }
function digest(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function required(value, code) { const result = String(value || '').trim(); if (!result) throw coded(code, 400); return result; }
function coded(code, httpStatus) { return Object.assign(new Error(code), { code, httpStatus }); }
