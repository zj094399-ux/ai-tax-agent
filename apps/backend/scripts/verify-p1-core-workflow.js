import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openFoundationDatabase } from '../server/db/connection.js';
import { StructuredStoreRepository } from '../server/repositories/structured-store-repository.js';
import { verifyP1Database } from './migrate-p1-core-workflow.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const targetFile = path.resolve(valueAfter('--target') || path.join(root, 'data', 'p1-core-workflow.sqlite'));
const database = openFoundationDatabase(targetFile);
try {
  const result = verifyP1Database(database, new StructuredStoreRepository(database));
  console.log(JSON.stringify({ targetFile, ...result }, null, 2));
  if (!result.ok) process.exitCode = 1;
} finally {
  database.close();
}

function valueAfter(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : '';
}
