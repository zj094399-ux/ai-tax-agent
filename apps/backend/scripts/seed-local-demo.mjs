import {createPostgresPool} from '../server/db/postgres.js';
import {initializeSelfHostedTenant,parseSelfHostedConfig} from '../server/db/postgres-self-hosted-init.js';
const env = process.env;
if (env.DATABASE_URL || env.POSTGRES_URL || env.NODE_ENV !== 'development' || env.POSTGRES_DB !== 'tax_demo' ||
    env.POSTGRES_HOST !== 'postgres' || env.POSTGRES_USER !== 'tax_demo') {
  throw new Error('DEMO_DATABASE_REQUIRED');
}
const config = parseSelfHostedConfig({
  PLATFORM_ADMIN_USERNAME:env.PLATFORM_ADMIN_USERNAME,
  PLATFORM_ADMIN_INITIAL_PASSWORD:env.PLATFORM_ADMIN_INITIAL_PASSWORD,
  SELF_HOSTED_TENANT_ID:'tenant_demo', SELF_HOSTED_TENANT_NAME:'演示机构',
  SELF_HOSTED_ENTERPRISE_ID:'enterprise_demo', SELF_HOSTED_ENTERPRISE_NAME:'虚构示例企业',
  SELF_HOSTED_ADMIN_USERNAME:'agency_demo', SELF_HOSTED_ADMIN_INITIAL_PASSWORD:env.ADMIN_INITIAL_PASSWORD,
  SELF_HOSTED_CUSTOMER_USERNAME:'customer_demo', SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD:env.CUSTOMER_INITIAL_PASSWORD
});
const pool = await createPostgresPool(env);
try {
  const result = await initializeSelfHostedTenant({pool,config,onlyIfEmpty:true});
  console.log(result.skipped ? '已有机构，跳过演示数据初始化' : '演示账号已创建');
} finally { await pool.end(); }
