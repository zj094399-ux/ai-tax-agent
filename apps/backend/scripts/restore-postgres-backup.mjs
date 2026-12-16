import { createPostgresPool } from '../server/db/postgres.js';
import { restoreEncryptedPostgresBackup } from '../server/db/postgres-backup.js';

const manifestArgument = process.argv.find((value) => value.startsWith('--manifest='));
const manifestPath = manifestArgument ? manifestArgument.slice('--manifest='.length) : '';
if (!manifestPath) throw new Error('BACKUP_MANIFEST_REQUIRED');

const pool = await createPostgresPool(process.env);
try {
  const result = await restoreEncryptedPostgresBackup({
    manifestPath,
    pool,
    environment: process.env
  });
  console.log(JSON.stringify(result));
} finally {
  await pool.end();
}
