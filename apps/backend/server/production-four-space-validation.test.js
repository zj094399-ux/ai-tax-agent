import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

import { buildFourSpaceValidationOperator } from '../scripts/seed-four-space-validation.mjs';
import { enterWorkspaceIfNeeded } from '../tests/helpers/workspace-navigation.js';

const repositoryRoot = new URL('../../../../', import.meta.url);

test('four-space fixture creates one scoped finance operator without returning credentials', () => {
  const operator = buildFourSpaceValidationOperator({
    organizationId: 'tenant_t38',
    enterpriseId: 'enterprise_t38',
    password: 'ServiceT38E2E2026',
    createdAt: '2026-07-14T00:00:00.000Z'
  });

  assert.deepEqual(operator.roles, ['finance_operator', 'reviewer']);
  assert.equal(operator.id, 'user_tenant_t38_service');
  assert.equal(operator.username, 'service');
  assert.equal(operator.organizationId, 'tenant_t38');
  assert.equal(operator.enterpriseId, 'enterprise_t38');
  assert.deepEqual(operator.securityMetadata, {
    security: {
      schemaVersion: 1,
      passwordPolicyVersion: 2,
      mustChangePassword: false
    }
  });
  assert.equal(JSON.stringify(operator.publicResult).includes('ServiceT38E2E2026'), false);
});

test('four-space fixture never seeds legacy password metadata', async () => {
  const source = await fs.readFile(new URL('../scripts/seed-four-space-validation.mjs', import.meta.url), 'utf8');

  assert.doesNotMatch(source, /\{"mustChangePassword":false\}/);
  assert.match(source, /securityMetadata/);
});

test('four-space fixture resets only the disposable enterprise onboarding state', async () => {
  const source = await fs.readFile(new URL('../scripts/seed-four-space-validation.mjs', import.meta.url), 'utf8');

  assert.match(source, /UPDATE enterprises[\s\S]*onboarding_status='INIT'[\s\S]*organization_id=\$1 AND id=\$2/);
});

test('four-space fixture seeds a scoped synthetic voucher suggestion without file content', async () => {
  const source = await fs.readFile(new URL('../scripts/seed-four-space-validation.mjs', import.meta.url), 'utf8');

  assert.match(source, /INSERT INTO bookkeeping_documents/);
  assert.match(source, /INSERT INTO bookkeeping_ocr_results/);
  assert.match(source, /INSERT INTO voucher_drafts/);
  assert.match(source, /synthetic_attachment_t38/);
  assert.doesNotMatch(source, /content_base64|contentBase64/);
});

test('four-space fixture exposes a synthetic filing receipt to the workspace without enabling uploads', async () => {
  const source = await fs.readFile(new URL('../scripts/seed-four-space-validation.mjs', import.meta.url), 'utf8');

  assert.match(source, /INSERT INTO chat_attachments/);
  assert.match(source, /INSERT INTO messages/);
  assert.match(source, /INSERT INTO message_metadata/);
  assert.match(source, /t38-receipt\.png/);
  assert.match(source, /synthetic_attachment_t38_receipt/);
  assert.doesNotMatch(source, /content_base64|contentBase64/);
});

test('four-space login helper accepts a single-workspace automatic route', async () => {
  let clicks = 0;
  let waited = false;
  const page = {
    locator(selector) {
      assert.equal(selector, '[data-workspace-option="admin"]');
      return { async click() { clicks += 1; } };
    },
    async waitForFunction(_predicate, input, options) {
      waited = true;
      assert.deepEqual(input, { workspaceId: 'admin', destinationPath: '/app/internal/org-admin' });
      assert.deepEqual(options, { timeout: 30000 });
    },
    url() {
      return 'http://127.0.0.1/app/internal/org-admin';
    }
  };

  await enterWorkspaceIfNeeded(page, {
    workspace: 'admin',
    expectedPath: '/app/internal/org-admin'
  });

  assert.equal(waited, true);
  assert.equal(clicks, 0);
});

test('four-space login helper still selects an offered multi-workspace destination', async () => {
  let clicks = 0;
  const page = {
    locator() {
      return { async click() { clicks += 1; } };
    },
    async waitForFunction() {},
    url() {
      return 'http://127.0.0.1/login';
    }
  };

  await enterWorkspaceIfNeeded(page, {
    workspace: 'admin',
    expectedPath: '/app/internal/org-admin'
  });

  assert.equal(clicks, 1);
});

