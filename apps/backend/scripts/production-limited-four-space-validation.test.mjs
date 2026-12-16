import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, chmod, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const validation = fileURLToPath(new URL('./production-limited-four-space-validation.sh', import.meta.url));
const fourSpaceValidation = fileURLToPath(new URL('./docker-four-space-validation.sh', import.meta.url));
const repositoryRoot = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const releaseTag = 'v1.0.41';
const commitSha = 'a'.repeat(40);
const backendDigest = `sha256:${'b'.repeat(64)}`;
const frontendDigest = `sha256:${'c'.repeat(64)}`;
const backendImage = `example/backend@${backendDigest}`;
const frontendImage = `example/frontend@${frontendDigest}`;

test('four-space validation supplies the non-privileged secret container group required by compose', async () => {
  const [script, hostWrapper] = await Promise.all([
    readFile(fourSpaceValidation, 'utf8'),
    readFile(validation, 'utf8')
  ]);
  assert.match(script, /export T77_SECRET_CONTAINER_GID=30000/);
  assert.match(script, /export E2E_POSTGRES_URL=/);
  assert.match(script, /export REAL_ATTACHMENT_UPLOAD_ENABLED=true/);
  assert.match(script, /export ATTACHMENT_STORAGE_PROVIDER=postgres_object_store/);
  assert.match(script, /export ATTACHMENT_SECURITY_SCAN_PROVIDER=restricted_file/);
  assert.match(script, /export OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED=true/);
  assert.match(script, /export OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID=postgres-object-store-v1/);
  assert.match(script, /export ATTACHMENT_SECURITY_SCAN_PROVIDER_PRODUCTION_VALIDATED=true/);
  assert.match(script, /export ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID=restricted-file-v1/);
  assert.match(script, /export T77_SECRET_HOST_PATH="\$ROOT\/secrets"/);
  assert.match(script, /attachment-download-signing-key/);
  assert.match(script, /HOST_NODE_BINARY="\$\{HOST_NODE_BINARY:-node\}"/);
  assert.match(script, /"\$HOST_NODE_BINARY" apps\/frontend\/e2e\/t38-four-space-e2e\.mjs/);
  assert.match(hostWrapper, /host_node_binary="\$\{HOST_NODE_BINARY:-\$\(command -v node\)\}"/);
  assert.match(hostWrapper, /HOST_NODE_BINARY="\$host_node_binary"/);
  assert.match(hostWrapper, /HOST_NODE_RUNTIME_UNSUPPORTED/);
});

async function fixture({ mismatch = false, unsafe = false, childFailure = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'limited-four-space-test-'));
  const evidence = path.join(root, 'evidence');
  await mkdir(evidence, { mode: 0o700 });
  const manifest = path.join(root, 'release-manifest.env');
  await writeFile(manifest, [
    `RELEASE_TAG=${mismatch ? 'v1.0.40' : releaseTag}`,
    `GIT_SHA=${commitSha}`,
    `BACKEND_IMAGE=${backendImage}`,
    `FRONTEND_IMAGE=${frontendImage}`,
    ''
  ].join('\n'), { mode: 0o600 });

  const fakeDocker = path.join(root, 'docker');
  const fakeCurl = path.join(root, 'curl');
  const fakeAdmission = path.join(root, 'host-admission.sh');
  const fakeFourSpace = path.join(root, 'four-space.sh');
  await writeFile(fakeDocker, '#!/bin/sh\nexit 0\n');
  await writeFile(fakeCurl, '#!/bin/sh\nexit 0\n');
  await writeFile(fakeAdmission, '#!/bin/sh\nexit 0\n');
  await writeFile(fakeFourSpace, `#!/bin/bash
set -Eeuo pipefail
test "$PWD" = "$EXPECTED_REPOSITORY_ROOT"
test "$FOUR_SPACE_BUILD" = false
test "$BACKEND_IMAGE" = "${backendImage}"
test "$FRONTEND_IMAGE" = "${frontendImage}"
[[ "$APP_PORT" == 127.0.0.1:* ]]
[[ "$FRONTEND_PORT" == 127.0.0.1:* ]]
[[ "$POSTGRES_PORT" == 127.0.0.1:* ]]
if [ "\${FAKE_CHILD_FAILURE:-false}" = true ]; then
  echo 'safe diagnostic marker from child' >&2
  echo 'authorization=must-not-appear' >&2
  exit 42
fi
node - <<'NODE'
const fs = require('node:fs');
const checks = Array.from({ length: 21 }, (_, index) => \`synthetic check \${index + 1}\`);
fs.writeFileSync(process.env.FOUR_SPACE_SUMMARY_OUTPUT, JSON.stringify({
  ok: true,
  workspaces: ['customer', 'finance_operator', 'organization_admin', 'platform_operations'],
  checkCount: checks.length,
  checks,
  storageDriver: 'postgres',
  syntheticDataOnly: true,
  productionDatabaseConnected: false,
  externalProvidersEnabled: process.env.FAKE_UNSAFE === 'true',
  temporaryResourcesCleaned: true,
  completedAt: '2026-07-15T00:00:00.000Z'
}));
NODE
`);
  await Promise.all([fakeDocker, fakeCurl, fakeAdmission, fakeFourSpace].map((file) => chmod(file, 0o700)));

  const result = spawnSync(validation, [], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      SUDO: '',
      DOCKER: fakeDocker,
      CURL: fakeCurl,
      HOST_ADMISSION: fakeAdmission,
      FOUR_SPACE_WRAPPER: fakeFourSpace,
      DEPLOYED_MANIFEST: manifest,
      PUBLIC_HEALTH_URL: 'https://validation.invalid/health/ready',
      RELEASE_TAG: releaseTag,
      COMMIT_SHA: commitSha,
      BACKEND_IMAGE: backendImage,
      FRONTEND_IMAGE: frontendImage,
      EVIDENCE_DIR: evidence,
      VALIDATION_RUN_KEY: 'test-1',
      EXPECTED_REPOSITORY_ROOT: repositoryRoot,
      FAKE_UNSAFE: String(unsafe),
      FAKE_CHILD_FAILURE: String(childFailure),
      TMPDIR: root
    }
  });
  return { root, evidence, result };
}

