import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore, getReadinessReport } from './logic.js';
import {
  isModelProbeRequiredForReadiness,
  productionEnvironmentIssues,
  runStartupSecurityChecks
} from './providers/config.js';

test('production readiness blocks missing required env without exposing values', () => {
  const env = {
    NODE_ENV: 'production',
    STORAGE_DRIVER: 'postgres'
  };
  const issues = productionEnvironmentIssues(env);
  assert.equal(issues.some((item) => item.code === 'MISSING_DEEPSEEK_API_KEY'), true);
  assert.equal(issues.some((item) => item.code === 'POSTGRES_CONNECTION_ENV_MISSING'), true);
  assert.equal(JSON.stringify(issues).includes('secret-value'), false);
});

test('production readiness requires a valid fail-closed capacity profile', () => {
  const missingProfile = productionEnv();
  delete missingProfile.PRODUCTION_CAPACITY_PROFILE;
  const missingIssues = productionEnvironmentIssues(missingProfile);
  assert.equal(missingIssues.some((item) => item.code === 'PRODUCTION_CAPACITY_PROFILE_REQUIRED'), true);

  const invalidIssues = productionEnvironmentIssues(productionEnv({
    HTTP_ADMISSION_TOTAL_ACTIVE: '11'
  }));
  assert.equal(invalidIssues.some((item) => (
    item.code === 'PRODUCTION_CAPACITY_PROFILE_HTTP_ADMISSION_TOTAL_ACTIVE_INVALID'
  )), true);
  assert.equal(JSON.stringify(invalidIssues).includes('11'), false);

  const validIssues = productionEnvironmentIssues(productionEnv());
  assert.equal(validIssues.some((item) => item.code.startsWith('PRODUCTION_CAPACITY_PROFILE_')), false);
});

test('production readiness blocks default 123456 initial passwords', () => {
  const env = productionEnv({
    CUSTOMER_INITIAL_PASSWORD: '123456'
  });
  const issues = productionEnvironmentIssues(env);
  assert.equal(issues.some((item) => item.code === 'DEFAULT_CUSTOMER_INITIAL_PASSWORD'), true);
  assert.equal(runStartupSecurityChecks({}, env).ok, false);
});

test('production readiness requires a non-default platform administrator credential', () => {
  const missing = productionEnv();
  delete missing.PLATFORM_ADMIN_INITIAL_PASSWORD;
  const missingIssues = productionEnvironmentIssues(missing);
  assert.equal(missingIssues.some((item) => item.code === 'MISSING_PLATFORM_ADMIN_INITIAL_PASSWORD'), true);

  const defaultIssues = productionEnvironmentIssues(productionEnv({
    PLATFORM_ADMIN_USERNAME: 'zhanglingai',
    PLATFORM_ADMIN_INITIAL_PASSWORD: 'Qwer1234'
  }));
  assert.equal(defaultIssues.some((item) => item.code === 'DANGEROUS_PLATFORM_ADMIN_INITIAL_PASSWORD'), true);
  assert.equal(runStartupSecurityChecks({}, productionEnv({
    PLATFORM_ADMIN_USERNAME: 'zhanglingai',
    PLATFORM_ADMIN_INITIAL_PASSWORD: 'Qwer1234'
  })).ok, false);
});

test('production readiness enforces Origin, retention, alert routing and least privilege controls', () => {
  const issues = productionEnvironmentIssues(productionEnv({
    TRUSTED_WEB_ORIGINS: 'http://app.tax.example',
    ALERT_WEBHOOK_URL: 'http://monitor.example/hooks/zhangling',
    DOCKER_LOGGING_DRIVER: 'local',
    AUDIT_RETENTION_DAYS: '30',
    LOG_RETENTION_DAYS: '7',
    SECRET_ROTATION_DAYS: '365',
    POSTGRES_USER: 'postgres'
  }));
  for (const code of [
    'TRUSTED_WEB_ORIGINS_INVALID',
    'ALERT_WEBHOOK_URL_INVALID',
    'CENTRAL_LOGGING_DRIVER_REQUIRED',
    'AUDIT_RETENTION_POLICY_INVALID',
    'LOG_RETENTION_POLICY_INVALID',
    'SECRET_ROTATION_POLICY_INVALID',
    'POSTGRES_SUPERUSER_FORBIDDEN'
  ]) assert.ok(issues.some((item) => item.code === code), code);
});

