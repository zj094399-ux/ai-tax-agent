import crypto from 'node:crypto';
import { createWecomSignature, decryptWecomPayload, encodingAesKeyToBuffer, parseWecomMessage } from './callback.js';

export class PostgresWecomCallbackService {
  constructor({ repository, credentialStore, replayRepository, messageHandler, now = () => new Date() }) {
    this.repository = repository;
    this.credentialStore = credentialStore;
    this.replayRepository = replayRepository;
    this.messageHandler = messageHandler;
    this.now = now;
  }
  async verify(connectionId, query) {
    const { credential } = await this.loadConnectionCredential(connectionId, false);
    const encrypted = queryValue(query, 'echostr');
    verifySignature(credential.callbackToken, query, encrypted);
    return decryptWecomPayload(encrypted, encodingAesKeyToBuffer(credential.encodingAesKey)).message;
  }
  async process(connectionId, rawBody, query) {
    const { connection, credential } = await this.loadConnectionCredential(connectionId, true);
    const encrypted = extractXml(rawBody, 'Encrypt');
    if (!encrypted) throw coded('WECOM_ENCRYPT_REQUIRED', 400);
    verifyTimestamp(queryValue(query, 'timestamp'), this.now());
    verifySignature(credential.callbackToken, query, encrypted);
    const decrypted = decryptWecomPayload(encrypted, encodingAesKeyToBuffer(credential.encodingAesKey));
    const payload = parseWecomMessage(decrypted.message, decrypted.receiveId);
    if (payload.corpId && payload.corpId !== credential.corpId) throw coded('WECOM_RECEIVER_MISMATCH', 403);
    const externalChannelType = payload.chatId ? 'internal_group' : 'direct_user';
    const route = await this.repository.resolveRoute({
      organizationId: connection.organizationId,
      connectionId: connection.id,
      externalChannelType,
      externalChannelIdHash: digest(payload.chatId || payload.senderId)
    });
    if (!route) throw coded('WECOM_ROUTE_NOT_ENABLED', 403);
    if (typeof this.messageHandler !== 'function') throw coded('WECOM_LIVE_ACTIVATION_REQUIRES_ACCEPTANCE', 503);
    return this.messageHandler({ connection, credential, route, payload, rawBody, query, replayRepository: this.replayRepository });
  }
  async loadConnectionCredential(connectionId, requireEnabled) {
    const connection = await this.repository.getCallbackConnection({ connectionId: String(connectionId || '') });
    if (!connection) throw coded('WECOM_CONNECTION_NOT_FOUND', 404);
    if (requireEnabled && connection.status !== 'enabled') throw coded('WECOM_CONNECTION_NOT_ENABLED', 403);
    const credential = await this.credentialStore.read(connection.credentialRef);
    if (!credential?.callbackToken || !credential?.encodingAesKey || !credential?.corpId) throw coded('WECOM_CREDENTIAL_UNAVAILABLE', 503);
    return { connection, credential };
  }
}

function verifySignature(token, query, encrypted) {
  const timestamp = queryValue(query, 'timestamp');
  const nonce = queryValue(query, 'nonce');
  const actual = queryValue(query, 'msg_signature');
  if (!timestamp || !nonce || !actual) throw coded('WECOM_SIGNATURE_REQUIRED', 400);
  const expected = createWecomSignature({ token, timestamp, nonce, encrypted });
  const left = Buffer.from(expected, 'hex'); const right = Buffer.from(actual, 'hex');
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) throw coded('WECOM_SIGNATURE_INVALID', 403);
}
function verifyTimestamp(value, now) { const seconds = Number(value); if (!Number.isFinite(seconds) || Math.abs(now.getTime() - seconds * 1000) > 300_000) throw coded('WECOM_TIMESTAMP_EXPIRED', 403); }
function extractXml(xml, name) { return String(xml || '').match(new RegExp(`<${name}>\\s*(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))\\s*</${name}>`, 'i'))?.slice(1).find((value) => value !== undefined) || ''; }
function queryValue(query, key) { return typeof query?.get === 'function' ? String(query.get(key) || '') : String(query?.[key] || ''); }
function digest(value) { return crypto.createHash('sha256').update(String(value || '')).digest('hex'); }
function coded(code, httpStatus) { return Object.assign(new Error(code), { code, httpStatus }); }
