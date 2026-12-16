import { pathToFileURL } from 'node:url';
import { runAgentModelCompletion } from '../server/model-gateway/index.js';
import { runGovernedWebSearch } from '../server/integrations/search-service.js';
import { buildManualHandoffAuditDetails } from '../server/manual-handoff/audit.js';
import { createAlertProvider } from '../server/providers/alert-provider.js';
import { getExternalCapabilityStatuses } from '../server/providers/external-capabilities.js';
import { createOcrProvider } from '../server/providers/ocr-provider.js';

const EXPECTED_PROVIDERS = Object.freeze({
  model: 'disabled',
  search: 'disabled',
  ocr: 'disabled',
  object_storage: 'local_filesystem',
  alerting: 'disabled',
  central_logging: 'disabled',
  enterprise_messaging: 'disabled'
});

const FORBIDDEN_CONFIGURATION_FIELDS = Object.freeze([
  'DEEPSEEK_API_KEY',
  'BOCHA_SEARCH_API_KEY',
  'SEARCH_API_KEY',
  'SEARCH_API_URL',
  'SEARCH_PROVIDER_VALIDATION_EVIDENCE_ID',
  'OCR_ENDPOINT',
  'OCR_API_KEY',
  'OCR_PROVIDER_VALIDATION_EVIDENCE_ID',
  'OBJECT_STORAGE_ENDPOINT',
  'OBJECT_STORAGE_BUCKET',
  'OBJECT_STORAGE_REGION',
  'OBJECT_STORAGE_CREDENTIAL_REF',
  'OBJECT_STORAGE_PROVIDER_VALIDATION_EVIDENCE_ID',
  'ALERT_WEBHOOK_URL',
  'ALERT_PROVIDER_VALIDATION_EVIDENCE_ID',
  'CENTRAL_LOGGING_ENDPOINT',
  'CENTRAL_LOGGING_PROVIDER_VALIDATION_EVIDENCE_ID',
  'WECOM_CALLBACK_TOKEN',
  'WECOM_CALLBACK_ENCODING_AES_KEY',
  'WECOM_CORP_TENANT_MAP',
  'WECOM_GROUP_COMPANY_MAP',
  'FEISHU_VERIFICATION_TOKEN',
  'FEISHU_ENCRYPT_KEY',
  'DINGTALK_CALLBACK_SECRET',
  'ENTERPRISE_MESSAGING_PROVIDER_VALIDATION_EVIDENCE_ID'
]);

const VALIDATION_FLAGS = Object.freeze([
  'MODEL_PROVIDER_PRODUCTION_VALIDATED',
  'SEARCH_PROVIDER_PRODUCTION_VALIDATED',
  'OCR_PROVIDER_PRODUCTION_VALIDATED',
  'OBJECT_STORAGE_PROVIDER_PRODUCTION_VALIDATED',
  'ALERT_PROVIDER_PRODUCTION_VALIDATED',
  'CENTRAL_LOGGING_PROVIDER_PRODUCTION_VALIDATED',
  'ENTERPRISE_MESSAGING_PROVIDER_PRODUCTION_VALIDATED'
]);

