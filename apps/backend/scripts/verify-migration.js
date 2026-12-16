import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openFoundationDatabase } from '../server/db/connection.js';
import { verifyLegacyMigration } from '../server/db/legacy-migration.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sourceFile = path.resolve(valueAfter('--source') || path.join(root, 'data', 'store.json'));
const targetFile = path.resolve(valueAfter('--target') || path.join(root, 'data', 'structured-foundation.sqlite'));
const store = JSON.parse(await fs.readFile(sourceFile, 'utf8'));
const database = openFoundationDatabase(targetFile);
try {
  const result = verifyLegacyMigration(database, store);
  console.log(JSON.stringify({ sourceFile, targetFile, ...result }, null, 2));
  if (!result.ok) process.exitCode = 1;
} finally {
  database.close();
}

function valueAfter(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : '';
}
