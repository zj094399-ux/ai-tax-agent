import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = fs.readFileSync(
  path.join(root, '.github/workflows/production-controlled-test-data-finalization.yml'),
  'utf8'
);

test('production test-data finalization is exact, approved, backed up and verified', () => {
  assert.match(workflow, /environment:\s*\n\s+name: production/);
  assert.match(workflow, /test "\$deployed_sha" = "\$\(git rev-parse HEAD\)"/);
  assert.match(workflow, /CONTROLLED_TEST_DATA_APPROVAL_RECORD/);
  assert.match(workflow, /CONTROLLED_SEED_CLEANUP_APPROVAL_RECORD/);
  assert.match(workflow, /--reason=controlled-test-data-finalization/);
  assert.match(workflow, /expectedOrganizations!==11/);
  assert.match(workflow, /matchedOrganizations!==11/);
  assert.match(workflow, /states\.anonymizedUsers!==3/);
  assert.match(workflow, /states\.anonymizedEnterprises!==3/);
  assert.doesNotMatch(workflow, /run-lifecycle-cleanup\.mjs/);
});
