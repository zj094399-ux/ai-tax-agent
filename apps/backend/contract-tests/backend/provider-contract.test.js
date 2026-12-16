import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialStore } from '../../server/logic.js';
import { buildTrustedAccessContext } from '../../server/security/access-context.js';
import { InvoiceProviderAdapter } from '../../server/providers/adapters.js';
import { normalizeProviderSettings, resolveProviderConfig } from '../../server/providers/config.js';
import { LocalMockProviderAdapter } from '../../tests/helpers/provider-test-adapters.js';
import { updateProviderSettings } from '../../server/providers/settings.js';

test('backend contract: local mock provider never performs external calls', async () => {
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
  assert.equal(result.externalApiCalled, false);
  assert.equal(result.mode, 'local_mock');
  assert.equal(result.provider, 'local_mock');
  assert.equal(result.responseSummary.status, 'local_mock_completed');
  assert.equal(result.auditSummary.domain, 'invoice');
});

test('backend contract: production provider mode is explicitly non-executable', () => {
  const settings = normalizeProviderSettings({
    invoice: {
      mode: 'production_disabled',
      enabled: true,
      admissionApproved: true,
      sandboxNoLegalEffectConfirmed: true,
      killSwitchActive: false,
      credentialRef: 'vault:production/invoice-secret'
    }
  });

  const config = resolveProviderConfig('invoice', settings, approvedEnv());

  assert.equal(config.ready, false);
  assert.equal(config.mode, 'production_disabled');
  assert.equal(config.errorCode, 'PRODUCTION_MODE_DISABLED');
});

test('backend contract: vendor sandbox calls are bounded and credential-safe', async () => {
  const requests = [];
  const adapter = new InvoiceProviderAdapter({
    settings: normalizeProviderSettings({ invoice: approvedProviderConfig() }),
    env: approvedEnv(),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    credentialResolver: async () => 'contract-test-secret-token',
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return new Response(JSON.stringify({
        success: true,
        status: 'accepted',
        sandboxReference: 'sandbox-contract-001',
        ignoredSecret: 'must-not-be-returned'
      }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-request-id': 'provider-request-001' }
      });
    }
  });

  const result = await executeProvider(adapter);

  assert.equal(requests.length, 1);
  assert.equal(result.ok, true);
  assert.equal(result.externalApiCalled, true);
  assert.equal(result.mode, 'vendor_sandbox');
  assert.equal(result.provider, 'fictional-invoice-vendor');
  assert.equal(result.providerRequestId, 'provider-request-001');
  assert.equal(requests[0].options.headers.authorization, 'Bearer contract-test-secret-token');
  assert.equal(JSON.stringify(result).includes('contract-test-secret-token'), false);
  assert.equal(JSON.stringify(result).includes('must-not-be-returned'), false);
});

test('backend contract: provider settings API redacts credential references in result and audit', () => {
  const store = createInitialStore();
  const admin = store.users.find((user) => user.id === 'user_admin');
  const context = buildTrustedAccessContext(store, admin);

  const result = updateProviderSettings(store, context, {
    providers: {
      invoice: {
        mode: 'local_mock',
        enabled: false,
        credentialRef: 'vault:contract/invoice-secret'
      }
    }
  });

  const audit = store.auditLogs[0];
  assert.equal(result.ok, true);
  assert.equal(result.providers.invoice.credentialRef, '[configured-reference]');
  assert.equal(audit.action, 'provider_config:updated');
  assert.equal(audit.resourceType, 'sandbox_provider_configuration');
  assert.match(audit.detail, /credentialReferenceConfigured/);
  assert.equal(JSON.stringify(result).includes('vault:contract/invoice-secret'), false);
  assert.equal(JSON.stringify(audit).includes('vault:contract/invoice-secret'), false);
});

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
    idempotencyKey: 'backend-contract-idempotency',
    requestId: 'backend-contract-request',
    traceId: 'backend-contract-trace'
  });
}
