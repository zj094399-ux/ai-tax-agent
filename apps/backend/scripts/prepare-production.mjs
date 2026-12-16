import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSelfHostedConfig } from '../server/db/postgres-self-hosted-init.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const envFile = path.join(root, '.env.production.local');
const credentialsDir = process.env.CREDENTIALS_DIR
  ? path.resolve(process.env.CREDENTIALS_DIR)
  : path.join(root, 'credentials');
const credentialsFile = path.join(credentialsDir, 'initial-credentials.txt');

if (String(process.env.STORAGE_DRIVER || '').trim().toLowerCase() !== 'postgres') {
  throw new Error('POSTGRES_PRODUCTION_REQUIRED');
}

for (const name of ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD']) {
  if (!String(process.env[name] || '').trim()) throw new Error(`${name}_REQUIRED`);
}

const tokenSecret = process.env.TOKEN_SECRET || crypto.randomBytes(48).toString('base64url');
const apiKey = process.env.API_KEY || crypto.randomBytes(32).toString('base64url');
const config = parseSelfHostedConfig(process.env);
const persistedEnvironment = {
  NODE_ENV: 'production',
  NODE_NO_WARNINGS: '1',
  PORT: process.env.PORT || '3001',
  STORAGE_DRIVER: 'postgres',
  POSTGRES_HOST: process.env.POSTGRES_HOST,
  POSTGRES_PORT: process.env.POSTGRES_PORT,
  POSTGRES_DB: process.env.POSTGRES_DB,
  POSTGRES_USER: process.env.POSTGRES_USER,
  POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD,
  POSTGRES_SSL: process.env.POSTGRES_SSL || 'false',
  TOKEN_SECRET: tokenSecret,
  API_KEY: apiKey,
  API_EXECUTION_ENABLED: 'false',
  PRODUCTION_READINESS_REQUIRED: 'true',
  SELF_HOSTED_TENANT_ID: config.tenantId,
  SELF_HOSTED_TENANT_NAME: config.tenantName,
  SELF_HOSTED_ENTERPRISE_ID: config.enterpriseId,
  SELF_HOSTED_ENTERPRISE_NAME: config.enterpriseName,
  SELF_HOSTED_ENTERPRISE_TAXPAYER_ID: config.taxpayerIdentifier,
  SELF_HOSTED_ADMIN_ID: config.adminId,
  SELF_HOSTED_ADMIN_USERNAME: config.adminUsername,
  SELF_HOSTED_ADMIN_INITIAL_PASSWORD: config.adminPassword,
  SELF_HOSTED_ADMIN_NAME: config.adminName,
  SELF_HOSTED_CUSTOMER_ID: config.customerId,
  SELF_HOSTED_CUSTOMER_USERNAME: config.customerUsername,
  SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD: config.customerPassword,
  SELF_HOSTED_CUSTOMER_NAME: config.customerName,
  PLATFORM_ADMIN_ID: config.platformAdminId,
  PLATFORM_ADMIN_USERNAME: config.platformAdminUsername,
  PLATFORM_ADMIN_INITIAL_PASSWORD: config.platformAdminPassword,
  PLATFORM_ADMIN_NAME: config.platformAdminName,
  SELF_HOSTED_SESSION_ID: config.sessionId
};

await fs.mkdir(credentialsDir, { recursive: true, mode: 0o700 });
await fs.writeFile(
  envFile,
  Object.entries(persistedEnvironment).map(([name, value]) => `${name}=${dotenvValue(value)}`).join('\n') + '\n',
  { encoding: 'utf8', mode: 0o600 }
);
await fs.writeFile(credentialsFile, [
  '帐灵 PostgreSQL 首次初始化账号',
  `生成时间：${new Date().toISOString()}`,
  '',
  `企业客户：${config.customerUsername} / ${config.customerPassword}`,
  `机构管理员：${config.adminUsername} / ${config.adminPassword}`,
  `平台管理员：${config.platformAdminUsername} / ${config.platformAdminPassword}`,
  '',
  `本地 API Key：${apiKey}`,
  `Token Secret：${tokenSecret}`,
  '',
  '执行 npm run init:self-hosted 初始化 PostgreSQL。',
  '首次登录并修改密码后删除本文件。'
].join('\n'), { encoding: 'utf8', mode: 0o600 });

console.log(`Production configuration written to ${envFile}`);
console.log(`Initial credentials written to ${credentialsFile}`);
console.log('Storage driver: postgres');
console.log('Next step: load .env.production.local and run npm run init:self-hosted');

function dotenvValue(value) {
  return JSON.stringify(String(value ?? ''));
}
