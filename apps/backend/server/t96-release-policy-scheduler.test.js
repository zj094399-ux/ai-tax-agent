import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const repositoryRoot = new URL('../../../../', import.meta.url);

test('production preflight and deployment both enable reviewed policy collection', async () => {
  const workflow = await fs.readFile(
    new URL('.github/workflows/production-release.yml', repositoryRoot),
    'utf8'
  );
  assert.ok(
    (workflow.match(/printf 'POLICY_COLLECTION_SCHEDULER_ENABLED=true\\n'/g) || []).length >= 2,
    'preflight and deployment runtime env must both enable the PostgreSQL policy scheduler'
  );
});
