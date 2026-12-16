import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createInitialStore } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { InvoiceProviderAdapter } from './providers/adapters.js';
import { normalizeProviderSettings, resolveProviderConfig } from './providers/config.js';
import { LocalMockProviderAdapter } from '../tests/helpers/provider-test-adapters.js';
import { updateProviderSettings } from './providers/settings.js';

test('backend local mock provider completes without external calls', async () => {
  let fetchCalled = false;
  const adapter = new LocalMockProviderAdapter({
    domain: 'invoice',
    fetchImpl: async () => {
      fetchCalled = true;
      throw new Error('local mock must not call fetch');
    }
  });

  const result = await executeProvider(adapter);

  assert.equal(fetchCalled, false);
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'local_mock');
  assert.equal(result.provider, 'local_mock');
  assert.equal(result.externalApiCalled, false);
  assert.equal(result.responseSummary.status, 'local_mock_completed');
  assert.equal(result.auditSummary.domain, 'invoice');
  assert.equal(result.auditSummary.operation, 'invoice.query');
});

test('backend provider production mode remains disabled by contract', () => {
  const settings = providerSettings({
    mode: 'production_disabled',
    enabled: true,
    admissionApproved: true,
    killSwitchActive: false,
    sandboxNoLegalEffectConfirmed: true,
    credentialRef: 'vault:invoice-production'
  });

  const config = resolveProviderConfig('invoice', settings, approvedEnv());

  assert.equal(config.ready, false);
  assert.equal(config.mode, 'production_disabled');
  assert.equal(config.errorCode, 'PRODUCTION_MODE_DISABLED');
});

test('backend vendor adapter sanitizes credentials and retains traceable failure metadata', async () => {
  const adapter = new InvoiceProviderAdapter({
    settings: providerSettings(approvedProviderConfig()),
    env: approvedEnv(),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    credentialResolver: async () => 'test-only-super-secret-provider-token',
    fetchImpl: async () => {
      throw new Error('upstream failed with Bearer test-only-super-secret-provider-token');
    }
  });

  const result = await executeProvider(adapter);
  const serialized = JSON.stringify(result);

  assert.equal(result.ok, false);
  assert.equal(result.externalApiCalled, true);
  assert.equal(result.mode, 'vendor_sandbox');
  assert.equal(result.provider, 'fictional-invoice-vendor');
  assert.equal(result.errorCode, 'VENDOR_REQUEST_FAILED');
  assert.equal(serialized.includes('test-only-super-secret-provider-token'), false);
  assert.match(result.errorMessage, /Bearer \[redacted\]/);
});

test('backend provider settings audit redacts credential references', () => {
  const fixture = accessFixture();

  const result = updateProviderSettings(fixture.store, fixture.adminContext, {
    providers: {
      invoice: {
        mode: 'local_mock',
        enabled: false,
        credentialRef: 'vault:sandbox/invoice-secret'
      }
    }
  });

  const audit = fixture.store.auditLogs[0];
  assert.equal(result.ok, true);
  assert.equal(result.providers.invoice.credentialRef, '[configured-reference]');
  assert.equal(audit.action, 'provider_config:updated');
  assert.equal(audit.resourceType, 'sandbox_provider_configuration');
  assert.equal(audit.result, 'denied');
  assert.match(audit.detail, /credentialReferenceConfigured/);
  assert.equal(JSON.stringify(result).includes('vault:sandbox/invoice-secret'), false);
  assert.equal(JSON.stringify(audit).includes('vault:sandbox/invoice-secret'), false);
});

