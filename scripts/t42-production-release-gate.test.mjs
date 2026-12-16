import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const rootUrl = new URL('../', import.meta.url);
const workflowUrl = new URL('../.github/workflows/', rootUrl);

test('T42 local, CI and release use the same production gate entry', async () => {
  const [packageJson, ci, release] = await Promise.all([
    readFile(new URL('package.json', rootUrl), 'utf8').then(JSON.parse),
    readFile(new URL('production-ci.yml', workflowUrl), 'utf8'),
    readFile(new URL('production-release.yml', workflowUrl), 'utf8')
  ]);
  assert.equal(packageJson.scripts['gate:production'], 'node scripts/production-gate.mjs');
  assert.match(ci, /npm run gate:production/);
  assert.match(release, /npm run gate:production/);
});

test('T42 release-related workflows use free self-hosted runners only', async () => {
  const files = ['production-ci.yml', 'production-release.yml', 'production-security-monitor.yml'];
  for (const file of files) {
    const content = await readFile(new URL(file, workflowUrl), 'utf8');
    assert.doesNotMatch(content, /runs-on:\s*ubuntu-latest/, file);
    assert.match(content, /runs-on:\s*\[self-hosted,/, file);
  }
});

test('T42 self-hosted production gates do not upload the runner npm cache', async () => {
  const files = ['production-ci.yml', 'production-release.yml'];
  for (const file of files) {
    const content = await readFile(new URL(file, workflowUrl), 'utf8');
    assert.doesNotMatch(content, /^\s+cache:\s*npm\s*$/m, file);
    assert.doesNotMatch(content, /^\s+cache-dependency-path:/m, file);
    assert.match(content, /\bnpm ci\b/, file);
  }
});

test('T42 npm installs and frontend runtime patching stay bounded in production builds', async () => {
  const [ci, dockerfile, retryScript] = await Promise.all([
    readFile(new URL('production-ci.yml', workflowUrl), 'utf8'),
    readFile(new URL('apps/frontend/Dockerfile', rootUrl), 'utf8'),
    readFile(new URL('scripts/npm-ci-with-retry.mjs', rootUrl), 'utf8')
  ]);
  assert.match(ci, /node scripts\/npm-ci-with-retry\.mjs/);
  assert.match(dockerfile, /RUN node scripts\/npm-ci-with-retry\.mjs --workspace @zhangling\/frontend --include-workspace-root/);
  assert.match(dockerfile, /USER root[\s\S]*apk upgrade --no-cache[\s\S]*USER 101/);
  assert.match(dockerfile, /until apk upgrade --no-cache; do[\s\S]*attempt[\s\S]*-ge 3/);
  assert.match(retryScript, /attempt <= 3/);
  assert.match(retryScript, /timeout: 300_000/);
  assert.match(retryScript, /NPM_CI_RETRY_EXHAUSTED/);
});

test('T42 release retries transient registry and Sigstore failures without bypassing gates', async () => {
  const [release, imageGate] = await Promise.all([
    readFile(new URL('production-release.yml', workflowUrl), 'utf8'),
    readFile(new URL('apps/backend/scripts/production-image-gate.sh', rootUrl), 'utf8')
  ]);
  const buildJob = release.slice(
    release.indexOf('  build-and-attest:'),
    release.indexOf('  deploy:')
  );
  const buildStep = (id) => {
    const start = buildJob.indexOf(`      - id: ${id}\n`);
    assert.notEqual(start, -1, `missing step ${id}`);
    const next = buildJob.indexOf('\n      - ', start + 1);
    return buildJob.slice(start, next === -1 ? undefined : next);
  };
  assert.match(release, /retry_registry_probe\(\)/);
  assert.match(release, /REGISTRY_PROBE_FAILED/);
  assert.doesNotMatch(release, /cloudflare-dns\.com\/dns-query/);
  assert.doesNotMatch(release, />> \/etc\/hosts/);
  assert.match(release, /retry_cosign\(\)/);
  assert.match(release, /COSIGN_OPERATION_FAILED/);
  assert.match(release, /retry_cosign backend-image-sign cosign sign --yes/);
  assert.match(release, /retry_cosign frontend-image-sign cosign sign --yes/);
  assert.match(release, /retry_cosign backend-sbom-attestation cosign attest --yes/);
  assert.match(release, /retry_cosign frontend-sbom-attestation cosign attest --yes/);
  assert.match(release, /id: cosign_install_1/);
  assert.match(release, /id: cosign_install_2/);
  assert.match(release, /id: cosign_install_3/);
  assert.match(release, /steps\.cosign_install_1\.outcome == 'failure'/);
  assert.match(release, /steps\.cosign_install_2\.outcome == 'failure'/);
  assert.match(release, /COSIGN_INSTALL_RETRY_EXHAUSTED/);
  assert.match(release, /\.gitVersion == "v2\.5\.3"/);
  assert.match(imageGate, /retry_trivy_scan\(\)/);
  assert.match(imageGate, /TRIVY_SCAN_FAILED/);
  assert.match(imageGate, /retry_trivy_scan "\$image"/);
  assert.doesNotMatch(imageGate, /--skip-db-update/);
  assert.doesNotMatch(release, /uses: \.\/\.github\/actions\/build-push-with-retry/);
  assert.equal((
    buildJob.match(/uses: docker\/build-push-action@[0-9a-f]{40} # v6/g) || []
  ).length, 6);
  assert.doesNotMatch(buildJob, /uses: docker\/build-push-action@v6/);
  assert.equal((buildJob.match(/id: backend_attempt_[123]/g) || []).length, 3);
  assert.equal((buildJob.match(/id: frontend_attempt_[123]/g) || []).length, 3);
  assert.equal((buildJob.match(/timeout-minutes: 15/g) || []).length, 3);
  assert.equal((buildJob.match(/timeout-minutes: 10/g) || []).length, 3);
  assert.match(
    buildStep('backend_attempt_2'),
    /steps\.backend_attempt_1\.outcome == 'failure'/
  );
  assert.match(
    buildStep('backend_attempt_3'),
    /steps\.backend_attempt_1\.outcome == 'failure'.*steps\.backend_attempt_2\.outcome == 'failure'/
  );
  assert.match(
    buildStep('frontend_attempt_2'),
    /steps\.frontend_attempt_1\.outcome == 'failure'/
  );
  assert.match(
    buildStep('frontend_attempt_3'),
    /steps\.frontend_attempt_1\.outcome == 'failure'.*steps\.frontend_attempt_2\.outcome == 'failure'/
  );
  assert.doesNotMatch(buildJob, /outcome != 'success'/);
  assert.match(buildJob, /Back off after backend image attempt 1[\s\S]*?sleep 10/);
  assert.match(buildJob, /Back off after backend image attempt 2[\s\S]*?sleep 20/);
  assert.match(buildJob, /Back off after frontend image attempt 1[\s\S]*?sleep 10/);
  assert.match(buildJob, /Back off after frontend image attempt 2[\s\S]*?sleep 20/);
  assert.match(buildJob, /BUILD_PUSH_RETRY_EXHAUSTED: backend/);
  assert.match(buildJob, /BUILD_PUSH_RETRY_EXHAUSTED: frontend/);
  assert.equal((buildJob.match(/\^sha256:\[0-9a-f\]\{64\}\$/g) || []).length, 2);
});

test('T42 release scans digest-pinned images from a verified local Docker cache', async () => {
  const release = await readFile(new URL('production-release.yml', workflowUrl), 'utf8');
  assert.match(release, /retry_pull_for_scan\(\)/);
  assert.match(release, /for attempt in 1 2 3 4 5 6; do/);
  assert.match(release, /\[ "\$attempt" -lt 6 \]/);
  assert.match(release, /docker pull --platform linux\/amd64 "\$remote_ref"/);
  assert.match(release, /LOCAL_SCAN_IMAGE_PULL_FAILED/);
  assert.match(release, /docker image inspect "\$remote_ref"/);
  assert.match(release, /zhangling-release-scan-backend:/);
  assert.match(release, /zhangling-release-scan-frontend:/);
  assert.equal((release.match(/TRIVY_IMAGE_SRC: docker/g) || []).length, 2);
  assert.equal((release.match(/scanners: vuln/g) || []).length, 2);
  assert.match(release, /Remove local vulnerability scan images\n\s+if: always\(\)/);
  assert.doesNotMatch(
    release,
    /name: Trivy (?:backend|frontend) vulnerability report[\s\S]*?image-ref: \$\{\{ steps\.names\.outputs\.(?:backend|frontend)_image \}\}@/
  );
});

test('T42 failed deploy retries isolate live evidence and do not upload scanner caches', async () => {
  const release = await readFile(new URL('production-release.yml', workflowUrl), 'utf8');
  const update = await readFile(
    new URL('apps/backend/deployment/server/update.sh', rootUrl),
    'utf8'
  );
  const releaseDrill = await readFile(
    new URL('apps/backend/scripts/blue-green-release-smoke-test.sh', rootUrl),
    'utf8'
  );
  const deployJob = release.slice(release.indexOf('  deploy:'));
  assert.match(
    release,
    /live_evidence_dir="\/opt\/zhangling-ai\/operations\/t77-live\/\$release_nonce\/deploy-input\/\$\{\{ github\.run_attempt \}\}"/
  );
  assert.equal(
    (update.match(/deploy-input\/\$WORKFLOW_RUN_ATTEMPT\/t77-deploy-input-validation\.json/g) || []).length,
    2,
    'predeploy and final evidence checks must read the retry-isolated deploy input'
  );
  assert.match(
    releaseDrill,
    /deploy-input\/\$WORKFLOW_RUN_ATTEMPT\/t77-deploy-input-validation\.json/,
    'the rollback drill must exercise the retry-scoped deploy evidence layout'
  );
  const trivySteps = [
    release.slice(
      release.indexOf('      - name: Trivy backend vulnerability report'),
      release.indexOf('      - name: Trivy frontend vulnerability report')
    ),
    release.slice(
      release.indexOf('      - name: Trivy frontend vulnerability report'),
      release.indexOf('      - name: Remove local vulnerability scan images')
    )
  ];
  for (const step of trivySteps) {
    assert.match(step, /^\s+cache: false$/m);
  }
  assert.equal((release.match(/validate_t78_live_providers_with_retry\(\)/g) || []).length, 2);
  assert.match(deployJob, /for attempt in 1 2 3; do[\s\S]*?validate-t78-live-providers\.mjs/);
  assert.match(deployJob, /T78_LIVE_PROVIDER_VALIDATION_RETRY_EXHAUSTED/);
});

test('T42 release evidence cannot be overwritten and is verified before deployment', async () => {
  const [ci, release, update] = await Promise.all([
    readFile(new URL('production-ci.yml', workflowUrl), 'utf8'),
    readFile(new URL('production-release.yml', workflowUrl), 'utf8'),
    readFile(new URL('apps/backend/deployment/server/update.sh', rootUrl), 'utf8')
  ]);
  assert.match(ci, /test ! -e "\$archive"/);
  assert.match(ci, /install -m 0600 "\$evidence" "\$archive"/);
  assert.doesNotMatch(release, /gh release upload[^\n]*--clobber|--clobber[^\n]*release-evidence/s);
  assert.match(release, /gate-evidence-\$\{?[^\n]+commit_sha/);
  assert.match(release, /release-evidence-\$\{?[^\n]+commit_sha/);
  assert.match(update, /release-evidence\.mjs/);
  assert.match(update, /node "\$evidence_verifier" verify/);
  assert.match(update, /RELEASE_EVIDENCE_SHA256/);
  assert.match(update, /GATE_EVIDENCE_SHA256/);
});

test('T42 direct production deploy remains fail closed', async () => {
  const deploy = await readFile(new URL('apps/backend/deploy.sh', rootUrl), 'utf8');
  assert.match(deploy, /DIRECT_PRODUCTION_DEPLOY_DISABLED/);
  assert.match(deploy, /exit 1/);
});
