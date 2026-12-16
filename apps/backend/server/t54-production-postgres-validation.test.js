import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const script = fs.readFileSync(new URL('../scripts/validate-t54-production-postgres.mjs', import.meta.url), 'utf8');
const workflow = fs.readFileSync(new URL('../../../../.github/workflows/t54-production-postgres-validation.yml', import.meta.url), 'utf8');

test('T54 production PostgreSQL validation requires explicit production acknowledgement', () => {
  assert.match(script, /T54_PRODUCTION_POSTGRES_VALIDATION_ACK/);
  assert.match(script, /I_ACKNOWLEDGE_SYNTHETIC_PRODUCTION_POSTGRES_VALIDATION/);
  assert.match(script, /NODE_ENV !== 'production'/);
  assert.match(script, /STORAGE_DRIVER !== 'postgres'/);
  assert.match(workflow, /environment:\s*\n\s*name: production/);
  assert.match(workflow, /VALIDATE_T54_SYNTHETIC_PRODUCTION_POSTGRES/);
});

test('T54 production PostgreSQL validation is synthetic, scoped and always cleaned', () => {
  assert.match(script, /t54_prod_validation_org_/);
  assert.match(script, /cross_tenant_isolation_verified/);
  assert.match(script, /stale_concurrent_update_rejected/);
  assert.match(script, /versioned_rollback_path_verified/);
  assert.match(script, /finally\s*{\s*await cleanup/);
  assert.match(script, /zero_residual_records_verified/);
  assert.match(script, /existingCustomerDataRead: false/);
  assert.match(script, /accountingFactsWritten: false/);
  assert.doesNotMatch(script, /applyPostgresMigrations/);
});

test('T54 production workflow keeps credentials out of logs and uploads sanitized evidence only', () => {
  assert.match(workflow, /grep -E '\^\(POSTGRES_DB\|POSTGRES_USER\|POSTGRES_PASSWORD\|POSTGRES_SSL\)=/);
  assert.match(workflow, /runtime_env="\$\(mktemp\)"/);
  assert.match(workflow, /trap 'rm -f "\$runtime_env"' EXIT/);
  assert.doesNotMatch(workflow, /set -x|printenv|cat "\$runtime_env"/);
  assert.match(workflow, /cleanupVerified/);
  assert.match(workflow, /GITHUB_STEP_SUMMARY/);
  assert.match(workflow, /continue-on-error: true/);
  assert.match(workflow, /actions\/upload-artifact@v4/);
});