test('deferred production policy allows disabled paid providers but preserves core gates', () => {
  const env = deferredProductionEnv();
  const issues = productionEnvironmentIssues(env);
  for (const code of [
    'MISSING_DEEPSEEK_API_KEY',
    'MISSING_WECOM_CALLBACK_TOKEN',
    'MISSING_ALERT_WEBHOOK_URL',
    'ALERT_WEBHOOK_URL_INVALID',
    'CENTRAL_LOGGING_DRIVER_REQUIRED'
  ]) assert.equal(issues.some((item) => item.code === code), false, code);
  assert.equal(issues.length, 0);

  const invalidCore = productionEnvironmentIssues({
    ...env,
    AUDIT_RETENTION_DAYS: '30',
    POSTGRES_USER: 'postgres'
  });
  assert.equal(invalidCore.some((item) => item.code === 'AUDIT_RETENTION_POLICY_INVALID'), true);
  assert.equal(invalidCore.some((item) => item.code === 'POSTGRES_SUPERUSER_FORBIDDEN'), true);
});

test('real attachment uploads require a validated server-side security scanner', () => {
  const blocked = productionEnvironmentIssues(deferredProductionEnv({
    REAL_ATTACHMENT_UPLOAD_ENABLED: 'true',
    ATTACHMENT_SECURITY_SCAN_ENABLED: 'false',
    ATTACHMENT_SECURITY_SCAN_PROVIDER: 'disabled'
  }));
  for (const code of [
    'ATTACHMENT_SECURITY_SCAN_REQUIRED',
    'ATTACHMENT_SECURITY_SCAN_PROVIDER_INVALID',
    'ATTACHMENT_SECURITY_SCAN_TIMEOUT_INVALID',
    'ATTACHMENT_SECURITY_SCAN_RETRY_POLICY_INVALID',
    'ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_REQUIRED'
  ]) assert.equal(blocked.some((item) => item.code === code), true, code);

  const validated = productionEnvironmentIssues(deferredProductionEnv({
    REAL_ATTACHMENT_UPLOAD_ENABLED: 'true',
    ATTACHMENT_SECURITY_SCAN_ENABLED: 'true',
    ATTACHMENT_SECURITY_SCAN_PROVIDER: 'clamav',
    ATTACHMENT_SECURITY_SCAN_TIMEOUT_MS: '10000',
    ATTACHMENT_SECURITY_SCAN_MAX_RETRIES: '0',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED: 'true',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID:
      'clamav-probe-123e4567-e89b-42d3-a456-426614174000',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_REF:
      'file:attachment-security-scan-validation-evidence',
    CLAMAV_SOCKET_PATH: '/run/clamav/clamd.ctl',
    CLAMAV_SOCKET_GID: '23001',
    CLAMAV_HOST: '',
    CLAMAV_PORT: '',
    CLAMAV_SOCKET_TIMEOUT_MS: '8000',
    CLAMAV_MAX_STREAM_BYTES: '1048576'
  }));
  for (const code of [
    'ATTACHMENT_SECURITY_SCAN_REQUIRED',
    'ATTACHMENT_SECURITY_SCAN_PROVIDER_INVALID',
    'ATTACHMENT_SECURITY_SCAN_TIMEOUT_INVALID',
    'ATTACHMENT_SECURITY_SCAN_RETRY_POLICY_INVALID',
    'ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_REQUIRED',
    'CLAMAV_SOCKET_PATH_INVALID',
    'CLAMAV_SOCKET_GID_INVALID',
    'CLAMAV_TCP_TRANSPORT_FORBIDDEN',
    'CLAMAV_SOCKET_TIMEOUT_INVALID',
    'CLAMAV_MAX_STREAM_BYTES_INVALID'
  ]) assert.equal(validated.some((item) => item.code === code), false, code);

  const restrictedFile = productionEnvironmentIssues(deferredProductionEnv({
    REAL_ATTACHMENT_UPLOAD_ENABLED: 'true',
    ATTACHMENT_STORAGE_PROVIDER: 'postgres_object_store',
    OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED: 'true',
    OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID: 'postgres-object-store-v1',
    ATTACHMENT_SECURITY_SCAN_ENABLED: 'true',
    ATTACHMENT_SECURITY_SCAN_PROVIDER: 'restricted_file',
    ATTACHMENT_SECURITY_SCAN_TIMEOUT_MS: '10000',
    ATTACHMENT_SECURITY_SCAN_MAX_RETRIES: '0',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED: 'true',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID: 'restricted-file-v1',
    ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_REF: '',
    CLAMAV_SOCKET_PATH: '',
    CLAMAV_SOCKET_GID: '',
    CLAMAV_HOST: '',
    CLAMAV_PORT: '',
    CLAMAV_SOCKET_TIMEOUT_MS: '8000',
    CLAMAV_MAX_STREAM_BYTES: '1048576'
  }));
  for (const code of [
    'ATTACHMENT_SECURITY_SCAN_PROVIDER_INVALID',
    'ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_REQUIRED',
    'ATTACHMENT_SECURITY_SCAN_EVIDENCE_REFERENCE_INVALID',
    'CLAMAV_SOCKET_PATH_INVALID',
    'CLAMAV_SOCKET_GID_INVALID'
  ]) assert.equal(restrictedFile.some((item) => item.code === code), false, code);

  const restrictedFileWithExternalStorage = productionEnvironmentIssues({
    ...deferredProductionEnv({
      REAL_ATTACHMENT_UPLOAD_ENABLED: 'true',
      ATTACHMENT_STORAGE_PROVIDER: 'tencent_cos',
      ATTACHMENT_SECURITY_SCAN_ENABLED: 'true',
      ATTACHMENT_SECURITY_SCAN_PROVIDER: 'restricted_file',
      ATTACHMENT_SECURITY_SCAN_TIMEOUT_MS: '10000',
      ATTACHMENT_SECURITY_SCAN_MAX_RETRIES: '0',
      ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED: 'true',
      ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID: 'restricted-file-v1'
    })
  });
  assert.equal(restrictedFileWithExternalStorage.some((item) => (
    item.code === 'ATTACHMENT_SECURITY_SCAN_PROVIDER_INVALID'
  )), true);
});

