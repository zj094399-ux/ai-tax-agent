import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_SECRET_ROOT = '/run/secrets';
const MAX_SECRET_BYTES = 16 * 1024;

export async function resolveCredentialReference(reference, {
  secretRoot = process.env.P3_SECRET_ROOT || DEFAULT_SECRET_ROOT
} = {}) {
  const match = /^file:([A-Za-z0-9][A-Za-z0-9_.-]{0,79})$/.exec(String(reference || ''));
  if (!match) return '';
  const root = path.resolve(secretRoot);
  const target = path.resolve(root, match[1]);
  if (path.dirname(target) !== root) return '';
  let handle;
  try {
    handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > MAX_SECRET_BYTES) return '';
    return String(await handle.readFile('utf8')).trim();
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => {});
  }
}
