import fs from 'node:fs/promises';
import path from 'node:path';
import { createEncryptedPostgresBackup } from '../server/db/postgres-backup.js';
import { openFoundationDatabase } from '../server/db/connection.js';
import { createPostgresPool } from '../server/db/postgres.js';

const reasonArgument = process.argv.find((value) => value.startsWith('--reason='));
const reason = reasonArgument ? reasonArgument.slice('--reason='.length) : 'manual';

if (String(process.env.STORAGE_DRIVER || 'sqlite').toLowerCase() === 'postgres') {
  const pool = await createPostgresPool(process.env);
  try {
    const result = await createEncryptedPostgresBackup({ pool, environment: process.env, reason });
    console.log(JSON.stringify(result));
  } finally {
    await pool.end();
  }
} else {
  const source = path.resolve(process.env.SQLITE_DATABASE_PATH || 'data/ai-tax-employee.sqlite');
  const destination = path.resolve(
    process.argv.find((value) => !value.startsWith('--'))
      || `backups/ai-tax-employee-${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`
  );
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const database = openFoundationDatabase(source);
  try {
    database.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`);
    console.log(JSON.stringify({ ok: true, destination, driver: 'sqlite' }));
  } finally {
    database.close();
  }
}
