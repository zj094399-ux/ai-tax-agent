import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLoginAttemptKeys } from './security/login-protection.js';
import { productionEnvironmentIssues } from './providers/config.js';

test('T41 login protection builds HMAC-only pair, account and IP controls', () => {
  const keys = buildLoginAttemptKeys({
    remoteAddress: '203.0.113.10',
    username: 'Customer_A',
    secret: 'test-login-limit-secret'
  });
  assert.deepEqual(keys.map((item) => item.scope), ['pair', 'account', 'ip']);
  assert.deepEqual(keys.map((item) => item.maxFailures), [5, 10, 30]);
  assert.equal(keys.every((item) => /^[a-f0-9]{64}$/.test(item.keyHash)), true);
  assert.equal(JSON.stringify(keys).includes('203.0.113.10'), false);
  assert.equal(JSON.stringify(keys).toLowerCase().includes('customer_a'), false);
  assert.deepEqual(keys.map((item) => item.clearOnSuccess), [true, true, false]);
});

test('T41 production gate blocks weak login-limit or missing IM replay secrets when those interfaces are configured', () => {
  const base = productionEnv();
  const weakLoginSecret = productionEnvironmentIssues({ ...base, LOGIN_RATE_LIMIT_SECRET: 'short' });
  assert.equal(weakLoginSecret.some((item) => item.code === 'LOGIN_RATE_LIMIT_SECRET_TOO_SHORT'), true);

  const configuredIm = productionEnvironmentIssues({
    ...base,
    WECOM_CALLBACK_TOKEN: 'fictional-token',
    WECOM_CALLBACK_ENCODING_AES_KEY: 'fictional-encoding-key',
    WECOM_CORP_TENANT_MAP: '{}',
    WECOM_GROUP_COMPANY_MAP: '{}'
  });
  assert.equal(configuredIm.some((item) => item.code === 'IM_REPLAY_HMAC_SECRET_TOO_SHORT'), true);
});

function productionEnv() {
  return {
    NODE_ENV: 'production', PRODUCTION_READINESS_REQUIRED: 'true',
    EXTERNAL_CAPABILITY_POLICY: 'deferred', STORAGE_DRIVER: 'postgres',
    POSTGRES_HOST: 'db', POSTGRES_DB: 'zhangling', POSTGRES_USER: 'app_user', POSTGRES_PASSWORD: 'fictional',
    ENCRYPTION_KEY: 'e'.repeat(32), TOKEN_SECRET: 't'.repeat(32),
    CUSTOMER_INITIAL_PASSWORD: 'CustomerSafe2026', SERVICE_INITIAL_PASSWORD: 'ServiceSafe2026',
    ADMIN_INITIAL_PASSWORD: 'AdminSafe2026', PLATFORM_ADMIN_USERNAME: 'zhanglingai',
    PLATFORM_ADMIN_INITIAL_PASSWORD: 'PlatformSafe2026', TRUSTED_WEB_ORIGINS: 'https://app.example.test',
    AUDIT_RETENTION_DAYS: '2555', LOG_RETENTION_DAYS: '90', SECRET_ROTATION_DAYS: '90',
    PRODUCTION_CAPACITY_PROFILE: 'limited-2c4g', MODEL_PROVIDER: 'disabled', MODEL_GATEWAY_ENABLED: 'false',
    ALERT_PROVIDER: 'disabled', CENTRAL_LOGGING_PROVIDER: 'disabled'
  };
}