export async function validateProductionDeferredCapabilities(env = process.env, {
  fetchImpl = globalThis.fetch
} = {}) {
  if (String(env.EXTERNAL_CAPABILITY_POLICY || '').trim().toLowerCase() !== 'deferred') {
    throw codedError('DEFERRED_CAPABILITY_POLICY_REQUIRED');
  }
  if (FORBIDDEN_CONFIGURATION_FIELDS.some((name) => Boolean(String(env[name] || '').trim()))) {
    throw codedError('DEFERRED_PROVIDER_CONFIGURATION_PRESENT');
  }
  if (VALIDATION_FLAGS.some((name) => String(env[name] || '').trim().toLowerCase() === 'true')) {
    throw codedError('DEFERRED_PROVIDER_ACTIVATION_PRESENT');
  }
  assertRuntimeSelectors(env);

  let outboundCallCount = 0;
  const guardedFetch = async (...args) => {
    outboundCallCount += 1;
    if (typeof fetchImpl !== 'function') throw codedError('FETCH_UNAVAILABLE');
    return fetchImpl(...args);
  };

  const statuses = getExternalCapabilityStatuses(env);
  if (statuses.length !== Object.keys(EXPECTED_PROVIDERS).length) {
    throw codedError('DEFERRED_CAPABILITY_SET_INVALID');
  }
  for (const status of statuses) {
    if (EXPECTED_PROVIDERS[status.capability] !== status.provider
      || status.productionValidated !== false
      || status.activationAllowed !== false
      || status.productionReady !== false) {
      throw codedError('DEFERRED_CAPABILITY_ACTIVATED');
    }
  }

  const model = await runAgentModelCompletion({
    env,
    fetchImpl: guardedFetch,
    agent: { type: 'customer_service' },
    purpose: 'deferred_validation',
    messages: [{ role: 'user', content: 'synthetic validation only' }]
  });
  const search = await runGovernedWebSearch('synthetic public policy validation', {
    env,
    fetchImpl: guardedFetch
  });
  const ocr = await createOcrProvider({ env }).recognize({
    documentId: 'synthetic-validation-document'
  });
  const alert = await createAlertProvider({ env, fetchImpl: guardedFetch }).dispatch([
    { code: 'SYNTHETIC_DEFERRED_VALIDATION', severity: 'info', value: 0, threshold: 1 }
  ]);

  requireFailure(model?.ok === false && model?.reason === 'MODEL_GATEWAY_NOT_CONFIGURED');
  requireFailure(Array.isArray(search?.items) && search.items.length === 0);
  requireFailure(ocr?.ok === false && ocr?.status === 'needs_manual_review'
    && ocr?.externalApiCalled === false && ocr?.errorCode === 'OCR_PROVIDER_NOT_CONFIGURED');
  requireFailure(alert?.sent === false && alert?.manualActionRequired === true
    && alert?.reason === 'ALERT_PROVIDER_NOT_CONFIGURED');
  if (outboundCallCount !== 0) throw codedError('DEFERRED_OUTBOUND_CALL_DETECTED');

  return {
    ok: true,
    policy: 'deferred',
    capabilities: statuses.map(safeCapability),
    handoffs: [
      safeHandoff('model', model.reason),
      safeHandoff('search', 'SEARCH_EXECUTION_DISABLED'),
      safeHandoff('ocr', ocr.errorCode),
      safeHandoff('alerting', alert.reason)
    ],
    outboundCallCount,
    syntheticDataOnly: true
  };
}

function assertRuntimeSelectors(env) {
  const valid = String(env.NODE_ENV || '').trim().toLowerCase() === 'production'
    && String(env.MODEL_PROVIDER || '').trim().toLowerCase() === 'disabled'
    && String(env.MODEL_GATEWAY_ENABLED || '').trim().toLowerCase() === 'false'
    && String(env.SEARCH_EXECUTION_ENABLED || '').trim().toLowerCase() === 'false'
    && String(env.OCR_PROVIDER || '').trim().toLowerCase() === 'disabled'
    && String(env.ATTACHMENT_STORAGE_PROVIDER || '').trim().toLowerCase() === 'local_filesystem'
    && String(env.ALERT_PROVIDER || '').trim().toLowerCase() === 'disabled'
    && String(env.CENTRAL_LOGGING_PROVIDER || '').trim().toLowerCase() === 'disabled'
    && String(env.DOCKER_LOGGING_DRIVER || '').trim().toLowerCase() === 'local';
  if (!valid) throw codedError('DEFERRED_RUNTIME_SELECTOR_INVALID');
}

function safeCapability(status) {
  return {
    capability: status.capability,
    provider: status.provider,
    classification: status.classification,
    state: status.state,
    reason: status.reason,
    configured: status.configured,
    productionValidated: status.productionValidated,
    activationAllowed: status.activationAllowed,
    releaseImpact: status.releaseImpact
  };
}

function safeHandoff(capability, reasonCode) {
  const details = buildManualHandoffAuditDetails({
    operatorId: 'system',
    reasonCode,
    reason: 'Deferred external capability requires manual handling.',
    requestType: `${capability}_deferred_validation`,
    requestId: 'synthetic-validation-request',
    resourceId: 'synthetic-validation-resource',
    summary: 'Synthetic production validation without customer data.',
    finalStatus: 'pending_manual'
  }).manualHandoff;
  return {
    capability,
    manualActionRequired: true,
    reasonCode: details.reasonCode,
    finalStatus: details.finalStatus
  };
}

function requireFailure(condition) {
  if (!condition) throw codedError('DEFERRED_MANUAL_HANDOFF_INVALID');
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

async function main() {
  try {
    const result = await validateProductionDeferredCapabilities(process.env);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${String(error?.code || error?.message || 'DEFERRED_CAPABILITY_VALIDATION_FAILED')}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