test('docker deployment files use Node 24, non-root and readiness healthchecks', async () => {
  const [dockerfile, compose, smoke, postgresSmoke] = await Promise.all([
    fs.readFile(new URL('../Dockerfile', import.meta.url), 'utf8'),
    fs.readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/docker-smoke-test.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/docker-postgres-smoke-test.sh', import.meta.url), 'utf8')
  ]);
  assert.match(dockerfile, /FROM node:24-alpine/);
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /\/health\/ready/);
  assert.match(dockerfile, /STORAGE_DRIVER=postgres/);
  assert.doesNotMatch(dockerfile, /STORAGE_DRIVER=sqlite|SQLITE_DATABASE_PATH/);
  assert.doesNotMatch(dockerfile, /status===['"]ok['"]/);
  assert.match(compose, /NODE_ENV:/);
  assert.match(compose, /PORT:/);
  assert.match(compose, /STORAGE_DRIVER: postgres/);
  assert.match(compose, /pgvector\/pgvector:pg17/);
  assert.match(compose, /frontend:/);
  assert.match(compose, /\/health\/ready/);
  assert.doesNotMatch(compose, /status===['"]ok['"]/);
  assert.match(compose, /\.\/logs:\/app\/logs/);
  assert.match(smoke, /docker build/);
  assert.match(smoke, /docker run/);
  assert.match(smoke, /\/health/);
  assert.match(postgresSmoke, /node --run init:self-hosted/);
  assert.match(postgresSmoke, /\/api\/readiness/);
  assert.match(postgresSmoke, /PRODUCTION_READINESS_REQUIRED=false/);
  assert.match(postgresSmoke, /NODE_ENV=test/);
  assert.match(postgresSmoke, /ZHANGLING_DEPLOYMENT_TARGET=local-smoke/);
  assert.match(postgresSmoke, /MFA_ENFORCEMENT_REQUIRED=false/);
  assert.match(postgresSmoke, /T77_SECRET_CONTAINER_GID="\$\{T77_SECRET_CONTAINER_GID:-29977\}"/);
  assert.match(postgresSmoke, /T77_SECRET_HOST_PATH="\$\{T77_SECRET_HOST_PATH:-\$SMOKE_RUNTIME_ROOT\/secrets\}"/);
  assert.match(postgresSmoke, /mkdir -p "\$BACKUP_HOST_PATH" "\$WAL_ARCHIVE_HOST_PATH" "\$T77_SECRET_HOST_PATH"/);
  assert.match(postgresSmoke, /PLATFORM_ADMIN_USERNAME/);
  assert.match(postgresSmoke, /\/api\/auth\/change-password/);
  assert.match(postgresSmoke, /random_password\(\)[\s\S]*SmokeGate7-/);
  assert.match(postgresSmoke, /SMOKE_ADMIN_CHANGED_PASSWORD=.*random_password/);
  assert.match(postgresSmoke, /changedBody\.error \|\| 'UNKNOWN_ERROR'/);
  assert.match(postgresSmoke, /from '\.\/tests\/helpers\/login-captcha\.js'/);
  assert.match(compose, /PRODUCTION_READINESS_REQUIRED: \$\{PRODUCTION_READINESS_REQUIRED:-true\}/);
  assert.match(compose, /NODE_ENV: \$\{NODE_ENV:-production\}/);
  assert.match(compose, /ZHANGLING_DEPLOYMENT_TARGET: \$\{ZHANGLING_DEPLOYMENT_TARGET:-hongkong-gray\}/);
  assert.match(compose, /T77_SECRET_CONTAINER_GID: \$\{T77_SECRET_CONTAINER_GID:\?T77_SECRET_CONTAINER_GID is required\}/);
});

test('production preparation and demo reset cannot use the aggregate postgres store', async () => {
  const [prepareProduction, resetDemo] = await Promise.all([
    fs.readFile(new URL('../scripts/prepare-production.mjs', import.meta.url), 'utf8'),
    fs.readFile(new URL('../scripts/reset-demo-agencies.mjs', import.meta.url), 'utf8')
  ]);

  assert.match(prepareProduction, /POSTGRES_PRODUCTION_REQUIRED/);
  assert.match(prepareProduction, /STORAGE_DRIVER: 'postgres'/);
  assert.match(prepareProduction, /parseSelfHostedConfig/);
  assert.doesNotMatch(prepareProduction, /createStoreStorage|storage\.read|storage\.write|STORAGE_DRIVER=sqlite/);
  assert.match(resetDemo, /storage\.driver === 'postgres'/);
  assert.match(resetDemo, /POSTGRES_DEMO_RESET_DISABLED/);
  assert.ok(resetDemo.indexOf("storage.driver === 'postgres'") < resetDemo.indexOf('storage.read()'));
});

test('production release entry, routing, and rollback contract are fixed', async () => {
  const [deploy, nginx, ciWorkflow, releaseWorkflow, update, rollback] = await Promise.all([
    fs.readFile(new URL('../deploy.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('../deployment/nginx/tax.example.conf', import.meta.url), 'utf8'),
    fs.readFile(new URL('../../../../.github/workflows/production-ci.yml', import.meta.url), 'utf8'),
    fs.readFile(new URL('../../../../.github/workflows/production-release.yml', import.meta.url), 'utf8'),
    fs.readFile(new URL('../deployment/server/update.sh', import.meta.url), 'utf8'),
    fs.readFile(new URL('../deployment/server/rollback.sh', import.meta.url), 'utf8')
  ]);

  assert.match(deploy, /DIRECT_PRODUCTION_DEPLOY_DISABLED/);
  assert.doesNotMatch(deploy, /git pull|docker compose up|\bssh\b/i);

  assert.equal((nginx.match(/^server \{/gm) || []).length, 5);
  assert.match(nginx, /root \/srv\/tax-app\/current\/frontend;/);
  assert.match(nginx, /proxy_pass http:\/\/zhangling_backend/);
  assert.match(nginx, /X-Zhangling-Environment "staging"/);
  for (const domain of ['www.tax.example', 'app.tax.example', 'staging.tax.example']) {
    assert.ok(nginx.includes('server_name ' + domain + ';'));
  }

  assert.match(ciWorkflow, /name: Production CI/);
  assert.match(ciWorkflow, /npm run gate:production/);
  assert.match(ciWorkflow, /runs-on: \[self-hosted, zhangling-gate\]/);
  assert.doesNotMatch(ciWorkflow, /ubuntu-latest/);

  assert.match(releaseWorkflow, /name: Production Release/);
  assert.match(releaseWorkflow, /environment:\n\s+name: production/);
  assert.match(releaseWorkflow, /Validate clean tagged source/);
  assert.match(releaseWorkflow, /Build and push immutable backend/);
  assert.match(releaseWorkflow, /cosign sign --yes/);
  assert.match(releaseWorkflow, /cosign attest --yes/);
  assert.match(releaseWorkflow, /--type https:\/\/spdx\.dev\/Document/);
  assert.doesNotMatch(releaseWorkflow, /sbom: true/);
  assert.match(releaseWorkflow, /release-manifest\.env/);
  assert.match(releaseWorkflow, /gate-evidence-\$\{\{[^}]*commit_sha[^}]*\}\}\.json/);
  assert.match(releaseWorkflow, /release-evidence-\$\{\{[^}]*commit_sha[^}]*\}\}\.json/);
  assert.doesNotMatch(releaseWorkflow, /gh release upload[^\n]*--clobber/);
  assert.match(releaseWorkflow, /Blue-green production deployment/);

  assert.match(update, /validate_release_manifest/);
  assert.match(update, /MIGRATION_COMPATIBILITY/);
  assert.match(update, /create_rollback_snapshot/);
  assert.match(update, /create_database_backup/);
  assert.match(update, /CANDIDATE_SLOT/);
  assert.match(update, /start_availability_probe/);
  assert.match(update, /automatic_rollback/);
  assert.doesNotMatch(update, /compose down/);

  assert.match(rollback, /ROLLBACK_ACTIVE_SLOT/);
  assert.match(rollback, /ROLLBACK_ACTIVE_PORT/);
  assert.match(rollback, /health\/ready/);
  assert.doesNotMatch(rollback, /compose down/);

  for (const content of [nginx, ciWorkflow, releaseWorkflow, update, rollback]) {
    assert.doesNotMatch(content, /\bssh\b/i);
    assert.doesNotMatch(content, /watchtower|kubectl|kubernetes/i);
  }
});
function providerSettings(config) {
  return normalizeProviderSettings({ invoice: config });
}

function approvedProviderConfig() {
  return {
    mode: 'vendor_sandbox',
    enabled: true,
    admissionApproved: true,
    sandboxNoLegalEffectConfirmed: true,
    killSwitchActive: false,
    credentialExpiresAt: '2099-12-31T00:00:00.000Z',
    approvedHostnames: ['sandbox.vendor.example'],
    credentialRef: 'vault:sandbox/invoice-secret'
  };
}

function approvedEnv() {
  return {
    INVOICE_SANDBOX_API_URL: 'https://sandbox.vendor.example/invoice',
    P4_GATE_A_VERIFIED: 'true',
    P4_VENDOR_ADMISSION_APPROVAL_ID: 'fictional-approval-record',
    P4_APPROVED_VENDOR_NAME: 'fictional-invoice-vendor'
  };
}

function executeProvider(adapter) {
  return adapter.execute({
    operation: 'invoice.query',
    payload: {
      fictionalInvoiceReference: 'FICTIONAL-001',
      token: 'payload-token-must-be-redacted'
    },
    idempotencyKey: 'p4-completion-idempotency',
    requestId: 'p4-completion-request',
    traceId: 'p4-completion-trace'
  });
}

function accessFixture() {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.role === 'admin');
  delete admin.permissions;

  return {
    store,
    adminContext: buildTrustedAccessContext(store, admin)
  };
}
