import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { findBlockedDestructiveLines } from '../scripts/check-release-migrations.mjs';

const repositoryRoot = new URL('../../../../', import.meta.url);

test('production CI blocks release through the single production gate', async () => {
  const [workflow, productionGate] = await Promise.all([
    fs.readFile(new URL('.github/workflows/production-ci.yml', repositoryRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/scripts/production-gate.mjs', repositoryRoot), 'utf8')
  ]);

  assert.match(workflow, /name: Production CI/);
  assert.match(workflow, /pull_request:/);
  assert.match(workflow, /permissions:\n {2}contents: read/);
  assert.match(workflow, /npm ci/);
  assert.match(workflow, /runs-on: \[self-hosted, zhangling-gate\]/);
  assert.match(workflow, /npm run gate:production/);
  assert.doesNotMatch(workflow, /ubuntu-latest/);
  assert.match(productionGate, /test:ci/);
  assert.match(productionGate, /e2e:frontend/);
  assert.match(productionGate, /docker:postgres-smoke/);
  assert.match(productionGate, /test:release-drill/);
  assert.match(productionGate, /audit.*--omit=dev.*--audit-level=moderate/);
  assert.match(productionGate, /production-image-gate\.sh/);
});

test('production release requires approval and publishes immutable signed evidence', async () => {
  const [workflow, liveValidationScript] = await Promise.all([
    fs.readFile(new URL('.github/workflows/production-release.yml', repositoryRoot), 'utf8'),
    fs.readFile(
      new URL('AI财税员工/apps/backend/scripts/run-t77-live-validation.sh', repositoryRoot),
      'utf8'
    )
  ]);

  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /release_tag:/);
  assert.match(workflow, /commit_sha:/);
  assert.match(workflow, /preflight-runner:/);
  assert.match(workflow, /BACKUP_HOST_PATH: \$\{\{ vars\.BACKUP_HOST_PATH \}\}/);
  assert.match(workflow, /WAL_ARCHIVE_HOST_PATH: \$\{\{ vars\.WAL_ARCHIVE_HOST_PATH \}\}/);
  assert.match(workflow, /BACKUP_ENCRYPTION_KEY: \$\{\{ secrets\.BACKUP_ENCRYPTION_KEY \}\}/);
  assert.match(workflow, /test -n "\$BACKUP_ENCRYPTION_KEY"/);
  assert.match(workflow, /base64\.b64decode\(.*validate=True\)/);
  assert.match(workflow, /re\.fullmatch\(r"\[0-9a-fA-F\]\{64\}"/);
  assert.match(workflow, /release-runtime\.env/);
  assert.match(workflow, /docker-compose\.local-operations\.yml/);
  const preflight = workflow.slice(workflow.indexOf('  preflight-runner:'), workflow.indexOf('  build-and-attest:'));
  const deployInputs = workflow.slice(
    workflow.indexOf('      - name: Install approved deployment inputs'),
    workflow.indexOf('      - name: Blue-green production deployment')
  );
  assert.doesNotMatch(preflight, /release-artifact\/release-manifest\.env/);
  assert.match(deployInputs, /sed -n -e '\/\^BACKEND_IMAGE=\/p' -e '\/\^FRONTEND_IMAGE=\/p'/);
  assert.match(deployInputs, /cleanup_deployment_inputs\(\)/);
  assert.match(deployInputs, /trap cleanup_deployment_inputs EXIT/);
  for (const entry of [
    'EXTERNAL_CAPABILITY_POLICY=deferred',
    'WECOM_CALLBACK_TOKEN=',
    'WECOM_CALLBACK_ENCODING_AES_KEY=',
    'WECOM_CORP_TENANT_MAP=',
    'WECOM_GROUP_COMPANY_MAP=',
    'FEISHU_VERIFICATION_TOKEN=',
    'FEISHU_ENCRYPT_KEY=',
    'DINGTALK_CALLBACK_SECRET=',
  ]) {
    assert.match(preflight, new RegExp(`printf '${entry.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}\\\\n'`));
    assert.match(deployInputs, new RegExp(`printf '${entry.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}\\\\n'`));
  }
  for (const entry of [
    'MODEL_PROVIDER=deepseek',
    'MODEL_GATEWAY_ENABLED=true',
    'SEARCH_EXECUTION_ENABLED=true',
    'OCR_PROVIDER=tencent_cloud'
  ]) {
    assert.match(preflight, new RegExp(`printf '${entry}\\\\n'`));
    assert.match(deployInputs, new RegExp(`printf '${entry}\\\\n'`));
  }
  assert.doesNotMatch(preflight, /printf 'DEEPSEEK_API_KEY=\\n'/);
  assert.doesNotMatch(deployInputs, /printf 'DEEPSEEK_API_KEY=\\n'/);
  for (const entry of [
    'OBJECT_STORAGE_CREDENTIAL_REF: file:object-storage-credentials',
    'OBJECT_STORAGE_CREDENTIALS: ${{ secrets.OBJECT_STORAGE_CREDENTIALS }}',
    'ALERT_WEBHOOK_URL_REF: file:alert-webhook-url',
    'ALERT_WEBHOOK_URL: ${{ secrets.ALERT_WEBHOOK_URL }}',
    'ATTACHMENT_DOWNLOAD_SIGNING_KEY_REF: file:attachment-download-signing-key',
    'ATTACHMENT_DOWNLOAD_SIGNING_KEY: ${{ secrets.ATTACHMENT_DOWNLOAD_SIGNING_KEY }}'
  ]) {
    assert.ok(preflight.includes(entry), `preflight must contain ${entry}`);
    assert.ok(deployInputs.includes(entry), `deployment must contain ${entry}`);
  }
  for (const section of [preflight, deployInputs]) {
    assert.match(section, /T77_ENHANCED_MODE: \$\{\{ vars\.T77_ENHANCED_MODE \|\| 'false' \}\}/);
    assert.match(
      section,
      /ATTACHMENT_STORAGE_PROVIDER: \$\{\{ vars\.T77_ENHANCED_MODE == 'true' && 'tencent_cos' \|\| \(inputs\.enable_real_attachment_upload && 'postgres_object_store' \|\| 'local_filesystem'\) \}\}/
    );
    assert.match(
      section,
      /ALERT_PROVIDER: \$\{\{ vars\.T77_ENHANCED_MODE == 'true' && 'https_webhook' \|\| 'disabled' \}\}/
    );
    assert.match(
      section,
      /CENTRAL_LOGGING_PROVIDER: \$\{\{ vars\.T77_ENHANCED_MODE == 'true' && 'tencent_cls_loglistener' \|\| 'disabled' \}\}/
    );
    assert.match(
      section,
      /DOCKER_LOGGING_DRIVER: \$\{\{ vars\.T77_ENHANCED_MODE == 'true' && 'json-file' \|\| 'local' \}\}/
    );
    assert.match(section, /if \[ "\$T77_ENHANCED_MODE" = true \]; then/);
  }
  assert.match(preflight, /validate-t77-production-config\.sh/);
  assert.match(deployInputs, /validate-t77-production-config\.sh/);
  assert.match(preflight, /run-t77-live-validation\.sh/);
  assert.match(deployInputs, /run-t77-live-validation\.sh/);
  assert.match(liveValidationScript, /validate-t77-external-evidence-host\.sh/);
  assert.match(liveValidationScript, /validate-cls-loglistener-host\.sh/);
  assert.doesNotMatch(workflow, /printf 'ALERT_WEBHOOK_URL=%s/);
  assert.doesNotMatch(workflow, /printf 'OBJECT_STORAGE_CREDENTIALS=%s/);
  assert.doesNotMatch(workflow, /printf 'CENTRAL_LOGGING_CREDENTIALS=%s/);
  assert.doesNotMatch(workflow, /secrets\.CENTRAL_LOGGING|CENTRAL_LOGGING_CREDENTIAL_REF|CENTRAL_LOGGING_ENDPOINT/);
  assert.doesNotMatch(workflow, /printf 'ATTACHMENT_DOWNLOAD_SIGNING_KEY=%s/);
  assert.doesNotMatch(workflow, /sudo env BACKUP_ENCRYPTION_KEY=/);
  assert.match(workflow, /docker compose --env-file "\$runtime_env" --env-file "\$release_runtime_env"/);
  assert.match(preflight, /ACTIVE_CONTAINER=\/\/p/);
  assert.match(preflight, /ACTIVE_BACKEND_IMAGE=\/\/p/);
  assert.match(preflight, /docker inspect -f '\{\{\.Config\.Image\}\}' "\$active_container"/);
  assert.doesNotMatch(preflight, /com\.docker\.compose\.project=zhangling-production/);
  assert.match(workflow, /environment:\n {6}name: production/);
  assert.match(workflow, /refs\/tags/);
  assert.match(workflow, /org\.opencontainers\.image\.revision/);
  assert.doesNotMatch(workflow, /.\/\.github\/actions\/build-push-with-retry/);
  assert.match(workflow, /docker\/build-push-action@[0-9a-f]{40} # v6/);
  assert.match(workflow, /DOCKER_BUILD_RECORD_UPLOAD: 'false'/);
  assert.match(workflow, /context: release-context/);
  assert.match(workflow, /syft/);
  assert.match(workflow, /upload-artifact: false/);
  assert.match(workflow, /upload-release-assets: false/);
  assert.match(workflow, /aquasecurity\/trivy-action@[0-9a-f]{40} # v0\.36\.0/);
  assert.match(workflow, /cosign/);
  assert.match(workflow, /cosign attest --yes/);
  assert.match(workflow, /--type https:\/\/spdx\.dev\/Document/);
  assert.equal((workflow.match(/docker\/build-push-action@[0-9a-f]{40} # v6/g) || []).length, 6);
  assert.equal((workflow.match(/sbom: false/g) || []).length, 6);
  assert.doesNotMatch(workflow, /sbom: true/);
  assert.match(workflow, /backend_digest/);
  assert.match(workflow, /frontend_digest/);
  assert.match(workflow, /gh release upload/);
  assert.match(workflow, /api\.github\.com\/repos\/\$GH_REPOSITORY\/releases\/tags/);
  assert.match(workflow, /application\/octet-stream/);
  assert.doesNotMatch(workflow, /gh release download/);
  assert.match(workflow, /install -m 0600 -o "\$\(id -u\)" -g "\$\(id -g\)"/);
  assert.doesNotMatch(workflow, /actions\/upload-artifact/);
  assert.doesNotMatch(workflow, /:latest/);
  const workflowShellBodies = [...workflow.matchAll(/^\s+run: \|\n((?:\s{10,}.*\n?)*)/gm)]
    .map((match) => match[1])
    .join('\n');
  assert.doesNotMatch(workflowShellBodies, /\$\{\{\s*inputs\./,
    'release inputs must enter shell only through quoted environment variables');
});

test('production image publishing bounds each retry attempt before the job timeout', async () => {
  const workflow = await fs.readFile(
    new URL('.github/workflows/production-release.yml', repositoryRoot),
    'utf8'
  );
  const buildJob = workflow.slice(
    workflow.indexOf('  build-and-attest:'),
    workflow.indexOf('  deploy:')
  );
  const step = (id) => {
    const start = buildJob.indexOf(`      - id: ${id}\n`);
    assert.notEqual(start, -1, `missing step ${id}`);
    const next = buildJob.indexOf('\n      - ', start + 1);
    return buildJob.slice(start, next === -1 ? undefined : next);
  };

  assert.equal((buildJob.match(/uses: docker\/build-push-action@[0-9a-f]{40} # v6/g) || []).length, 6);
  assert.equal((buildJob.match(/id: backend_attempt_[123]/g) || []).length, 3);
  assert.equal((buildJob.match(/id: frontend_attempt_[123]/g) || []).length, 3);
  for (const id of ['backend_attempt_1', 'backend_attempt_2', 'backend_attempt_3']) {
    assert.match(step(id), /timeout-minutes: 15/);
    assert.match(step(id), /continue-on-error: true/);
    assert.match(step(id), /uses: docker\/build-push-action@[0-9a-f]{40} # v6/);
    assert.match(step(id), /push: true/);
    assert.match(step(id), /provenance: mode=max/);
    assert.match(step(id), /sbom: false/);
  }
  for (const id of ['frontend_attempt_1', 'frontend_attempt_2', 'frontend_attempt_3']) {
    assert.match(step(id), /timeout-minutes: 10/);
    assert.match(step(id), /continue-on-error: true/);
    assert.match(step(id), /uses: docker\/build-push-action@[0-9a-f]{40} # v6/);
    assert.match(step(id), /push: true/);
    assert.match(step(id), /provenance: mode=max/);
    assert.match(step(id), /sbom: false/);
  }
  assert.match(
    step('backend_attempt_2'),
    /if: \$\{\{ !cancelled\(\) && steps\.backend_attempt_1\.outcome == 'failure' \}\}/
  );
  assert.match(
    step('backend_attempt_3'),
    /if: \$\{\{ !cancelled\(\) && steps\.backend_attempt_1\.outcome == 'failure' && steps\.backend_attempt_2\.outcome == 'failure' \}\}/
  );
  assert.match(
    step('frontend_attempt_2'),
    /if: \$\{\{ !cancelled\(\) && steps\.frontend_attempt_1\.outcome == 'failure' \}\}/
  );
  assert.match(
    step('frontend_attempt_3'),
    /if: \$\{\{ !cancelled\(\) && steps\.frontend_attempt_1\.outcome == 'failure' && steps\.frontend_attempt_2\.outcome == 'failure' \}\}/
  );
  assert.doesNotMatch(buildJob, /outcome != 'success'/);
  for (const id of ['backend', 'frontend']) {
    const enforcement = step(id);
    assert.equal((enforcement.match(/OUTCOME_[123]:/g) || []).length, 3);
    assert.equal((enforcement.match(/DIGEST_[123]:/g) || []).length, 3);
    assert.match(enforcement, /\^sha256:\[0-9a-f\]\{64\}\$/);
    assert.match(enforcement, /echo "digest=\$digest" >> "\$GITHUB_OUTPUT"/);
    assert.match(enforcement, new RegExp(`BUILD_PUSH_RETRY_EXHAUSTED: ${id}`));
    assert.match(enforcement, /exit 1/);
  }
});

test('docker context and backend image carry reproducible release metadata', async () => {
  const [ignore, backend, compose] = await Promise.all([
    fs.readFile(new URL('.dockerignore', new URL('AI财税员工/', repositoryRoot)), 'utf8'),
    fs.readFile(new URL('AI财税员工/apps/backend/Dockerfile', repositoryRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/apps/backend/docker-compose.yml', repositoryRoot), 'utf8')
  ]);

  for (const pattern of [/\.next/, /out/, /dist/, /artifacts/, /design-previews/, /\.codegraph/]) {
    assert.match(ignore, pattern);
  }
  assert.match(backend, /ARG GIT_SHA/);
  assert.match(backend, /org\.opencontainers\.image\.revision/);
  assert.match(backend, /org\.opencontainers\.image\.version/);
  assert.match(
    backend,
    /npm ci --omit=dev --ignore-scripts[\s\\]*--workspace @zhangling\/backend[\s\\]*--include-workspace-root=false/
  );
  assert.doesNotMatch(backend, /npm install --omit=dev/);
  assert.match(backend, /test ! -e node_modules\/next/);
  assert.match(backend, /require\('pg'\)/);
  assert.match(compose, /BACKEND_IMAGE/);
  assert.match(compose, /FRONTEND_IMAGE/);
  assert.match(compose, /EXTERNAL_CAPABILITY_POLICY: \$\{EXTERNAL_CAPABILITY_POLICY:-strict\}/);
  assert.match(compose, /MODEL_GATEWAY_ENABLED: \$\{MODEL_GATEWAY_ENABLED:-false\}/);
  assert.match(compose, /ALERT_PROVIDER: \$\{ALERT_PROVIDER:-disabled\}/);
  assert.match(compose, /ALERT_PROVIDER_TIMEOUT_MS: \$\{ALERT_PROVIDER_TIMEOUT_MS:-3000\}/);
  assert.match(compose, /ALERT_PROVIDER_MAX_RETRIES: \$\{ALERT_PROVIDER_MAX_RETRIES:-1\}/);
  assert.match(compose, /OCR_PROVIDER_TIMEOUT_MS: \$\{OCR_PROVIDER_TIMEOUT_MS:-5000\}/);
  assert.match(compose, /OCR_PROVIDER_MAX_RETRIES: \$\{OCR_PROVIDER_MAX_RETRIES:-1\}/);
  assert.match(compose, /OBJECT_STORAGE_PROVIDER_TIMEOUT_MS: \$\{OBJECT_STORAGE_PROVIDER_TIMEOUT_MS:-10000\}/);
  assert.match(compose, /OBJECT_STORAGE_PROVIDER_MAX_RETRIES: \$\{OBJECT_STORAGE_PROVIDER_MAX_RETRIES:-0\}/);
  assert.match(compose, /CENTRAL_LOGGING_PROVIDER: \$\{CENTRAL_LOGGING_PROVIDER:-disabled\}/);
  assert.match(compose, /ALERT_PROVIDER_VALIDATION_EVIDENCE_ID: \$\{ALERT_PROVIDER_VALIDATION_EVIDENCE_ID:-\}/);
  assert.match(compose, /OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED: \$\{OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED:-false\}/);
  assert.match(compose, /FEISHU_VERIFICATION_TOKEN: \$\{FEISHU_VERIFICATION_TOKEN:-\}/);
  assert.match(compose, /FEISHU_ENCRYPT_KEY: \$\{FEISHU_ENCRYPT_KEY:-\}/);
  assert.match(compose, /DINGTALK_CALLBACK_SECRET: \$\{DINGTALK_CALLBACK_SECRET:-\}/);
  assert.doesNotMatch(compose, /DEEPSEEK_API_KEY: \$\{DEEPSEEK_API_KEY:\?/);
  assert.doesNotMatch(compose, /ALERT_WEBHOOK_URL: \$\{ALERT_WEBHOOK_URL:\?/);
  assert.doesNotMatch(compose, /WECOM_CALLBACK_TOKEN: \$\{WECOM_CALLBACK_TOKEN:\?/);
});

test('deployment uses blue-green health switching and automatically rolls back failures', async () => {
  const [update, rollback, nginx, migrationGate, releaseDrill] = await Promise.all([
    fs.readFile(new URL('AI财税员工/apps/backend/deployment/server/update.sh', repositoryRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/apps/backend/deployment/server/rollback.sh', repositoryRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/apps/backend/deployment/nginx/tax.example.conf', repositoryRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/apps/backend/scripts/check-release-migrations.mjs', repositoryRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/apps/backend/scripts/blue-green-release-smoke-test.sh', repositoryRoot), 'utf8')
  ]);

  assert.match(update, /CANDIDATE_SLOT/);
  assert.match(update, /sudo sed -n 's\/\^CENTRAL_LOGGING_PROVIDER=\/\/p' "\$RELEASE_RUNTIME_ENV"/);
  assert.doesNotMatch(update, /sed -n 's\/\^CENTRAL_LOGGING_PROVIDER=\/\/p' "\$COMPOSE_ROOT\/\.env"/);
  assert.match(update, /CANDIDATE_HEALTH_URL/);
  assert.match(update, /trap .*automatic_rollback.*ERR/);
  assert.match(update, /status --porcelain/);
  assert.match(update, /release-manifest\.env/);
  assert.match(update, /CONTROL_PLANE_CURRENT/);
  assert.match(update, /CANDIDATE_CONTROL_ROOT/);
  assert.match(update, /promote_candidate_control_plane/);
  assert.match(update, /BACKEND_IMAGE_DIGEST/);
  assert.match(update, /FRONTEND_IMAGE_DIGEST/);
  assert.match(update, /com\.docker\.compose\.project=\$LEGACY_COMPOSE_PROJECT/);
  assert.match(update, /com\.docker\.compose\.service=app/);
  assert.match(update, /run_compose run --rm --no-deps app[\s\S]*backup-database\.mjs --reason=pre-deploy/);
  assert.doesNotMatch(update, /exec "\$ACTIVE_CONTAINER" node apps\/backend\/scripts\/backup-database\.mjs/);
  const deploymentSequence = update.slice(update.lastIndexOf('validate_release_manifest'));
  assert.match(deploymentSequence, /create_rollback_snapshot[\s\S]*validate_candidate_source/);
  assert.match(deploymentSequence, /pull_and_verify_images[\s\S]*create_database_backup/);
  assert.match(update, /\/login \/app\/customer \/app\/internal \/app\/internal\/org-admin \/app\/platform/);
  assert.match(update, /retire_previous_application/);
  assert.match(update, /start_backup_sidecar/);
  assert.match(update, /check_production_operations/);
  assert.match(update, /retire_legacy_containers/);
  assert.match(update, /read_deployed_value/);
  assert.doesNotMatch(update, /\. "\$DEPLOYED_MANIFEST"/);
  assert.match(update, /update --restart=unless-stopped "\$CANDIDATE_CONTAINER"/);
  assert.match(update, /HostConfig\.RestartPolicy\.Name/);
  assert.match(update, /SWITCH_STARTED=true[\s\S]*ln -sfn/);
  assert.match(update, /ROLLBACK_NGINX_SITE_FILE/);
  assert.doesNotMatch(update, /rollback\.sh" \|\| true/);
  assert.match(
    update,
    /if ROLLBACK_MANIFEST=[\s\S]*"\$CANDIDATE_ROLLBACK_SCRIPT"; then[\s\S]*rm -f "\$CANDIDATE_CONTAINER"/
  );
  assert.match(update, /emit_candidate_failure_diagnostics/);
  assert.match(update, /CANDIDATE_STARTUP_DIAGNOSTICS_BEGIN/);
  assert.match(update, /logs --tail 200/);
  assert.match(update, /REDACTED/);
  assert.match(update, /emit_candidate_failure_diagnostics[\s\S]*\$DOCKER rm -f "\$CANDIDATE_CONTAINER"/);
  assert.match(update, /script.*src/);
  assert.match(rollback, /\$DOCKER start "\$ROLLBACK_ACTIVE_CONTAINER"/);
  assert.match(rollback, /\$DOCKER stop "\$CURRENT_ACTIVE_CONTAINER"/);
  assert.match(rollback, /NGINX_SITES_AVAILABLE_DIR=.*sites-available/);
  assert.match(rollback, /verify_public_frontend/);
  assert.match(rollback, /restore_backup_sidecar/);
  assert.match(rollback, /promote_control_plane "\$ROLLBACK_CONTROL_ROOT"/);
  assert.match(update, /ln -sfn/);
  assert.match(update, /nginx.*reload/);
  assert.doesNotMatch(update, /docker compose down|\$DOCKER compose down/);

  assert.match(rollback, /ROLLBACK_ACTIVE_SLOT/);
  assert.match(rollback, /ROLLBACK_ACTIVE_PORT/);
  assert.match(rollback, /health_check/);
  assert.match(rollback, /nginx.*reload/);
  assert.doesNotMatch(rollback, /docker compose down|\$DOCKER compose down/);

  assert.match(nginx, /zhangling_backend/);
  assert.match(nginx, /\/srv\/tax-app\/current\/frontend/);
  assert.match(migrationGate, /DESTRUCTIVE_MIGRATION_BLOCKED/);
  assert.match(releaseDrill, /BLUE_GREEN_RELEASE_DRILL_OK/);
  assert.match(releaseDrill, /ACTIVE_SLOT.*green/s);
  assert.match(releaseDrill, /ACTIVE_SLOT.*blue/s);
});

test('migration gate permits explicitly reviewed system-owned catalog reconciliation', () => {
  const reviewed = "+      'DELETE FROM role_permissions WHERE role_id=$1 /* release-safe: reconcile system-owned RBAC grants */',";
  assert.deepEqual(findBlockedDestructiveLines(reviewed), []);
  const reviewedOwnerReconciliation = '+DELETE FROM rbac_user_roles ur /* release-safe: revoke invalid or duplicate organization owner grants */';
  assert.deepEqual(findBlockedDestructiveLines(reviewedOwnerReconciliation), [reviewedOwnerReconciliation]);

  const multilineOwnerScopeExpanded = `${reviewedOwnerReconciliation}\n+WHERE TRUE`;
  assert.deepEqual(findBlockedDestructiveLines(multilineOwnerScopeExpanded), [reviewedOwnerReconciliation]);

  const roleScopeExpanded = "+      'DELETE FROM role_permissions WHERE role_id=$1 /* release-safe: reconcile system-owned RBAC grants */ OR TRUE',";
  assert.deepEqual(findBlockedDestructiveLines(roleScopeExpanded), [roleScopeExpanded]);
  const ownerScopeExpanded = `${reviewedOwnerReconciliation} WHERE TRUE`;
  assert.deepEqual(findBlockedDestructiveLines(ownerScopeExpanded), [ownerScopeExpanded]);

  const suffixSmuggled = `${reviewedOwnerReconciliation} DROP TABLE customer_records;`;
  assert.deepEqual(findBlockedDestructiveLines(suffixSmuggled), [suffixSmuggled]);
  const prefixSmuggled = '+DROP TABLE customer_records; DELETE FROM rbac_user_roles ur /* release-safe: revoke invalid or duplicate organization owner grants */';
  assert.deepEqual(findBlockedDestructiveLines(prefixSmuggled), [prefixSmuggled]);

  const unreviewed = '+await client.query(\'DELETE FROM customer_records WHERE organization_id=$1 /* release-safe: looks harmless */\')';
  assert.deepEqual(findBlockedDestructiveLines(unreviewed), [unreviewed]);
});

test('migration gate permits only exact reviewed SQLite T80 shadow renames', () => {
  const marker = '/* release-safe: rename verified T80 business-type source to transactional shadow */';
  for (const table of [
    'business_case_events',
    'business_cases',
    'business_object_events',
    'business_objects'
  ]) {
    const reviewed = `+ALTER TABLE ${table} RENAME TO ${table}_t80_business_type; ${marker}`;
    assert.deepEqual(findBlockedDestructiveLines(reviewed), []);
    const unreviewed = `+ALTER TABLE ${table} RENAME TO ${table}_t80_business_type;`;
    assert.deepEqual(findBlockedDestructiveLines(unreviewed), [unreviewed]);
  }

  const unrelated = `+ALTER TABLE customer_records RENAME TO business_cases_t80_business_type; ${marker}`;
  assert.deepEqual(findBlockedDestructiveLines(unrelated), [unrelated]);
  const mismatched = `+ALTER TABLE business_cases RENAME TO business_objects_t80_business_type; ${marker}`;
  assert.deepEqual(findBlockedDestructiveLines(mismatched), [mismatched]);
  const smuggled = `+ALTER TABLE business_cases RENAME TO business_cases_t80_business_type; ${marker} DROP TABLE customer_records;`;
  assert.deepEqual(findBlockedDestructiveLines(smuggled), [smuggled]);
});

test('migration gate permits only the exact reviewed T80 constraint shadow tables', () => {
  const marker = '/* release-safe: drop verified T80 business-type shadow after transactional copy */';
  for (const table of [
    'business_case_events_t80_business_type',
    'business_cases_t80_business_type',
    'business_object_events_t80_business_type',
    'business_objects_t80_business_type'
  ]) {
    assert.deepEqual(
      findBlockedDestructiveLines(`+DROP TABLE ${table}; ${marker}`),
      []
    );
    const unreviewed = `+DROP TABLE ${table};`;
    assert.deepEqual(findBlockedDestructiveLines(unreviewed), [unreviewed]);
  }

  const unrelated = `+DROP TABLE customer_records_t80_business_type; ${marker}`;
  assert.deepEqual(findBlockedDestructiveLines(unrelated), [unrelated]);
  const suffixSmuggled = `+DROP TABLE business_cases_t80_business_type; ${marker} DROP TABLE customer_records;`;
  assert.deepEqual(findBlockedDestructiveLines(suffixSmuggled), [suffixSmuggled]);
  const prefixSmuggled = `+DROP TABLE customer_records; DROP TABLE business_cases_t80_business_type; ${marker}`;
  assert.deepEqual(findBlockedDestructiveLines(prefixSmuggled), [prefixSmuggled]);
});
