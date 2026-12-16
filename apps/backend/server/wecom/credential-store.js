import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export function createWecomCredentialStore({
  credentialRoot = process.env.WECOM_CREDENTIAL_ROOT || '/var/lib/zhangling/credentials/wecom',
  encryptionKey = process.env.ENCRYPTION_KEY
} = {}) {
  const directory = path.resolve(credentialRoot);
  const key = deriveKey(encryptionKey);
  return {
    async write({ connectionId, payload }) {
      const name = `${safeName(connectionId)}.json`;
      const target = path.resolve(directory, name);
      if (path.dirname(target) !== directory) throw coded('WECOM_CREDENTIAL_REF_INVALID', 400);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      await fs.writeFile(target, encrypt(payload, key), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return `encrypted-file:${name}`;
    },
    async read(reference) {
      const match = /^encrypted-file:([A-Za-z0-9_.-]+\.json)$/.exec(String(reference || ''));
      if (!match) return null;
      const target = path.resolve(directory, match[1]);
      if (path.dirname(target) !== directory) return null;
      try { return decrypt(await fs.readFile(target, 'utf8'), key); } catch { return null; }
    },
    async remove(reference) {
      const match = /^encrypted-file:([A-Za-z0-9_.-]+\.json)$/.exec(String(reference || ''));
      if (!match) return;
      const target = path.resolve(directory, match[1]);
      if (path.dirname(target) === directory) await fs.unlink(target).catch(() => {});
    }
  };
}

function deriveKey(value) { const secret = String(value || ''); if (secret.length < 32) throw coded('WECOM_CREDENTIAL_ENCRYPTION_KEY_REQUIRED', 503); return crypto.createHash('sha256').update(secret).digest(); }
function encrypt(payload, key) { const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv('aes-256-gcm', key, iv); const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]); return JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') }); }
function decrypt(value, key) { const envelope = JSON.parse(value); if (envelope.v !== 1) throw coded('WECOM_CREDENTIAL_ENVELOPE_INVALID', 503); const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64')); decipher.setAuthTag(Buffer.from(envelope.tag, 'base64')); return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8')); }
function safeName(value) { const name = String(value || '').replace(/[^A-Za-z0-9_.-]/g, ''); if (!name) throw coded('WECOM_CREDENTIAL_REF_INVALID', 400); return name; }
function coded(code, httpStatus) { return Object.assign(new Error(code), { code, httpStatus }); }
