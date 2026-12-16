import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { createPostgresPool } from '../server/db/postgres.js';
import { hashAuthToken } from '../server/security/credentials.js';

export function buildCapacityIdentitySeeds({
  count,
  organizationId,
  enterpriseId,
  tokenSecret,
  createdAt = new Date().toISOString(),
  randomToken = () => crypto.randomBytes(32).toString('base64url')
}) {
  const total = Number(count);
  if (!Number.isInteger(total) || total < 1 || total > 1000) throw new Error('CAPACITY_USER_COUNT_INVALID');
  if (!organizationId || !enterpriseId) throw new Error('CAPACITY_SCOPE_REQUIRED');
  if (String(tokenSecret || '').length < 32) throw new Error('CAPACITY_TOKEN_SECRET_INVALID');
  const expiresAt = new Date(Date.parse(createdAt) + 60 * 60 * 1000).toISOString();
  return Array.from({ length: total }, (_, index) => {
    const token = randomToken();
    return {
      index,
      userId: `capacity_customer_${index}`,
      username: `capacity_customer_${index}`,
      authSessionId: `capacity_auth_${index}`,
      conversationId: `capacity_session_${index}`,
      organizationId,
      enterpriseId,
      token,
      tokenHash: hashAuthToken(token, tokenSecret),
      createdAt,
      expiresAt
    };
  });
}

async function main() {
  if (process.env.NODE_ENV !== 'test' || process.env.ZHANGLING_DEPLOYMENT_TARGET !== 'local-capacity') {
    throw new Error('CAPACITY_SEED_ENVIRONMENT_BLOCKED');
  }
  const organizationId = process.env.CAPACITY_ORGANIZATION_ID || 'tenant_capacity';
  const enterpriseId = process.env.CAPACITY_ENTERPRISE_ID || 'enterprise_capacity';
  const baseCustomerId = process.env.CAPACITY_BASE_CUSTOMER_ID || 'user_tenant_capacity_customer';
  const seeds = buildCapacityIdentitySeeds({
    count: process.env.CAPACITY_USER_COUNT || 100,
    organizationId,
    enterpriseId,
    tokenSecret: process.env.TOKEN_SECRET
  });
  const pool = await createPostgresPool(process.env);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope', 'migration', true)");
    const base = await client.query(
      'SELECT password_hash FROM users WHERE organization_id=$1 AND id=$2',
      [organizationId, baseCustomerId]
    );
    if (!base.rows[0]?.password_hash) throw new Error('CAPACITY_BASE_CUSTOMER_NOT_FOUND');
    for (const seed of seeds) {
      await insertIdentity(client, seed, base.rows[0].password_hash);
    }
    await client.query('COMMIT');
    process.stdout.write(`${JSON.stringify({
      count: seeds.length,
      tokens: seeds.map((seed) => seed.token),
      conversationIds: seeds.map((seed) => seed.conversationId)
    })}\n`);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

async function insertIdentity(client, seed, passwordHash) {
  await client.query(
    `INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,'active',$6,$6)`,
    [seed.userId, seed.organizationId, seed.username, passwordHash, `容量客户${seed.index}`, seed.createdAt]
  );
  await client.query(
    `INSERT INTO user_profiles (
       user_id,organization_id,legacy_role,role_label,company,enterprise_id,password_changed_at,metadata
     ) VALUES ($1,$2,'customer','企业客户','容量验收客户',$3,$4,'{"mustChangePassword":false}')`,
    [seed.userId, seed.organizationId, seed.enterpriseId, seed.createdAt]
  );
  await client.query(
    `INSERT INTO rbac_user_roles (organization_id,user_id,role_id,created_at,created_by)
     SELECT $1,$2,id,$3,$2 FROM rbac_roles WHERE name='enterprise_user'`,
    [seed.organizationId, seed.userId, seed.createdAt]
  );
  await client.query(
    `INSERT INTO user_enterprise_access (
       id,organization_id,user_id,enterprise_id,access_level,created_at,created_by
     ) VALUES ($1,$2,$3,$4,'write',$5,$3)`,
    [`access_${seed.userId}_${seed.enterpriseId}`, seed.organizationId, seed.userId, seed.enterpriseId, seed.createdAt]
  );
  await client.query(
    `INSERT INTO sessions (
       id,organization_id,user_id,token_hash,status,expires_at,created_at,authentication_level,mfa_attempt_count
     ) VALUES ($1,$2,$3,$4,'active',$5,$6,'full',0)`,
    [seed.authSessionId, seed.organizationId, seed.userId, seed.tokenHash, seed.expiresAt, seed.createdAt]
  );
  await client.query(
    `INSERT INTO conversations (id,organization_id,enterprise_id,created_by,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'active',$5,$5)`,
    [seed.conversationId, seed.organizationId, seed.enterpriseId, seed.userId, seed.createdAt]
  );
  await client.query(
    `INSERT INTO conversation_profiles (
       conversation_id,organization_id,enterprise_id,customer_user_id,customer_snapshot,current_intent,workflow_state,metadata
     ) VALUES ($1,$2,$3,$4,$5,'idle','等待客户输入','{}')`,
    [seed.conversationId, seed.organizationId, seed.enterpriseId, seed.userId,
      JSON.stringify({ name: `容量客户${seed.index}`, company: '容量验收客户' })]
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.code || error.message || 'CAPACITY_SEED_FAILED'}\n`);
    process.exitCode = 1;
  });
}
