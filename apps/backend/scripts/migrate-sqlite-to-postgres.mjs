import path from 'node:path';
import { createPostgresPool } from '../server/db/postgres.js';
import { createEncryptedPostgresBackup } from '../server/db/postgres-backup.js';
import { migrateSqliteToPostgres } from '../server/db/sqlite-postgres-migration.js';

const sourceArgument = process.argv.find((value) => value.startsWith('--source='));
const sourceFile = sourceArgument ? path.resolve(sourceArgument.slice('--source='.length)) : '';
const execute = process.argv.includes('--execute');
let pool = null;
try {
  if (execute) {
    pool = await createPostgresPool(process.env);
    await createEncryptedPostgresBackup({
      pool,
      environment: process.env,
      reason: 'pre-migration'
    });
  }
  const report = await migrateSqliteToPostgres({ sourceFile, pool, dryRun: !execute });
  console.log(JSON.stringify(report, null, 2));
} finally {
  await pool?.end();
}
