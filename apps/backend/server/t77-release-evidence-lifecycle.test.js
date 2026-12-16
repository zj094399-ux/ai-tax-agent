import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const backendRoot = new URL('../', import.meta.url);
const repositoryRoot = new URL('../../../../', import.meta.url);

test('T77 release workflow binds live probes to one release and uses least-privilege jobs', async () => {
  const workflow = await fs.readFile(
    new URL('.github/workflows/production-release.yml', repositoryRoot),
    'utf8'
  );
  const actionReferences = [...workflow.matchAll(/^\s+(?:-\s+)?uses:\s+([^#\s]+)/gm)]
    .map((match) => match[1]);

  assert.ok(actionReferences.length >= 10);
  for (const reference of actionReferences) {
    assert.match(reference, /^[^@\s]+@[0-9a-f]{40}$/);
  }
  assert.match(workflow, /^permissions:\s*\n\s+contents: read$/m);
  assert.match(
    workflow,
    /build-and-attest:[\s\S]*?permissions:\s*\n\s+contents: write\s*\n\s+packages: write\s*\n\s+id-token: write/
  );
  assert.match(
    workflow,
    /deploy:[\s\S]*?permissions:\s*\n\s+contents: write\s*\n\s+packages: read/
  );
  assert.doesNotMatch(workflow, /permissions:\s+write-all/);

  for (const field of [
    'T77_RELEASE_NONCE',
    'T77_TARGET_HOST_SHA256',
    'T77_PREFLIGHT_EVIDENCE_SHA256',
    'WORKFLOW_RUN_ID',
    'WORKFLOW_RUN_ATTEMPT',
    'RELEASE_ENVIRONMENT'
  ]) {
    assert.match(workflow, new RegExp(`${field}=`));
  }
  assert.match(workflow, /--phase preflight/);
  assert.match(workflow, /--phase deploy-input/);
  assert.match(workflow, /preflight_evidence_sha256=/);
  assert.match(workflow, /deploy_input_evidence_sha256=/);
  assert.match(
    workflow,
    /\[ "\$target_host_sha256" = '\$\{\{ needs\.preflight-runner\.outputs\.target_host_sha256 \}\}' \]/
  );
  assert.match(workflow, /RELEASE_EVIDENCE_NAMES:.*production-operations-latest\.json/);
});

test('T77 blue-green deployment revalidates candidate and switched service before success', async () => {
  const [update, rollback, workflow] = await Promise.all([
    fs.readFile(new URL('deployment/server/update.sh', backendRoot), 'utf8'),
    fs.readFile(new URL('deployment/server/rollback.sh', backendRoot), 'utf8'),
    fs.readFile(new URL('.github/workflows/production-release.yml', repositoryRoot), 'utf8')
  ]);

  const candidateHealth = update.indexOf('health_check_url "$CANDIDATE_HEALTH_URL" candidate');
  const candidateProbe = update.indexOf(
    'run_t77_live_validation candidate "$CANDIDATE_HEALTH_URL"'
  );
  const switchTraffic = update.lastIndexOf('\ninstall_nginx_switch\n');
  const publicHealth = update.indexOf('health_check_url "$PUBLIC_HEALTH_URL" public');
  const postSwitchProbe = update.indexOf(
    'run_t77_live_validation post-switch "$PUBLIC_HEALTH_URL"'
  );
  const finishEvidence = update.lastIndexOf('finalize_t77_live_evidence');
  const success = update.indexOf('blue-green deploy success');

  assert.ok(candidateHealth > -1);
  assert.ok(candidateProbe > candidateHealth);
  assert.ok(switchTraffic > candidateProbe);
  assert.ok(publicHealth > switchTraffic);
  assert.ok(postSwitchProbe > publicHealth);
  assert.ok(finishEvidence > postSwitchProbe);
  assert.ok(success > finishEvidence);
  assert.match(update, /t77_enhanced_mode_enabled\(\)/);
  assert.ok(
    (update.match(/if t77_enhanced_mode_enabled; then/g) || []).length >= 3,
    'enhanced T77 probes must stay mandatory whenever enhanced mode is selected'
  );
  assert.match(update, /trap 'automatic_rollback' ERR/);
  assert.match(update, /trap 'cleanup_availability_probe' EXIT/);
  assert.match(update, /cleanup_availability_probe/);
  assert.match(update, /probe_ppid.*=.*ps -o ppid=/s);
  assert.match(update, /AVAILABILITY_FAILURE_THRESHOLD/);
  assert.match(update, /consecutive_failures/);
  assert.match(update, /consecutive_failures=0/);
  assert.match(update, /T77_PREFLIGHT_EVIDENCE_HASH_MISMATCH/);
  assert.match(update, /T77_DEPLOY_INPUT_EVIDENCE_HASH_MISMATCH/);
  assert.match(update, /operations\.checks\.t77LiveValidation/);
  assert.match(update, /T77_CANDIDATE_EVIDENCE_SHA256/);
  assert.match(update, /T77_POST_SWITCH_EVIDENCE_SHA256/);
  assert.match(update, /CANDIDATE_CONTROL_ROOT/);
  assert.match(update, /CONTROL_PLANE_CURRENT/);
  assert.match(update, /promote_candidate_control_plane/);
  assert.match(update, /os\.replace\(sys\.argv\[1\], sys\.argv\[2\]\)/);
  assert.match(update, /ROLLBACK_CONTROL_ROOT/);
  assert.match(update, /ROLLBACK_RUNTIME_ENV/);
  assert.match(update, /ROLLBACK_SOURCE_ROOT/);
  assert.match(update, /ROLLBACK_BACKUP_WAS_RUNNING/);
  assert.match(rollback, /restore_backup_sidecar/);
  assert.match(rollback, /promote_control_plane "\$ROLLBACK_CONTROL_ROOT"/);
  assert.match(workflow, /control_plane_candidate=/);
  assert.match(workflow, /git archive --format=tar/);
  assert.match(workflow, /CANDIDATE_CONTROL_ROOT:/);
  assert.doesNotMatch(
    workflow,
    /install -m 0(?:600|755)[\s\S]{0,180}\/srv\/tax-app\/(?:release-runtime\.env|update\.sh|rollback\.sh)/
  );

  const smoke = await fs.readFile(
    new URL('scripts/blue-green-release-smoke-test.sh', backendRoot),
    'utf8'
  );
  assert.match(smoke, /cleanup_tmp_release_processes/);
  assert.match(smoke, /assert_no_tmp_release_processes/);
  assert.match(smoke, /RELEASE_DRILL_PROCESS_LEAK/);
  assert.match(smoke, /FAIL_PUBLIC_COUNT_FILE/);
  assert.match(smoke, /printf '1\\n'/);
  assert.match(smoke, /printf '100\\n'/);
});

test('T77 live evidence readers refuse links and publish only sanitized records plus hashes', async () => {
  const [
    externalValidator,
    clsValidator,
    externalHost,
    clsHost,
    runner
  ] = await Promise.all([
    fs.readFile(new URL('scripts/validate-t77-external-evidence.mjs', backendRoot), 'utf8'),
    fs.readFile(new URL('scripts/validate-cls-loglistener-evidence.mjs', backendRoot), 'utf8'),
    fs.readFile(new URL('scripts/validate-t77-external-evidence-host.sh', backendRoot), 'utf8'),
    fs.readFile(new URL('scripts/validate-cls-loglistener-host.sh', backendRoot), 'utf8'),
    fs.readFile(new URL('scripts/run-t77-live-validation.sh', backendRoot), 'utf8')
  ]);

  for (const validator of [externalValidator, clsValidator]) {
    assert.match(validator, /O_NOFOLLOW/);
    assert.match(validator, /stat\.nlink !== 1/);
  }
  assert.match(externalHost, /\/usr\/local\/sbin\/zhangling-t77-cos-live-probe/);
  assert.match(externalHost, /\/usr\/local\/sbin\/zhangling-t77-alert-live-dispatch/);
  assert.match(externalHost, /\/usr\/local\/sbin\/zhangling-t77-alert-receipt-verify/);
  assert.match(clsHost, /\/usr\/local\/sbin\/zhangling-t77-cls-live-query/);
  assert.doesNotMatch(`${externalHost}\n${clsHost}`, /VALIDATION_EVIDENCE_PATH/);
  assert.match(runner, /sha256\(cosPath\)/);
  assert.match(runner, /sha256\(alertPath\)/);
  assert.match(runner, /sha256\(clsPath\)/);
  assert.doesNotMatch(runner, /OBJECT_STORAGE_CREDENTIALS|ALERT_WEBHOOK_URL=/);
});
