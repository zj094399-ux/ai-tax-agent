import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { getExternalCapabilityStatuses } from './providers/external-capabilities.js';
import { buildTrustedAccessContext, PERMISSIONS } from './security/access-context.js';
import { createInitialStore } from './logic.js';

const repositoryRoot = new URL('../../../../', import.meta.url);
const projectRoot = new URL('../../../', import.meta.url);

test('T78 production template and compose wire DeepSeek, Bocha and Tencent OCR server-side only', async () => {
  const [env, compose, workflow, validator] = await Promise.all([
    fs.readFile(new URL('apps/backend/.env.example', projectRoot), 'utf8'),
    fs.readFile(new URL('apps/backend/docker-compose.yml', projectRoot), 'utf8'),
    fs.readFile(new URL('.github/workflows/production-release.yml', repositoryRoot), 'utf8'),
    fs.readFile(new URL('apps/backend/scripts/validate-t77-production-config.sh', projectRoot), 'utf8')
  ]);
  for (const name of [
    'DEEPSEEK_API_KEY',
    'BOCHA_SEARCH_API_KEY',
    'BOCHA_SEARCH_API_URL',
    'SEARCH_EXECUTION_ENABLED',
    'SEARCH_PROVIDER_PRODUCTION_VALIDATED',
    'SEARCH_PROVIDER_VALIDATION_EVIDENCE_ID',
    'TENCENT_OCR_SECRET_ID',
    'TENCENT_OCR_SECRET_KEY',
    'TENCENT_OCR_REGION'
  ]) {
    assert.match(env, new RegExp(`^${name}=`, 'm'));
    assert.match(compose, new RegExp(`${name}: \\\\?\\$\\{${name}`));
  }
  assert.doesNotMatch(env, /^DEEPSEEK_API_KEY=.+$/m);
  assert.doesNotMatch(env, /^BOCHA_SEARCH_API_KEY=.+$/m);
  assert.doesNotMatch(env, /^TENCENT_OCR_SECRET_KEY=.+$/m);
  for (const secret of [
    'DEEPSEEK_API_KEY',
    'BOCHA_SEARCH_API_KEY',
    'TENCENT_OCR_SECRET_ID',
    'TENCENT_OCR_SECRET_KEY'
  ]) {
    assert.match(workflow, new RegExp(`secrets\\.${secret}`));
  }
  assert.ok(
    (workflow.match(/validate-t78-live-providers\.mjs/g) || []).length >= 2,
    'preflight and deploy must both run fresh T78 live probes'
  );
  assert.ok((workflow.match(/printf 'MODEL_PROVIDER=deepseek\\n'/g) || []).length >= 2);
  assert.ok((workflow.match(/printf 'MODEL_GATEWAY_ENABLED=true\\n'/g) || []).length >= 2);
  assert.ok((workflow.match(/printf 'SEARCH_EXECUTION_ENABLED=true\\n'/g) || []).length >= 2);
  assert.ok((workflow.match(/printf 'OCR_PROVIDER=tencent_cloud\\n'/g) || []).length >= 2);
  assert.doesNotMatch(workflow, /printf 'DEEPSEEK_API_KEY=\\n'/);
  assert.match(validator, /MODEL_PROVIDER[\s\S]*deepseek/);
  assert.match(validator, /BOCHA_SEARCH_API_KEY/);
  assert.match(validator, /TENCENT_OCR_SECRET_KEY/);
});

test('T78 readiness distinguishes configured providers from production-validated providers', () => {
  const statuses = getExternalCapabilityStatuses({
    MODEL_PROVIDER: 'deepseek',
    MODEL_GATEWAY_ENABLED: 'true',
    DEEPSEEK_API_KEY: 'test-deepseek',
    SEARCH_EXECUTION_ENABLED: 'true',
    BOCHA_SEARCH_API_KEY: 'test-bocha',
    OCR_PROVIDER: 'tencent_cloud',
    TENCENT_OCR_SECRET_ID: 'test-tencent-id',
    TENCENT_OCR_SECRET_KEY: 'test-tencent-key'
  });
  const model = statuses.find((item) => item.capability === 'model');
  const search = statuses.find((item) => item.capability === 'search');
  const ocr = statuses.find((item) => item.capability === 'ocr');
  assert.equal(model.providerConfigured, true);
  assert.equal(search.providerConfigured, true);
  assert.equal(search.state, 'degraded');
  assert.equal(ocr.providerConfigured, true);
  assert.equal(ocr.state, 'degraded');
});

test('platform administrator can validate provider connectivity without gaining customer accounting access', () => {
  const store = createInitialStore();
  const actor = store.users.find((item) => item.id === 'user_platform_admin');
  const context = buildTrustedAccessContext(store, actor);
  assert.equal(context.permissions.includes(PERMISSIONS.PROVIDER_CONFIG_MANAGE), true);
  assert.equal(context.permissions.includes(PERMISSIONS.ACCOUNTING_READ), false);
  assert.equal(context.permissions.includes(PERMISSIONS.ACCOUNTING_POST), false);
});
