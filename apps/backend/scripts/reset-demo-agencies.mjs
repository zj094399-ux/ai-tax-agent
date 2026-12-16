import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStoreStorage } from '../server/storage.js';
import { createInitialStore, normalizeStore } from '../server/logic.js';
import { performDemoDataReset } from '../server/platform/demo-data-reset.js';

const backendDir = fileURLToPath(new URL('..', import.meta.url));
const dataDir = fileURLToPath(new URL('../data', import.meta.url));
const args = new Set(process.argv.slice(2));

await loadDotEnv(path.join(backendDir, '.env'));

const storage = createStoreStorage({ dataDir });

try {
  if (storage.driver === 'postgres') {
    const error = new Error('POSTGRES_DEMO_RESET_DISABLED');
    error.code = 'POSTGRES_DEMO_RESET_DISABLED';
    throw error;
  }
  const existing = await storage.read();
  const store = normalizeStore(existing || createInitialStore());
  const result = await performDemoDataReset(store, {
    execute: args.has('--execute'),
    initialPassword: process.env.DEMO_SEED_INITIAL_PASSWORD,
    period: process.env.DEMO_SEED_PERIOD,
    backupDir: process.env.DEMO_RESET_BACKUP_DIR || defaultBackupDir(dataDir)
  });
  if (result.mode === 'execute') await storage.write(store, { replace: true });
  console.log(JSON.stringify({
    ...result,
    storageDriver: storage.driver
  }, null, 2));
} finally {
  await storage.close?.();
}

function defaultBackupDir(dataDir) {
  return process.cwd().startsWith('/app') ? '/app/backups/demo-reset' : path.join(dataDir, 'demo-reset-backups');
}

async function loadDotEnv(file) {
  let text = '';
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const index = trimmed.indexOf('=');
    const key = trimmed.slice(0, index).trim();
    const value = trimmed.slice(index + 1).trim().replace(/^['"]|['"]$/g, '');
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}