test('deferred production policy blocks invalid policy and explicitly enabled providers', () => {
  const invalidPolicy = productionEnvironmentIssues(deferredProductionEnv({
    EXTERNAL_CAPABILITY_POLICY: 'unknown'
  }));
  assert.equal(invalidPolicy.some((item) => item.code === 'EXTERNAL_CAPABILITY_POLICY_INVALID'), true);

  const invalidAlert = productionEnvironmentIssues(deferredProductionEnv({
    ALERT_PROVIDER: 'https_webhook',
    ALERT_WEBHOOK_URL: 'http://monitor.example/hooks/zhangling'
  }));
  assert.equal(invalidAlert.some((item) => item.code === 'ALERT_WEBHOOK_URL_INVALID'), true);

  const unvalidatedAlert = productionEnvironmentIssues(deferredProductionEnv({
    ALERT_PROVIDER: 'https_webhook',
    ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
    ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example'
  }));
  assert.equal(unvalidatedAlert.some((item) => item.code === 'ALERT_PROVIDER_VALIDATION_REQUIRED'), true);

  const validatedAlert = productionEnvironmentIssues(deferredProductionEnv({
    ALERT_PROVIDER: 'https_webhook',
    ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
    ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example',
    ALERT_PROVIDER_PRODUCTION_VALIDATED: 'true',
    ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: 'run-29250000000'
  }));
  assert.equal(validatedAlert.some((item) => item.code === 'ALERT_PROVIDER_VALIDATION_REQUIRED'), false);

  const missingModelKey = productionEnvironmentIssues(deferredProductionEnv({
    MODEL_PROVIDER: 'deepseek',
    MODEL_GATEWAY_ENABLED: 'true',
    DEEPSEEK_API_KEY: ''
  }));
  assert.equal(missingModelKey.some((item) => item.code === 'MISSING_DEEPSEEK_API_KEY'), true);
});

