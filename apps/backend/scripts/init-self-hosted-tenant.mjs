import { createPostgresPool } from '../server/db/postgres.js';
import { initializeSelfHostedTenant, parseSelfHostedConfig } from '../server/db/postgres-self-hosted-init.js';

let pool;
try {
  const config = parseSelfHostedConfig(process.env);
  pool = await createPostgresPool(process.env);
  const result = await initializeSelfHostedTenant({ pool, config });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stderr.write(`${error.code || error.message || 'SELF_HOSTED_INITIALIZATION_FAILED'}\n`);
  process.exitCode = 2;
} finally {
  await pool?.end();
}
