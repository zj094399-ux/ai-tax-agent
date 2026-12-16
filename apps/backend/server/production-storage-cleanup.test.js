import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const workflow = readFileSync(
  new URL('../../../../.github/workflows/production-storage-cleanup.yml', import.meta.url),
  'utf8'
);
const script = readFileSync(
  new URL('../scripts/production-storage-cleanup.sh', import.meta.url),
  'utf8'
);
const uploader = readFileSync(
  new URL('../scripts/upload-release-evidence.sh', import.meta.url),
  'utf8'
);

test('production storage cleanup requires an exact deployed release and explicit approval', () => {
  assert.match(workflow, /mode:[\s\S]*preview[\s\S]*execute/);
  assert.match(workflow, /deployed_release_tag/);
  assert.match(workflow, /approval_record/);
  assert.match(workflow, /refs\/tags\/\$DEPLOYED_RELEASE_TAG/);
  assert.match(workflow, /ACTIVE_GIT_SHA/);
  assert.match(workflow, /PRODUCTION_STORAGE_CLEANUP_APPROVAL_RECORD/);
  assert.match(workflow, /group: production-release/);
});

test('production storage cleanup is restricted to obsolete Zhangling images', () => {
  assert.match(script, /ghcr\.io\/example-org\/zhangling-backend/);
  assert.match(script, /ghcr\.io\/example-org\/zhangling-frontend/);
  assert.match(script, /ACTIVE_BACKEND_IMAGE/);
  assert.match(script, /ROLLBACK_BACKEND_IMAGE/);
  assert.match(script, /docker ps|-aq/);
  assert.doesNotMatch(script, /system prune|image prune|container prune|volume prune/);
  assert.doesNotMatch(script, /run_docker (?:container )?rm/);
});

test('production storage evidence is an allowed immutable release asset', () => {
  assert.match(uploader, /production-storage-cleanup-latest\.json/);
  assert.match(workflow, /production-limited-host-admission-latest\.json/);
  assert.match(workflow, /upload-release-evidence\.sh/);
});