test('production startup accepts a mounted alert credential reference and rejects runtime plaintext', () => {
  const referenceOnly = productionEnv({
    ALERT_WEBHOOK_URL: '',
    ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
    ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example'
  });
  const referenceIssues = productionEnvironmentIssues(referenceOnly);
  for (const code of [
    'MISSING_ALERT_WEBHOOK_URL_REF',
    'ALERT_WEBHOOK_REFERENCE_INVALID',
    'ALERT_WEBHOOK_HOST_ALLOWLIST_INVALID',
    'ALERT_WEBHOOK_PLAINTEXT_FORBIDDEN',
    'ALERT_WEBHOOK_URL_INVALID'
  ]) assert.equal(referenceIssues.some((item) => item.code === code), false, code);
  assert.equal(runStartupSecurityChecks({}, referenceOnly).ok, true);

  const plaintext = productionEnvironmentIssues(productionEnv({
    ALERT_WEBHOOK_URL: 'https://monitor.example/hooks/plaintext',
    ALERT_WEBHOOK_URL_REF: ''
  }));
  assert.equal(plaintext.some((item) => item.code === 'ALERT_WEBHOOK_PLAINTEXT_FORBIDDEN'), true);
  assert.equal(plaintext.some((item) => item.code === 'ALERT_WEBHOOK_REFERENCE_INVALID'), true);
});

test('deferred production policy requires validation evidence before non-model providers activate', () => {
  const scenarios = [
    ['OCR_PROVIDER', 'vendor_ocr', 'OCR_PROVIDER_VALIDATION_REQUIRED'],
    ['SEARCH_EXECUTION_ENABLED', 'true', 'SEARCH_PROVIDER_VALIDATION_REQUIRED'],
    ['ATTACHMENT_STORAGE_PROVIDER', 'cos', 'OBJECT_STORAGE_PROVIDER_VALIDATION_REQUIRED'],
    ['CENTRAL_LOGGING_PROVIDER', 'tencent_cls_loglistener', 'CENTRAL_LOGGING_PROVIDER_VALIDATION_REQUIRED']
  ];
  for (const [name, value, code] of scenarios) {
    const env = deferredProductionEnv({
      [name]: value,
      ...(name === 'CENTRAL_LOGGING_PROVIDER' ? {
        DOCKER_LOGGING_DRIVER: 'json-file'
      } : {})
    });
    assert.equal(productionEnvironmentIssues(env).some((item) => item.code === code), true, code);
  }

  const invalidLoggingDriver = productionEnvironmentIssues(deferredProductionEnv({
    CENTRAL_LOGGING_PROVIDER: 'tencent_cls_loglistener',
    DOCKER_LOGGING_DRIVER: 'local',
    CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED: 'true',
    CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID: 'run-log-test'
  }));
  assert.equal(invalidLoggingDriver.some((item) => item.code === 'CENTRAL_LOGGING_DRIVER_REQUIRED'), true);
});

test('deferred production policy accepts search only after explicit provider validation', () => {
  const issues = productionEnvironmentIssues(deferredProductionEnv({
    SEARCH_EXECUTION_ENABLED: 'true',
    BOCHA_SEARCH_API_KEY: 'test-bocha-key',
    SEARCH_PROVIDER_PRODUCTION_VALIDATED: 'true',
    SEARCH_PROVIDER_VALIDATION_EVIDENCE_ID: 'run-search-test'
  }));
  assert.equal(issues.some((item) => item.code === 'SEARCH_PROVIDER_VALIDATION_REQUIRED'), false);
});