test('limited four-space wrapper emits fixed sanitized evidence and cleans the isolated project', async () => {
  const value = await fixture();
  try {
    assert.equal(value.result.status, 0, value.result.stderr);
    assert.match(value.result.stdout, /PRODUCTION_LIMITED_FOUR_SPACE_VALIDATION_OK v1\.0\.41/);
    const summary = JSON.parse(await readFile(path.join(value.evidence, 'production-limited-four-space-latest.json'), 'utf8'));
    assert.equal(summary.schemaVersion, 1);
    assert.equal(summary.sanitized, true);
    assert.equal(summary.releaseTag, releaseTag);
    assert.equal(summary.commitSha, commitSha);
    assert.equal(summary.backendImageDigest, backendDigest);
    assert.equal(summary.frontendImageDigest, frontendDigest);
    assert.equal(summary.profile, 'limited_2vcpu');
    assert.equal(summary.checkCount, 21);
    assert.equal(summary.productionDatabaseConnected, false);
    assert.equal(summary.externalProvidersEnabled, false);
    assert.equal(summary.temporaryResourcesCleaned, true);
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});

test('limited four-space wrapper rejects a deployed release mismatch before validation', async () => {
  const value = await fixture({ mismatch: true });
  try {
    assert.notEqual(value.result.status, 0);
    assert.match(value.result.stderr, /PRODUCTION_LIMITED_FOUR_SPACE_DEPLOYED_RELEASE_MISMATCH/);
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});

test('limited four-space wrapper rejects unsafe evidence and publishes no passing summary', async () => {
  const value = await fixture({ unsafe: true });
  try {
    assert.notEqual(value.result.status, 0);
    assert.match(value.result.stderr, /PRODUCTION_LIMITED_FOUR_SPACE_FACT_INVALID/);
    await assert.rejects(readFile(path.join(value.evidence, 'production-limited-four-space-latest.json')));
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});

test('limited four-space wrapper emits bounded sanitized child diagnostics before cleanup', async () => {
  const value = await fixture({ childFailure: true });
  try {
    assert.notEqual(value.result.status, 0);
    assert.match(value.result.stderr, /PRODUCTION_LIMITED_FOUR_SPACE_DIAGNOSTICS_BEGIN/);
    assert.match(value.result.stderr, /safe diagnostic marker from child/);
    assert.match(value.result.stderr, /PRODUCTION_LIMITED_FOUR_SPACE_DIAGNOSTICS_END/);
    assert.doesNotMatch(value.result.stderr, /must-not-appear/);
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});
