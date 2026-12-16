import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const rootUrl = new URL('../', import.meta.url);

test('T85 partial-switch recovery is explicit, production-scoped and serialized with releases', async () => {
  const workflow = await readFile(
    new URL('../.github/workflows/production-partial-switch-recovery.yml', rootUrl),
    'utf8'
  );
  assert.match(workflow, /^name: Production Partial Switch Recovery$/m);
  assert.match(workflow, /workflow_dispatch:/);
  for (const input of ['release_tag', 'commit_sha', 'release_run_id', 'release_run_attempt']) {
    assert.match(workflow, new RegExp(`^      ${input}:`, 'm'));
  }
  assert.match(workflow, /^permissions:\s*\n\s+contents: read$/m);
  assert.match(workflow, /group: production-release/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /runs-on: \[self-hosted, linux, zhangling-ai\]/);
  assert.match(workflow, /environment:\s*\n\s+name: production/);
  assert.match(workflow, /actions\/checkout@[0-9a-f]{40}/);
  assert.match(workflow, /curl --fail --silent --show-error/);
  assert.match(workflow, /releases\/tags\/\$RELEASE_TAG/);
  assert.match(workflow, /releases\/assets\/\$asset_id/);
  assert.match(workflow, /Accept: application\/octet-stream/);
  assert.match(workflow, /chmod 0600 "\$RECOVERY_EVIDENCE_DIR\/release-manifest\.env"/);
  assert.doesNotMatch(workflow, /gh release download/);
  assert.match(workflow, /EXPECTED_RELEASE_MANIFEST:/);
  assert.match(workflow, /recover-partial-production-switch\.sh/);
});

test('T85 recovery verifies immutable identities and live routing before atomic promotion', async () => {
  const script = await readFile(
    new URL('apps/backend/deployment/server/recover-partial-production-switch.sh', rootUrl),
    'utf8'
  );
  for (const field of [
    'RELEASE_TAG',
    'COMMIT_SHA',
    'RELEASE_RUN_ID',
    'RELEASE_RUN_ATTEMPT',
    'EXPECTED_RELEASE_MANIFEST'
  ]) {
    assert.match(script, new RegExp(`\\$\\{${field}:\\?`));
  }
  assert.match(script, /git rev-list -n 1 "refs\/tags\/\$RELEASE_TAG"/);
  assert.match(script, /cmp -s "\$EXPECTED_RELEASE_MANIFEST" "\$manifest"/);
  assert.match(script, /CANDIDATE_CONTROL_ROOT_OUTSIDE_STAGING/);
  assert.match(script, /PARTIAL_SWITCH_BACKEND_IMAGE_MISMATCH/);
  assert.match(script, /PARTIAL_SWITCH_FRONTEND_TARGET_MISMATCH/);
  assert.match(script, /PARTIAL_SWITCH_NGINX_UPSTREAM_MISMATCH/);
  assert.match(script, /PARTIAL_SWITCH_PUBLIC_HEALTH_UNSTABLE/);
  assert.match(script, /flag: 'wx'/);
  assert.match(script, /os\.replace/);
  assert.match(script, /PARTIAL_SWITCH_RECOVERY_OK/);
  assert.doesNotMatch(script, /rm\s+-rf/);
});

test('T85 release preflight trusts the promoted manifest instead of a legacy compose project label', async () => {
  const workflow = await readFile(new URL('../.github/workflows/production-release.yml', rootUrl), 'utf8');
  const preflight = workflow.slice(workflow.indexOf('  preflight-runner:'), workflow.indexOf('  build-and-attest:'));
  assert.match(preflight, /active_container="\$\(sudo sed -n 's\/\^ACTIVE_CONTAINER=\/\/p'/);
  assert.match(preflight, /active_backend_image="\$\(sudo sed -n 's\/\^ACTIVE_BACKEND_IMAGE=\/\/p'/);
  assert.match(preflight, /\[\[ "\$active_container" =~ \^zhangling-app-\(blue\|green\)\$ \]\]/);
  assert.match(preflight, /docker inspect -f '\{\{\.Config\.Image\}\}' "\$active_container"/);
  assert.doesNotMatch(preflight, /label=com\.docker\.compose\.project=zhangling-production/);
});