test('deferred production policy validates each configured enterprise messaging channel', () => {
  const partialFeishu = productionEnvironmentIssues(deferredProductionEnv({
    FEISHU_VERIFICATION_TOKEN: 'test-feishu-token'
  }));
  assert.equal(partialFeishu.some((item) => item.code === 'MISSING_FEISHU_ENCRYPT_KEY'), true);

  for (const channel of [
    {
      FEISHU_VERIFICATION_TOKEN: 'test-feishu-token',
      FEISHU_ENCRYPT_KEY: 'test-feishu-encrypt-key'
    },
    {
      DINGTALK_CALLBACK_SECRET: 'test-dingtalk-secret'
    }
  ]) {
    const issues = productionEnvironmentIssues(deferredProductionEnv(channel));
    assert.equal(issues.some((item) => item.code === 'ENTERPRISE_MESSAGING_PROVIDER_VALIDATION_REQUIRED'), true);
  }
});

test('strict production policy also requires validation evidence for configured providers', () => {
  const issues = productionEnvironmentIssues(productionEnv({
    ALERT_PROVIDER_PRODUCTION_VALIDATED: '',
    ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    CENTRAL_LOGGING_PROVIDER: 'tencent_cls_loglistener',
    CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED: '',
    CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    ENTERPRISE_MESSAGING_PROVIDER_PRODUCTION_VALIDATED: '',
    ENTERPRISE_MESSAGING_PROVIDER_VALIDATION_EVIDENCE_ID: ''
  }));
  for (const code of [
    'ALERT_PROVIDER_VALIDATION_REQUIRED',
    'CENTRAL_LOGGING_PROVIDER_VALIDATION_REQUIRED',
    'ENTERPRISE_MESSAGING_PROVIDER_VALIDATION_REQUIRED'
  ]) assert.equal(issues.some((item) => item.code === code), true, code);
});

test('health readiness requires a model probe only when the production policy activates the model', () => {
  assert.equal(isModelProbeRequiredForReadiness(productionEnv()), true);
  assert.equal(isModelProbeRequiredForReadiness(deferredProductionEnv()), false);
  assert.equal(isModelProbeRequiredForReadiness(deferredProductionEnv({
    MODEL_PROVIDER: 'deepseek',
    MODEL_GATEWAY_ENABLED: 'true',
    DEEPSEEK_API_KEY: 'test-deepseek-key'
  })), true);
});

test('production readiness rejects a PostgreSQL superuser embedded in a connection URL', () => {
  const env = productionEnv({
    DATABASE_URL: 'postgresql://postgres@postgres:5432/zhangling'
  });
  delete env.POSTGRES_HOST;
  delete env.POSTGRES_DB;
  delete env.POSTGRES_USER;
  delete env.POSTGRES_PASSWORD;

  const issues = productionEnvironmentIssues(env);
  assert.equal(issues.some((item) => item.code === 'POSTGRES_SUPERUSER_FORBIDDEN'), true);
});

test('api readiness blocks production until a real model probe succeeds', () => {
  const env = productionEnv();
  const blocked = getReadinessReport(createInitialStore(), {
    env,
    storageDriver: 'postgres',
    storageHealth: { ok: true, driver: 'postgres', migrationsReady: true, pgvector: true }
  });
  assert.equal(blocked.checks.find((check) => check.id === 'model_gateway')?.status, 'block');

  const report = getReadinessReport(createInitialStore(), {
    env,
    storageDriver: 'postgres',
    storageHealth: { ok: true, driver: 'postgres', migrationsReady: true, pgvector: true },
    modelProbe: {
      ok: true,
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      latencyMs: 125,
      checkedAt: new Date().toISOString(),
      quotaStatus: 'request_accepted'
    }
  });
  assert.equal(report.summary.block, 0);
  assert.equal(report.checks.find((check) => check.id === 'production_env')?.status, 'pass');
  assert.equal(report.checks.find((check) => check.id === 'postgres_storage')?.status, 'pass');
  assert.equal(report.checks.find((check) => check.id === 'model_gateway')?.status, 'pass');
});

