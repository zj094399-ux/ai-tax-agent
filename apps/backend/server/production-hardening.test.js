import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const projectRoot = new URL('../../../', import.meta.url);
const execFileAsync = promisify(execFile);

test('production quality gates include linting and a patched PostCSS resolution', async () => {
  const packageJson = JSON.parse(await fs.readFile(new URL('package.json', projectRoot), 'utf8'));
  assert.match(packageJson.scripts?.lint || '', /^eslint\b/);
  assert.match(packageJson.scripts?.['test:ci'] || '', /run lint/);
  assert.ok(packageJson.overrides?.postcss, 'PostCSS must be resolved through a security override');
  const [, major, minor, patch] = packageJson.overrides.postcss.match(/(\d+)\.(\d+)\.(\d+)/) || [];
  assert.ok(Number(major) > 8 || (Number(major) === 8
    && (Number(minor) > 5 || (Number(minor) === 5 && Number(patch) >= 10))));
});

test('production edge uses production certificates, HSTS and expiry monitoring', async () => {
  const nginx = await fs.readFile(
    new URL('apps/backend/deployment/nginx/tax.example.conf', projectRoot),
    'utf8'
  );
  const monitor = await fs.readFile(
    new URL('apps/backend/scripts/check-tls-certificates.sh', projectRoot),
    'utf8'
  );
  await assert.rejects(fs.access(new URL('.github/workflows/production-security-monitor.yml', projectRoot)), { code: 'ENOENT' });
  assert.match(nginx, /Strict-Transport-Security\s+"max-age=31536000; includeSubDomains"\s+always/);
  assert.match(nginx, /live\/tax\.example\/fullchain\.pem/);
  assert.match(nginx, /live\/app\.tax\.example\/fullchain\.pem/);
  assert.match(monitor, /openssl x509 -checkend/);
  assert.match(monitor, /exec "\$0" --remote/);
});

test('certificate monitor reports a stable diagnostic when a remote certificate cannot be fetched', async () => {
  const script = fileURLToPath(new URL('apps/backend/scripts/check-tls-certificates.sh', projectRoot));
  await assert.rejects(
    execFileAsync('bash', [script, '--remote'], {
      env: { ...process.env, TLS_CERT_DOMAINS: '127.0.0.1' }
    }),
    (error) => String(error.stderr || '').includes('TLS_CERTIFICATE_FETCH_FAILED domain=127.0.0.1')
  );
});

test('production environment template declares security and retention controls', async () => {
  const env = await fs.readFile(new URL('apps/backend/.env.example', projectRoot), 'utf8');
  for (const name of [
    'EXTERNAL_CAPABILITY_POLICY',
    'TRUSTED_WEB_ORIGINS',
    'AUDIT_RETENTION_DAYS',
    'LOG_RETENTION_DAYS',
    'DOCKER_LOGGING_DRIVER',
    'CENTRAL_LOGGING_PROVIDER',
    'SECRET_ROTATION_DAYS',
    'ALERT_PROVIDER',
    'ALERT_WEBHOOK_URL_REF',
    'ALERT_WEBHOOK_APPROVED_HOSTNAMES',
    'ALERT_PROVIDER_TIMEOUT_MS',
    'ALERT_PROVIDER_MAX_RETRIES',
    'MODEL_GATEWAY_ENABLED',
    'OCR_PROVIDER',
    'OCR_ENDPOINT',
    'OCR_PROVIDER_TIMEOUT_MS',
    'OCR_PROVIDER_MAX_RETRIES',
    'ATTACHMENT_STORAGE_PROVIDER',
    'T77_SECRET_HOST_PATH',
    'ATTACHMENT_DOWNLOAD_SIGNING_KEY_REF',
    'OBJECT_STORAGE_ENDPOINT',
    'OBJECT_STORAGE_BUCKET',
    'OBJECT_STORAGE_PROVIDER_TIMEOUT_MS',
    'OBJECT_STORAGE_PROVIDER_MAX_RETRIES',
    'ALERT_PROVIDER_PRODUCTION_VALIDATED',
    'ALERT_PROVIDER_VALIDATION_EVIDENCE_ID',
    'OCR_PROVIDER_PRODUCTION_VALIDATED',
    'OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED',
    'CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED',
    'ENTERPRISE_MESSAGING_PROVIDER_PRODUCTION_VALIDATED',
    'FEISHU_VERIFICATION_TOKEN',
    'FEISHU_ENCRYPT_KEY',
    'DINGTALK_CALLBACK_SECRET'
  ]) {
    assert.match(env, new RegExp(`^${name}=`, 'm'));
  }
  assert.match(env, /^EXTERNAL_CAPABILITY_POLICY=deferred$/m);
  assert.match(env, /^MODEL_PROVIDER=disabled$/m);
  assert.match(env, /^MODEL_GATEWAY_ENABLED=false$/m);
  assert.match(env, /^OCR_PROVIDER=disabled$/m);
  assert.match(env, /^SEARCH_EXECUTION_ENABLED=false$/m);
  assert.match(env, /^ATTACHMENT_STORAGE_PROVIDER=tencent_cos$/m);
  assert.match(env, /^ALERT_PROVIDER=https_webhook$/m);
  assert.match(env, /^CENTRAL_LOGGING_PROVIDER=tencent_cls_loglistener$/m);
  assert.match(env, /^DOCKER_LOGGING_DRIVER=json-file$/m);
  assert.doesNotMatch(env, /^CENTRAL_LOGGING_(?:CREDENTIAL|ENDPOINT)/m);
  assert.doesNotMatch(env, /^ALERT_WEBHOOK_URL=/m);
});
