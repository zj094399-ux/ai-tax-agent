import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { queryStructuredLogLines } from '../scripts/query-structured-logs.mjs';

const backendRoot = new URL('../', import.meta.url);
const repositoryRoot = new URL('../../../../', import.meta.url);

test('local operations compose rotates every service log without a paid collector', async () => {
  const [override, update, rootEnv, backendEnv] = await Promise.all([
    fs.readFile(new URL('docker-compose.local-operations.yml', backendRoot), 'utf8'),
    fs.readFile(new URL('deployment/server/update.sh', backendRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/.env.example', repositoryRoot), 'utf8'),
    fs.readFile(new URL('.env.example', backendRoot), 'utf8')
  ]);

  assert.match(override, /driver: local/);
  assert.match(override, /max-size: \$\{LOCAL_LOG_MAX_SIZE:-20m\}/);
  assert.match(override, /max-file: \$\{LOCAL_LOG_MAX_FILE:-5\}/);
  assert.match(override, /compress: "true"/);
  for (const service of ['storage-init', 'postgres', 'app', 'backup', 'frontend']) {
    assert.match(override, new RegExp(`^  ${service}:`, 'm'));
  }
  assert.match(update, /docker-compose\.local-operations\.yml/);
  assert.match(update, /CENTRAL_LOGGING_PROVIDER/);
  for (const env of [rootEnv, backendEnv]) {
    assert.match(env, /^LOCAL_LOG_MAX_SIZE=20m$/m);
    assert.match(env, /^LOCAL_LOG_MAX_FILE=5$/m);
  }
});

test('traceId query returns exact structured matches and ignores malformed log lines', () => {
  const lines = [
    JSON.stringify({ level: 'info', traceId: 'trace-exact-1', event: 'request_completed' }),
    'not-json',
    JSON.stringify({ level: 'error', traceId: 'trace-exact-10', event: 'request_failed' }),
    JSON.stringify({ level: 'error', traceId: 'trace-exact-1', event: 'request_failed' })
  ].join('\n');

  assert.deepEqual(queryStructuredLogLines(lines, 'trace-exact-1'), [
    { level: 'info', traceId: 'trace-exact-1', event: 'request_completed' },
    { level: 'error', traceId: 'trace-exact-1', event: 'request_failed' }
  ]);
  assert.throws(() => queryStructuredLogLines(lines, 'trace-exact-1\nforged'), {
    message: 'TRACE_ID_INVALID'
  });
  assert.throws(() => queryStructuredLogLines(lines, 'missing-trace'), {
    message: 'TRACE_ID_NOT_FOUND'
  });
});

test('production monitor independently opens or updates a stable GitHub issue on failure', async () => {
  const workflow = await fs.readFile(
    new URL('.github/workflows/production-security-monitor.yml', repositoryRoot),
    'utf8'
  );

  assert.match(workflow, /workflow_dispatch:\s*\n\s+inputs:\s*\n\s+force_failure:/);
  assert.match(workflow, /permissions:\s*\n\s+contents: read\s*\n\s+issues: write/);
  assert.match(workflow, /https:\/\/app\.tax\.example\/health\/ready/);
  assert.match(workflow, /curl --fail --silent --show-error --max-time 15 --retry 2/);
  assert.match(workflow, /check-tls-certificates\.sh --remote/);
  assert.match(workflow, /actions\/github-script@v7/);
  assert.match(workflow, /issues\.listForRepo/);
  assert.match(workflow, /issues\.create/);
  assert.match(workflow, /issues\.update/);
  assert.match(workflow, /\[Production Monitor\] 帐灵最低运维检查失败/);
  assert.match(workflow, /github\.run_id/);
  assert.doesNotMatch(workflow, /response\.text|response\.body|process\.env/);
});

test('production nginx topology inspection is read-only and redacts certificate material', async () => {
  const workflow = await fs.readFile(
    new URL('.github/workflows/production-nginx-topology.yml', repositoryRoot),
    'utf8'
  );

  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /permissions:\s*\n\s+contents: read/);
  assert.match(workflow, /runs-on: \[self-hosted, linux, zhangling-ai\]/);
  assert.match(workflow, /environment:\s*\n\s+name: production/);
  assert.match(workflow, /sudo -n nginx -T/);
  assert.match(workflow, /listen\|server_name\|include\|proxy_pass/);
  assert.doesNotMatch(workflow, /ssl_certificate|ssl_certificate_key|printenv|process\.env|secrets\./);
});

test('operations scripts gate evidence and legacy cleanup on healthy production facts', async () => {
  const [check, retire, smoke, packageJson] = await Promise.all([
    fs.readFile(new URL('scripts/check-production-operations.sh', backendRoot), 'utf8'),
    fs.readFile(new URL('scripts/retire-legacy-containers.sh', backendRoot), 'utf8'),
    fs.readFile(new URL('scripts/p0-10-operations-smoke-test.sh', backendRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/package.json', repositoryRoot), 'utf8')
  ]);

  assert.match(check, /com\.docker\.compose\.service=\$service/);
  assert.match(check, /single_service_container app/);
  assert.match(check, /single_service_container backup/);
  assert.match(check, /backup-status\.mjs/);
  assert.match(check, /query-structured-logs\.mjs/);
  assert.match(check, /x-trace-id/);
  assert.match(check, /x-operations-trace-probe: 1/);
  assert.match(check, /BACKUP_MIN_FREE_BYTES/);
  assert.match(check, /check-tls-certificates\.sh/);
  assert.match(check, /production-operations-latest\.json/);
  assert.doesNotMatch(check, /docker inspect(?!\s+-f)|\$DOCKER inspect(?!\s+-f)/);

  assert.match(retire, /mode="dry-run"/);
  assert.match(retire, /--execute/);
  assert.match(retire, /t37-staging/);
  assert.match(retire, /zhangling-frontend-t37-canary/);
  assert.match(retire, /check-production-operations\.sh/);
  assert.match(retire, /legacy-container-cleanup-latest\.json/);
  assert.doesNotMatch(retire, /docker ps -aq|docker system prune|docker container prune/);

  assert.match(smoke, /P0_10_OPERATIONS_SMOKE_OK/);
  assert.match(smoke, /BACKUP_HEALTH=unhealthy/);
  assert.match(smoke, /--execute/);
  assert.equal(JSON.parse(packageJson).scripts['test:p0-10-operations'],
    'bash apps/backend/scripts/p0-10-operations-smoke-test.sh');
});

test('production release remains rollback-capable until backup and operations evidence pass', async () => {
  const [update, workflow, compose] = await Promise.all([
    fs.readFile(new URL('deployment/server/update.sh', backendRoot), 'utf8'),
    fs.readFile(new URL('.github/workflows/production-release.yml', repositoryRoot), 'utf8'),
    fs.readFile(new URL('docker-compose.yml', backendRoot), 'utf8')
  ]);
  const sequence = update.slice(update.lastIndexOf('validate_release_manifest'));

  assert.match(update, /start_backup_sidecar\(\)/);
  assert.match(update, /run_compose up -d --no-deps backup/);
  assert.match(update, /run_compose exec -T backup node apps\/backend\/scripts\/backup-status\.mjs/);
  assert.match(update, /backup_health_status/);
  assert.match(update, /PRODUCTION_BACKUP_SIDECAR_HEALTHY/);
  assert.match(update, /backup-database\.mjs --reason=pre-deploy\s*>\/dev\/null/);
  assert.match(update, /PRODUCTION_ENCRYPTED_BACKUP_OK/);
  assert.match(compose, /backup:[\s\S]*healthcheck:[\s\S]*interval: 15s/);
  assert.match(sequence,
    /start_backup_sidecar[\s\S]*retire_previous_application[\s\S]*check_production_operations[\s\S]*retire_legacy_containers[\s\S]*check_production_operations[\s\S]*trap - ERR/);
  assert.match(update, /retire-legacy-containers\.sh" --execute/);
  assert.match(update, /production-operations-latest\.json/);
  assert.match(update, /legacy-container-cleanup-latest\.json/);
  assert.match(update, /ROLLBACK_NGINX_SITE_FILE/);
  assert.match(update, /NGINX_RELEASE_SITE_CONFIG_MISSING/);
  assert.match(update, /render_nginx_site_with_active_tls\(\)/);
  assert.match(update, /tls_fallback_names = \{'tax\.example': \{'www\.tax\.example'\}\}/);
  assert.match(update, /ACTIVE_TLS_SERVER_BLOCK_FALLBACK/);
  assert.match(update, /ACTIVE_TLS_SERVER_BLOCK_MISSING/);
  assert.match(update, /ACTIVE_TLS_CERTIFICATE_DIRECTIVES_MISSING/);
  assert.doesNotMatch(update, /render_nginx_site_for_candidate\(\)/);
  assert.doesNotMatch(update, /NGINX_ACTIVE_BACKEND_ROUTE_MISSING/);

  assert.match(workflow, /docker-compose\.local-operations\.yml/);
  assert.match(workflow, /production-operations-latest\.json/);
  assert.match(workflow, /legacy-container-cleanup-latest\.json/);
  assert.match(workflow, /release-evidence-\$\{\{[^}]*commit_sha[^}]*\}\}\.json/);
  assert.doesNotMatch(workflow, /gh release upload[^\n]*--clobber/);
});

test('self-hosted release evidence upload does not require GitHub CLI', async () => {
  const [workflow, packageJson] = await Promise.all([
    fs.readFile(new URL('.github/workflows/production-release.yml', repositoryRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/package.json', repositoryRoot), 'utf8')
  ]);
  const preflight = workflow.slice(workflow.indexOf('  preflight-runner:'), workflow.indexOf('  build-and-attest:'));
  const evidenceUpload = workflow.slice(workflow.indexOf('      - name: Publish minimum operations evidence'));

  assert.doesNotMatch(preflight, /for command in curl gh python3 rsync nginx/);
  assert.match(evidenceUpload, /upload-release-evidence\.sh/);
  assert.match(
    evidenceUpload,
    /RELEASE_EVIDENCE_NAMES:\s+production-limited-host-admission-latest\.json production-operations-latest\.json legacy-container-cleanup-latest\.json/
  );
  assert.doesNotMatch(evidenceUpload, /gh release upload/);
  assert.equal(JSON.parse(packageJson).scripts['test:release-evidence-upload'],
    'bash apps/backend/scripts/release-evidence-upload-smoke-test.sh');
});

test('limited production release gates the two-core host and rate-limits GET-only health probes', async () => {
  const [workflow, nginx, packageJson] = await Promise.all([
    fs.readFile(new URL('.github/workflows/production-release.yml', repositoryRoot), 'utf8'),
    fs.readFile(new URL('deployment/nginx/tax.example.conf', backendRoot), 'utf8'),
    fs.readFile(new URL('AI财税员工/package.json', repositoryRoot), 'utf8')
  ]);

  for (const value of [
    'PRODUCTION_CAPACITY_PROFILE=limited_2vcpu',
    'HTTP_ADMISSION_TOTAL_ACTIVE=10',
    'HTTP_ADMISSION_STANDARD_ACTIVE=8',
    'HTTP_ADMISSION_QUEUE_MAX=20',
    'HTTP_ADMISSION_QUEUE_TIMEOUT_MS=3000',
    'HTTP_ADMISSION_RETRY_AFTER_SECONDS=5',
    'LAUNCH_MAX_ORGANIZATIONS=5',
    'LAUNCH_MAX_CUSTOMER_ACCOUNTS_PER_ORG=100',
    'LAUNCH_MAX_FINANCE_USERS_PER_ORG=5'
  ]) assert.match(workflow, new RegExp(value));
  assert.match(workflow, /enable_real_attachment_upload:[\s\S]*?default: false/);
  assert.match(workflow, /derive-clamav-release-config\.sh[\s\S]*?--requested "\$REAL_ATTACHMENT_UPLOAD_REQUESTED"/);
  assert.match(workflow, /printf 'REAL_ATTACHMENT_UPLOAD_ENABLED=%s\\n' "\$REAL_ATTACHMENT_UPLOAD_ENABLED"/);
  assert.match(workflow,
    /name: Blue-green production deployment[\s\S]*?name: Publish minimum operations evidence[\s\S]*?LIMITED_HOST_ADMISSION_OUTPUT=\/srv\/tax-app\/operations\/production-limited-host-admission-latest\.json[\s\S]*?production-limited-host-admission\.sh/);
  assert.match(workflow, /production-limited-host-admission\.sh/);
  assert.match(workflow, /production-limited-host-admission-latest\.json/);
  assert.match(nginx, /limit_req_zone \$binary_remote_addr zone=zhangling_health_rate:10m rate=2r\/s/);
  assert.match(nginx, /limit_conn_zone \$binary_remote_addr zone=zhangling_health_conn:10m/);
  const applicationServer = nginx.indexOf('server_name app.tax.example;');
  for (const route of ['/health', '/health/live', '/health/ready']) {
    const start = nginx.indexOf(`location = ${route}`, applicationServer);
    assert.notEqual(start, -1, route);
    const block = nginx.slice(start, nginx.indexOf('\n    }', start));
    assert.match(block, /limit_req zone=zhangling_health_rate burst=4 nodelay/);
    assert.match(block, /limit_conn zhangling_health_conn 2/);
    assert.match(block, /limit_except GET \{ deny all; \}/);
  }
  assert.equal(JSON.parse(packageJson).scripts['test:production-limited-host-admission'],
    'bash apps/backend/scripts/production-limited-host-admission-smoke-test.sh');
});
