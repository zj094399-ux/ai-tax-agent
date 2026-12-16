import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('local resilience gate covers login, dependency interruption and recovery evidence', async () => {
  const [packageFile, smokeScript, composeOverride, productionCompose] = await Promise.all([
    fs.readFile(new URL('../package.json', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/docker-resilience-smoke-test.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('../docker-compose.resilience.yml', import.meta.url), 'utf8'),
    fs.readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8')
  ]);

  assert.match(packageFile, /"docker:resilience": "sh scripts\/docker-resilience-smoke-test\.sh"/);
  assert.match(smokeScript, /NODE_ENV=test/);
  assert.match(smokeScript, /ZHANGLING_DEPLOYMENT_TARGET=local-capacity/);
  assert.match(smokeScript, /127\.0\.0\.1/);
  assert.match(smokeScript, /for stage in 100 500 1000/);
  assert.match(smokeScript, /--scenario=login/);
  assert.match(smokeScript, /CAPACITY_BASE_CUSTOMER_ID=user_tenant_resilience_customer/);
  assert.match(smokeScript, /\/api\/auth\/change-password/);
  assert.doesNotMatch(smokeScript, /\/api\/auth\/password\/change/);
  assert.match(smokeScript, /compose restart app/);
  assert.match(smokeScript, /compose restart postgres/);
  assert.match(smokeScript, /compose pause postgres/);
  assert.match(smokeScript, /compose unpause postgres/);
  assert.match(smokeScript, /MODEL_GATEWAY_TIMEOUT_MS=800/);
  assert.match(smokeScript, /CAPACITY_EVIDENCE_DIR/);
  assert.match(smokeScript, /clear_known_evidence/);
  assert.match(smokeScript, /write_recovery_evidence app-restart .* false/);
  assert.match(smokeScript, /write_recovery_evidence postgres-restart .* false/);
  assert.doesNotMatch(smokeScript, /allow-production|CAPACITY_PRODUCTION_ACKNOWLEDGEMENT/);
  assert.match(composeOverride, /model-timeout/);
  assert.match(composeOverride, /MODEL_GATEWAY_TIMEOUT_MS/);
  assert.match(productionCompose, /UV_THREADPOOL_SIZE: \$\{UV_THREADPOOL_SIZE:-8\}/);
  assert.match(productionCompose, /POSTGRES_POOL_MAX: \$\{POSTGRES_POOL_MAX:-5\}/);
});
