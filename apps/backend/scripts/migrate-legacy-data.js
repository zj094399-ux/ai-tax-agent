import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openFoundationDatabase } from '../server/db/connection.js';
import { migrateLegacyStore, planLegacyMigration } from '../server/db/legacy-migration.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = new Set(process.argv.slice(2));
const execute = args.has('--execute');
const sourceFile = path.resolve(valueAfter('--source') || path.join(root, 'data', 'store.json'));
const targetFile = path.resolve(valueAfter('--target') || path.join(root, 'data', 'structured-foundation.sqlite'));

const store = JSON.parse(await fs.readFile(sourceFile, 'utf8'));
if (!execute) {
  console.log(JSON.stringify({
    mode: 'dry-run',
    sourceFile,
    targetFile,
    planned: planLegacyMigration(store),
    note: 'No database or source file was modified. Pass --execute to migrate into a new target database.'
  }, null, 2));
  process.exit(0);
}

try {
  await fs.access(targetFile);
  throw new Error(`TARGET_DATABASE_ALREADY_EXISTS: ${targetFile}`);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

await fs.mkdir(path.dirname(targetFile), { recursive: true });
const backupFile = `${sourceFile}.migration-backup-${Date.now()}`;
await fs.copyFile(sourceFile, backupFile);
const database = openFoundationDatabase(targetFile);
try {
  const result = migrateLegacyStore(database, store);
  console.log(JSON.stringify({ mode: 'execute', sourceFile, targetFile, backupFile, ...result }, null, 2));
} finally {
  database.close();
}

function valueAfter(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : '';
}