test('Docker four-space validation uses PostgreSQL, digest images, loopback ports and destructive cleanup', async () => {
  const [wrapper, packageFile] = await Promise.all([
    fs.readFile(new URL('../scripts/docker-four-space-validation.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('AI财税员工/package.json', repositoryRoot), 'utf8')
  ]);

  assert.match(wrapper, /STORAGE_DRIVER=postgres/);
  assert.match(wrapper, /BACKEND_IMAGE/);
  assert.match(wrapper, /FRONTEND_IMAGE/);
  assert.match(wrapper, /127\.0\.0\.1/);
  assert.match(wrapper, /seed-four-space-validation\.mjs/);
  assert.match(wrapper, /compose_fixture_node apps\/backend\/scripts\/init-self-hosted-tenant\.mjs/);
  assert.match(wrapper, /compose_fixture_node apps\/backend\/scripts\/seed-four-space-validation\.mjs/);
  for (const name of [
    'SELF_HOSTED_TENANT_ID',
    'SELF_HOSTED_TENANT_NAME',
    'SELF_HOSTED_ENTERPRISE_ID',
    'SELF_HOSTED_ENTERPRISE_NAME',
    'SELF_HOSTED_ADMIN_USERNAME',
    'SELF_HOSTED_ADMIN_INITIAL_PASSWORD',
    'SELF_HOSTED_CUSTOMER_USERNAME',
    'SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD'
  ]) assert.match(wrapper, new RegExp(`-e "${name}=\\$${name}"`));
  assert.doesNotMatch(
    wrapper,
    /POSTGRES_HOST=127\.0\.0\.1[\s\S]*node apps\/backend\/scripts\/(?:init-self-hosted-tenant|seed-four-space-validation)\.mjs/
  );
  assert.match(wrapper, /E2E_FRONTEND_URL/);
  assert.match(wrapper, /E2E_PUBLIC_WEBSITE_URL="\$FRONTEND_URL\/index\.html"/);
  const frontendReadyCheck = wrapper.indexOf('"$FRONTEND_URL/health"');
  const browserValidation = wrapper.indexOf('E2E_FRONTEND_URL="$FRONTEND_URL"');
  assert.ok(frontendReadyCheck >= 0, '四端验收必须等待前端健康端点');
  assert.ok(frontendReadyCheck < browserValidation, '前端就绪检查必须早于浏览器验收');
  assert.match(wrapper, /OCR_PROVIDER=local_deterministic/);
  assert.match(wrapper, /EXTERNAL_CAPABILITY_POLICY=deferred/);
  assert.match(wrapper, /REAL_ATTACHMENT_UPLOAD_ENABLED=true/);
  assert.match(wrapper, /E2E_EXPECT_UPLOAD_DISABLED=false/);
  assert.match(wrapper, /ATTACHMENT_STORAGE_PROVIDER=postgres_object_store/);
  assert.match(wrapper, /ATTACHMENT_SECURITY_SCAN_PROVIDER=restricted_file/);
  assert.match(wrapper, /docker compose[\s\S]*down -v/);
  assert.match(wrapper, /production-four-space-latest\.json/);
  assert.doesNotMatch(wrapper, /zhangling-production_default|production-postgres|POSTGRES_PORT=5432/);
  assert.equal(
    JSON.parse(packageFile).scripts['test:production-four-space'],
    'bash apps/backend/scripts/docker-four-space-validation.sh'
  );
});

test('capacity validation warms read paths before measured concurrency stages', async () => {
  const wrapper = await fs.readFile(new URL('../scripts/docker-capacity-smoke-test.sh', import.meta.url), 'utf8');

  assert.match(wrapper, /CAPACITY_READ_WARMUP_CONCURRENCY/);
  assert.match(wrapper, /for scenario in bootstrap tickets approvals accounting-books; do[\s\S]*--concurrency="\$CAPACITY_READ_WARMUP_CONCURRENCY"/);
  assert.match(wrapper, /capacity-warmup-/);
});

test('production host wrapper verifies the deployed release and publishes only sanitized summaries', async () => {
  const wrapper = await fs.readFile(new URL('../scripts/production-capacity-four-space-validation.sh', import.meta.url), 'utf8');

  assert.match(wrapper, /RELEASE_TAG/);
  assert.match(wrapper, /BACKEND_IMAGE/);
  assert.match(wrapper, /FRONTEND_IMAGE/);
  assert.match(wrapper, /DEPLOYED_MANIFEST/);
  assert.match(wrapper, /RUNTIME_ENV_FILE/);
  assert.match(wrapper, /PUBLIC_HEALTH_URL/);
  assert.match(wrapper, /docker-capacity-smoke-test\.sh/);
  assert.match(wrapper, /docker-four-space-validation\.sh/);
  assert.match(wrapper, /production-capacity-host-admission\.sh/);
  assert.match(wrapper, /MINIMUM_EFFECTIVE_CPU_CORES=4/);
  assert.match(wrapper, /production-capacity-host-admission\.json/);
  assert.match(wrapper, /CAPACITY_WRITE_STAGES="100 500 1000"/);
  assert.match(wrapper, /127\.0\.0\.1/);
  assert.match(wrapper, /cleanup_project/);
  assert.match(wrapper, /temporaryResourcesCleaned/);
  assert.match(wrapper, /productionDatabaseConnected/);
  assert.match(wrapper, /syntheticDataOnly/);
  assert.match(wrapper, /production-capacity-diagnostics\.json/);
  assert.match(wrapper, /CAPACITY_DIAGNOSTICS_OUTPUT/);
  assert.doesNotMatch(wrapper, /zhangling-production_default|production-postgres|--network\s+zhangling-production/);
});

test('limited capacity validation preserves only its explicit compose environment through sudo', async () => {
  const wrapper = await fs.readFile(
    new URL('../scripts/production-limited-capacity-validation.sh', import.meta.url),
    'utf8'
  );

  assert.match(wrapper, /DOCKER_PRESERVE_ENV=/);
  for (const name of [
    'BACKUP_HOST_PATH',
    'WAL_ARCHIVE_HOST_PATH',
    'POSTGRES_PASSWORD',
    'BACKEND_IMAGE',
    'PRODUCTION_CAPACITY_PROFILE',
    'T77_SECRET_CONTAINER_GID'
  ]) assert.match(wrapper, new RegExp(name));
  assert.match(wrapper, /--preserve-env="\$DOCKER_PRESERVE_ENV"/);
  assert.doesNotMatch(wrapper, /\bsudo -E\b/);
  assert.match(wrapper, /export T77_SECRET_CONTAINER_GID=30000/);
  assert.match(wrapper, /export DEEPSEEK_API_KEY=""/);
  assert.match(wrapper, /export WECOM_CALLBACK_TOKEN=""/);
  assert.match(wrapper, /export ENTERPRISE_MESSAGING_PROVIDER_PRODUCTION_VALIDATED=false/);
  assert.match(wrapper, /export ALERT_WEBHOOK_URL=""/);
  assert.doesNotMatch(wrapper, /CENTRAL_LOGGING_ENDPOINT/);
  assert.match(wrapper, /LOGIN_CAPTCHA_HELPER="\$REPO_ROOT\/apps\/backend\/tests\/helpers\/login-captcha\.js"/);
  assert.match(wrapper, /pathToFileURL\(process\.env\.LOGIN_CAPTCHA_HELPER\)/);
  assert.doesNotMatch(wrapper, /from '\.\/apps\/backend\/tests\/helpers\/login-captcha\.js'/);
  assert.match(wrapper, /random_password\(\)[\s\S]*Zl9/);
  assert.match(wrapper, /CAPACITY_ADMIN_PASSWORD="\$\(random_password\)"/);
  assert.match(wrapper, /CAPACITY_CUSTOMER_PASSWORD="\$\(random_password\)"/);
});

test('protected production workflow validates immutable digests and preserves diagnostics as release evidence', async () => {
  const workflow = await fs.readFile(new URL('.github/workflows/production-capacity-four-space-validation.yml', repositoryRoot), 'utf8');

  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /runs-on: \[self-hosted, linux, zhangling-ai\]/);
  assert.match(workflow, /environment:\s*\n\s*name: production/);
  assert.match(workflow, /release-manifest\.env/);
  assert.match(workflow, /BACKEND_IMAGE/);
  assert.match(workflow, /FRONTEND_IMAGE/);
  assert.match(workflow, /production-capacity-four-space-validation\.sh/);
  assert.match(workflow, /production-capacity-host-admission\.sh/);
  assert.match(workflow, /MINIMUM_EFFECTIVE_CPU_CORES=4/);
  assert.match(workflow, /RELEASE_EVIDENCE_NAMES: production-capacity-latest\.json production-four-space-latest\.json/);
  assert.match(workflow, /production-capacity-latest\.json/);
  assert.match(workflow, /production-four-space-latest\.json/);
  assert.match(workflow, /if: always\(\)/);
  assert.doesNotMatch(workflow, /actions\/upload-artifact@v4/);
  assert.match(workflow, /production-capacity-diagnostics-latest\.json/);
  assert.match(workflow, /production-capacity-host-admission-latest\.json/);
  assert.match(workflow, /export RELEASE_EVIDENCE_NAMES="\$\{evidence_names\[\*\]\}"/);
  assert.match(workflow, /cat "\$diagnostics"/);
});

test('limited production workflow publishes sanitized evidence to the immutable release without artifact storage', async () => {
  const [workflow, uploader] = await Promise.all([
    fs.readFile(new URL('.github/workflows/production-limited-capacity-validation.yml', repositoryRoot), 'utf8'),
    fs.readFile(new URL('../scripts/upload-release-evidence.sh', import.meta.url), 'utf8')
  ]);

  assert.match(workflow, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(workflow, /GITHUB_REPOSITORY: \$\{\{ github\.repository \}\}/);
  assert.match(workflow, /RELEASE_TAG: \$\{\{ inputs\.release_tag \}\}/);
  assert.match(workflow, /OPERATIONS_ARTIFACT_DIR: \/srv\/tax-app\/operations/);
  assert.match(workflow, /RELEASE_EVIDENCE_NAMES: production-limited-host-admission-latest\.json production-limited-capacity-latest\.json/);
  assert.match(workflow, /upload-release-evidence\.sh/);
  assert.doesNotMatch(workflow, /actions\/upload-artifact@v4/);
  const workflowShellBodies = [...workflow.matchAll(/^\s+run: \|\n((?:\s{10,}.*\n?)*)/gm)]
    .map((match) => match[1])
    .join('\n');
  assert.doesNotMatch(workflowShellBodies, /\$\{\{\s*inputs\./,
    'capacity inputs must enter shell only through quoted environment variables');
  assert.match(uploader, /production-limited-host-admission-latest\.json/);
  assert.match(uploader, /production-limited-capacity-latest\.json/);
});

test('limited four-space workflow validates the deployed digest in isolation and publishes distinct evidence', async () => {
  const [workflow, wrapper, uploader] = await Promise.all([
    fs.readFile(new URL('.github/workflows/production-limited-four-space-validation.yml', repositoryRoot), 'utf8'),
    fs.readFile(new URL('../scripts/production-limited-four-space-validation.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/upload-release-evidence.sh', import.meta.url), 'utf8')
  ]);

  assert.match(workflow, /runs-on: \[self-hosted, linux, zhangling-ai\]/);
  assert.match(workflow, /environment:\s*\n\s*name: production/);
  assert.match(workflow, /ref: \$\{\{ inputs\.commit_sha \}\}/);
  assert.match(workflow, /actions\/setup-node@v4[\s\S]*node-version: 24/);
  assert.match(workflow, /working-directory: AI财税员工[\s\S]*npm ci[\s\S]*npx playwright install --with-deps chromium/);
  assert.match(workflow, /sudo install -d -m 0700 \/root\/\.cache\/ms-playwright/);
  assert.match(workflow, /sudo cp -a "\$HOME\/\.cache\/ms-playwright\/\." \/root\/\.cache\/ms-playwright\//);
  assert.match(workflow, /release-manifest\.env/);
  assert.match(workflow, /production-limited-four-space-validation\.sh/);
  assert.match(workflow, /OPERATIONS_ARTIFACT_DIR: \/srv\/tax-app\/operations/);
  assert.match(workflow, /RELEASE_EVIDENCE_NAMES: production-limited-four-space-latest\.json/);
  assert.match(workflow, /upload-release-evidence\.sh/);
  assert.doesNotMatch(workflow, /actions\/upload-artifact@v4/);
  const workflowShellBodies = [...workflow.matchAll(/^\s+run: \|\n((?:\s{10,}.*\n?)*)/gm)]
    .map((match) => match[1])
    .join('\n');
  assert.doesNotMatch(workflowShellBodies, /\$\{\{\s*inputs\./,
    'manual workflow inputs must enter shell only through quoted environment variables');

  assert.match(wrapper, /DEPLOYED_MANIFEST/);
  assert.match(wrapper, /PUBLIC_HEALTH_URL/);
  assert.match(wrapper, /production-limited-host-admission\.sh/);
  assert.match(wrapper, /docker-four-space-validation\.sh/);
  assert.match(wrapper, /FOUR_SPACE_BUILD=false/);
  assert.match(wrapper, /cleanup_project/);
  assert.match(wrapper, /limited_2vcpu/);
  assert.match(wrapper, /production-limited-four-space-latest\.json/);
  assert.match(wrapper, /productionDatabaseConnected/);
  assert.match(wrapper, /syntheticDataOnly/);
  assert.doesNotMatch(wrapper, /MINIMUM_EFFECTIVE_CPU_CORES=4/);
  assert.doesNotMatch(wrapper, /docker-capacity-smoke-test\.sh/);
  assert.match(uploader, /production-limited-four-space-latest\.json/);
});