test('deferred readiness warns for a disabled model and blocks only when it is enabled without validation', () => {
  const disabled = getReadinessReport(createInitialStore(), {
    env: deferredProductionEnv(),
    storageDriver: 'postgres',
    storageHealth: { ok: true, driver: 'postgres', migrationsReady: true, pgvector: true }
  });
  assert.equal(disabled.summary.block, 0);
  assert.equal(disabled.checks.find((check) => check.id === 'production_env')?.status, 'pass');
  assert.equal(disabled.checks.find((check) => check.id === 'model_gateway')?.status, 'warn');
  const disabledModel = disabled.checks
    .find((check) => check.id === 'external_capability_interfaces')
    ?.capabilities.find((capability) => capability.capability === 'model');
  assert.equal(disabledModel?.state, 'disabled');
  assert.equal(disabledModel?.releaseImpact, 'warn');

  const enabledEnv = deferredProductionEnv({
    MODEL_PROVIDER: 'deepseek',
    MODEL_GATEWAY_ENABLED: 'true',
    DEEPSEEK_API_KEY: 'test-deepseek-key'
  });
  const enabledWithoutProbe = getReadinessReport(createInitialStore(), {
    env: enabledEnv,
    storageDriver: 'postgres',
    storageHealth: { ok: true, driver: 'postgres', migrationsReady: true, pgvector: true }
  });
  assert.equal(enabledWithoutProbe.checks.find((check) => check.id === 'model_gateway')?.status, 'block');

  const validated = getReadinessReport(createInitialStore(), {
    env: enabledEnv,
    storageDriver: 'postgres',
    storageHealth: { ok: true, driver: 'postgres', migrationsReady: true, pgvector: true },
    modelProbe: {
      ok: true,
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      latencyMs: 100,
      checkedAt: new Date().toISOString(),
      quotaStatus: 'request_accepted'
    }
  });
  const validatedModel = validated.checks
    .find((check) => check.id === 'external_capability_interfaces')
    ?.capabilities.find((capability) => capability.capability === 'model');
  assert.equal(validated.checks.find((check) => check.id === 'model_gateway')?.status, 'pass');
  assert.equal(validatedModel?.state, 'available');
  assert.equal(validatedModel?.activationAllowed, true);
});

test('readiness exposes secret-free external capability interface states', () => {
  const secret = 'fictional-capability-secret';
  const report = getReadinessReport(createInitialStore(), {
    env: {
      MODEL_PROVIDER: 'deepseek',
      DEEPSEEK_API_KEY: secret,
      OCR_PROVIDER: 'disabled',
      ATTACHMENT_STORAGE_PROVIDER: 'local_filesystem',
      ALERT_PROVIDER: 'disabled',
      CENTRAL_LOGGING_PROVIDER: 'disabled'
    }
  });
  const check = report.checks.find((item) => item.id === 'external_capability_interfaces');
  assert.ok(check);
  assert.equal(Array.isArray(check.capabilities), true);
  assert.equal(check.capabilities.some((item) => item.capability === 'ocr'), true);
  assert.equal(JSON.stringify(check).includes(secret), false);
  assert.equal(check.status, 'warn');
});

