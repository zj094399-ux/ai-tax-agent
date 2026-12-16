import crypto from 'node:crypto';
import { applyPostgresMigrations } from '../server/db/postgres-schema.js';
import { createPostgresPool } from '../server/db/postgres.js';
import { PostgresLifecycleRepository } from '../server/repositories/postgres-lifecycle-repository.js';
import { hashPassword } from '../server/security/credentials.js';

let pool;
try {
  if (String(process.env.STORAGE_DRIVER || '').toLowerCase() !== 'postgres') {
    throw codedError('POSTGRES_STORAGE_REQUIRED');
  }
  pool = await createPostgresPool(process.env);
  await applyPostgresMigrations(pool);
  const repository = new PostgresLifecycleRepository(pool);
  const jobs = await repository.runCleanup({
    timestamp: new Date().toISOString(),
    limit: Math.min(100, Math.max(1, Number(process.env.LIFECYCLE_CLEANUP_BATCH_SIZE || 50))),
    passwordHash: hashPassword(crypto.randomBytes(36).toString('base64url'))
  });
  const backlog = await repository.getCleanupBacklog({
    timestamp: new Date().toISOString()
  });
  const summary = {
    ok: jobs.every((job) => job.status === 'completed'),
    processed: jobs.length,
    completed: jobs.filter((job) => job.status === 'completed').length,
    failed: jobs.filter((job) => job.status === 'failed').length,
    backlog,
    alertRequired: backlog.total > 0 || jobs.some((job) => job.status === 'failed'),
    evidenceDigests: jobs.map((job) => job.evidenceDigest).filter(Boolean),
    timestamp: new Date().toISOString()
  };
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (!summary.ok || summary.alertRequired) process.exitCode = 2;
} catch (error) {
  process.stderr.write(`${error.code || error.message || 'LIFECYCLE_CLEANUP_FAILED'}\n`);
  process.exitCode = 2;
} finally {
  await pool?.end();
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
