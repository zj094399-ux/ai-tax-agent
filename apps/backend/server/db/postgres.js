import { incrementMetric, structuredLog } from '../observability/runtime.js';

const DEFAULT_POOL_SIZE = 5;
const CONNECTION_TIMEOUT_MS = 3000;
const IDLE_TIMEOUT_MS = 30000;

let PgPool = null;

export function getPostgresConfig(env = process.env) {
  const connectionString = env.DATABASE_URL || env.POSTGRES_URL || '';
  const host = env.POSTGRES_HOST || '';
  const database = env.POSTGRES_DB || '';
  const user = env.POSTGRES_USER || '';
  const password = env.POSTGRES_PASSWORD || '';
  const port = Number(env.POSTGRES_PORT || 5432);

  return {
    connectionString,
    host,
    database,
    user,
    password,
    port,
    max: Number(env.POSTGRES_POOL_MAX || DEFAULT_POOL_SIZE),
    ssl: parseSslMode(env.POSTGRES_SSL)
  };
}

export function hasPostgresConnectionConfig(config = getPostgresConfig()) {
  return Boolean(config.connectionString || (config.host && config.database && config.user && config.password));
}

export async function createPostgresPool(env = process.env) {
  const config = getPostgresConfig(env);
  if (!hasPostgresConnectionConfig(config)) {
    const error = new Error('POSTGRES_CONNECTION_NOT_CONFIGURED');
    error.code = error.message;
    throw error;
  }

  const Pool = await loadPgPool();
  const poolConfig = config.connectionString
    ? { connectionString: config.connectionString }
    : {
        host: config.host,
        port: config.port,
        database: config.database,
        user: config.user,
        password: config.password
      };

  const pool = new Pool({
    ...poolConfig,
    max: config.max,
    ssl: config.ssl,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: IDLE_TIMEOUT_MS
  });
  pool.on('error', (error) => {
    incrementMetric('database_error_total');
    structuredLog('postgres_pool_error', {
      operation: 'postgres.pool',
      resultStatus: 'failed',
      errorCode: String(error?.code || 'POSTGRES_POOL_ERROR'),
      errorSummary: String(error?.message || 'PostgreSQL pool error'),
      errorStack: String(error?.stack || '')
    });
  });
  return pool;
}

export async function checkPostgresHealth(pool) {
  const client = await pool.connect();
  try {
    const result = await client.query(`
      SELECT
        current_database() AS database_name,
        EXISTS (
          SELECT 1
          FROM pg_extension
          WHERE extname = 'vector'
        ) AS vector_enabled,
        (
          SELECT COUNT(*)
          FROM information_schema.tables
          WHERE table_schema = 'public'
            AND table_name = 'schema_migrations'
        ) AS migration_table_count
    `);
    const migrationCount = Number(result.rows[0]?.migration_table_count || 0);
    return {
      ok: true,
      database: result.rows[0]?.database_name || 'unknown',
      pgvector: Boolean(result.rows[0]?.vector_enabled),
      migrationsReady: migrationCount === 1
    };
  } finally {
    client.release();
  }
}

async function loadPgPool() {
  if (PgPool) return PgPool;
  try {
    const pg = await import('pg');
    PgPool = pg.Pool;
    return PgPool;
  } catch (error) {
    const wrapped = new Error('POSTGRES_DRIVER_NOT_INSTALLED');
    wrapped.code = wrapped.message;
    wrapped.cause = error;
    throw wrapped;
  }
}

function parseSslMode(value) {
  const normalized = String(value || '').toLowerCase();
  if (!normalized || normalized === 'false' || normalized === 'disable') return undefined;
  if (normalized === 'true' || normalized === 'require') {
    return { rejectUnauthorized: true };
  }
  if (normalized === 'no-verify') {
    return { rejectUnauthorized: false };
  }
  return undefined;
}