function productionEnv(overrides = {}) {
  return {
    NODE_ENV: 'production',
    EXTERNAL_CAPABILITY_POLICY: 'strict',
    PRODUCTION_READINESS_REQUIRED: 'true',
    PRODUCTION_CAPACITY_PROFILE: 'limited_2vcpu',
    HTTP_ADMISSION_TOTAL_ACTIVE: '10',
    HTTP_ADMISSION_STANDARD_ACTIVE: '8',
    HTTP_ADMISSION_QUEUE_MAX: '20',
    HTTP_ADMISSION_QUEUE_TIMEOUT_MS: '3000',
    HTTP_ADMISSION_RETRY_AFTER_SECONDS: '5',
    LAUNCH_MAX_ORGANIZATIONS: '5',
    LAUNCH_MAX_CUSTOMER_ACCOUNTS_PER_ORG: '100',
    LAUNCH_MAX_FINANCE_USERS_PER_ORG: '5',
    REAL_ATTACHMENT_UPLOAD_ENABLED: 'false',
    STORAGE_DRIVER: 'postgres',
    POSTGRES_HOST: 'postgres',
    POSTGRES_DB: 'zhangling',
    POSTGRES_USER: 'zhangling',
    POSTGRES_PASSWORD: 'not-a-real-password',
    ENCRYPTION_KEY: 'test-encryption-key-with-at-least-32-chars',
    TOKEN_SECRET: 'test-token-secret-with-at-least-32-chars',
    CUSTOMER_INITIAL_PASSWORD: 'CustomerProdReadyTest!',
    SERVICE_INITIAL_PASSWORD: 'ServiceProdReadyTest!',
    ADMIN_INITIAL_PASSWORD: 'AdminProdReadyTest!',
    PLATFORM_ADMIN_USERNAME: 'platform-admin',
    PLATFORM_ADMIN_INITIAL_PASSWORD: 'PlatformProdReadyTest!',
    DEEPSEEK_API_KEY: 'test-deepseek-key',
    WECOM_CALLBACK_TOKEN: 'test-wecom-token',
    WECOM_CALLBACK_ENCODING_AES_KEY: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
    WECOM_CORP_TENANT_MAP: '{"corpid":"tenant_demo"}',
    WECOM_GROUP_COMPANY_MAP: '{"chatid":{"tenantId":"tenant_demo","enterpriseId":"enterprise_demo"}}',
    IM_REPLAY_HMAC_SECRET: 'test-im-replay-secret-with-at-least-32-chars',
    ENTERPRISE_MESSAGING_PROVIDER_PRODUCTION_VALIDATED: 'true',
    ENTERPRISE_MESSAGING_PROVIDER_VALIDATION_EVIDENCE_ID: 'run-message-test',
    TRUSTED_WEB_ORIGINS: 'https://app.tax.example,https://www.tax.example',
    ALERT_WEBHOOK_URL_REF: 'file:alert-webhook-url',
    ALERT_WEBHOOK_APPROVED_HOSTNAMES: 'monitor.example',
    ALERT_PROVIDER_PRODUCTION_VALIDATED: 'true',
    ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: 'run-alert-test',
    CENTRAL_LOGGING_PROVIDER: 'tencent_cls_loglistener',
    CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED: 'true',
    CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID: 'run-log-test',
    DOCKER_LOGGING_DRIVER: 'json-file',
    AUDIT_RETENTION_DAYS: '2555',
    LOG_RETENTION_DAYS: '90',
    SECRET_ROTATION_DAYS: '90',
    ...overrides
  };
}

function deferredProductionEnv(overrides = {}) {
  return productionEnv({
    EXTERNAL_CAPABILITY_POLICY: 'deferred',
    MODEL_PROVIDER: 'disabled',
    MODEL_GATEWAY_ENABLED: 'false',
    DEEPSEEK_API_KEY: '',
    WECOM_CALLBACK_TOKEN: '',
    WECOM_CALLBACK_ENCODING_AES_KEY: '',
    WECOM_CORP_TENANT_MAP: '',
    WECOM_GROUP_COMPANY_MAP: '',
    ENTERPRISE_MESSAGING_PROVIDER_PRODUCTION_VALIDATED: 'false',
    ENTERPRISE_MESSAGING_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    ALERT_PROVIDER: 'disabled',
    ALERT_WEBHOOK_URL: '',
    ALERT_PROVIDER_PRODUCTION_VALIDATED: 'false',
    ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    CENTRAL_LOGGING_PROVIDER: 'disabled',
    CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED: 'false',
    CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID: '',
    DOCKER_LOGGING_DRIVER: 'local',
    ...overrides
  });
}
