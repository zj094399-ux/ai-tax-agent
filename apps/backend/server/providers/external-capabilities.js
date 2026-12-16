import { getModelGatewayConfig } from '../model-gateway/index.js';
import { getAlertProviderStatus } from './alert-provider.js';
import { getAttachmentStorageProviderStatus } from './attachment-storage-provider.js';
import { getOcrProviderStatus } from './ocr-provider.js';
import { resolveSearchProvider } from '../integrations/search-governance.js';
import {
  hasCurrentT77RuntimeAttestation,
  isT77RuntimeAttestationRequired
} from './t77-runtime-attestation.js';

export const CAPABILITY_CLASSIFICATIONS = Object.freeze({
  REQUIRED_CORE: 'required_core',
  DEFERRED_SAFE: 'deferred_safe',
  OPTIONAL_CHANNEL: 'optional_channel'
});

const EXTERNAL_CAPABILITY_CLASSIFICATIONS = Object.freeze({
  model: CAPABILITY_CLASSIFICATIONS.DEFERRED_SAFE,
  search: CAPABILITY_CLASSIFICATIONS.DEFERRED_SAFE,
  ocr: CAPABILITY_CLASSIFICATIONS.DEFERRED_SAFE,
  object_storage: CAPABILITY_CLASSIFICATIONS.DEFERRED_SAFE,
  alerting: CAPABILITY_CLASSIFICATIONS.DEFERRED_SAFE,
  central_logging: CAPABILITY_CLASSIFICATIONS.DEFERRED_SAFE,
  enterprise_messaging: CAPABILITY_CLASSIFICATIONS.OPTIONAL_CHANNEL
});

const CAPABILITY_VALIDATION_PREFIXES = Object.freeze({
  model: 'MODEL_PROVIDER',
  search: 'SEARCH_PROVIDER',
  ocr: 'OCR_PROVIDER',
  object_storage: 'OBJECT_STORAGE_PROVIDER',
  alerting: 'ALERT_PROVIDER',
  central_logging: 'CENTRAL_LOGGING_PROVIDER',
  enterprise_messaging: 'ENTERPRISE_MESSAGING_PROVIDER'
});

export function getCentralLoggingProviderStatus(env = process.env) {
  const provider = String(env.CENTRAL_LOGGING_PROVIDER || 'disabled').trim().toLowerCase();
  const driver = String(env.DOCKER_LOGGING_DRIVER || '').trim().toLowerCase();
  const configured = provider === 'tencent_cls_loglistener' && driver === 'json-file';
  return {
    capability: 'central_logging',
    provider: configured ? provider : 'disabled',
    configured,
    productionReady: false,
    reason: configured ? 'PROVIDER_VALIDATION_PENDING' : 'CENTRAL_LOGGING_PROVIDER_NOT_CONFIGURED'
  };
}

export function getExternalCapabilityStatuses(env = process.env, adapters = {}) {
  const model = getModelGatewayConfig(env);
  const statuses = [
    {
      capability: 'model',
      provider: model.provider || 'disabled',
      configured: model.enabled,
      productionReady: false,
      reason: model.enabled ? 'PROVIDER_VALIDATION_PENDING' : 'MODEL_GATEWAY_NOT_CONFIGURED'
    },
    getSearchProviderStatus(env),
    getOcrProviderStatus(env, adapters.ocr),
    getAttachmentStorageProviderStatus(env, adapters.objectStorage),
    getAlertProviderStatus(env),
    getCentralLoggingProviderStatus(env),
    getEnterpriseMessagingStatus(env)
  ];
  return statuses.map((status) => {
    const providerConfigured = status.capability === 'object_storage'
      && status.provider === 'local_filesystem'
      ? false
      : status.configured === true;
    const validationPrefix = CAPABILITY_VALIDATION_PREFIXES[status.capability];
    const environmentValidated = providerConfigured
      && validationPrefix
      && hasProviderValidationEvidence(env, validationPrefix);
    const runtimeAttestationValid = !environmentValidated
      || !isT77RuntimeAttestationRequired(env)
      || !requiresExternalRuntimeAttestation(status)
      || hasCurrentT77RuntimeAttestation(env, status.capability);
    const productionValidated = environmentValidated && runtimeAttestationValid;
    return normalizeCapabilityPolicyStatus({
      ...status,
      configured: providerConfigured,
      productionReady: Boolean(productionValidated),
      reason: productionValidated
        ? 'PROVIDER_VALIDATED'
        : environmentValidated && !runtimeAttestationValid
          ? 'PROVIDER_RUNTIME_ATTESTATION_UNAVAILABLE'
          : status.reason
    }, EXTERNAL_CAPABILITY_CLASSIFICATIONS[status.capability]);
  });
}

function requiresExternalRuntimeAttestation(status) {
  if (status.capability === 'object_storage') {
    return status.provider !== 'postgres_object_store';
  }
  return ['alerting', 'central_logging'].includes(status.capability);
}

function getSearchProviderStatus(env) {
  const provider = resolveSearchProvider({}, env);
  return {
    capability: 'search',
    provider: provider.configured ? provider.type : 'disabled',
    configured: provider.configured === true,
    productionReady: false,
    reason: provider.configured
      ? 'PROVIDER_VALIDATION_PENDING'
      : 'SEARCH_PROVIDER_NOT_CONFIGURED'
  };
}

export function hasProviderValidationEvidence(env, prefix) {
  const validated = String(env[`${prefix}_PRODUCTION_VALIDATED`] || '').trim().toLowerCase() === 'true';
  const evidenceId = String(env[`${prefix}_VALIDATION_EVIDENCE_ID`] || '').trim();
  return validated && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/.test(evidenceId);
}

export function normalizeCapabilityPolicyStatus(status, classification) {
  const providerConfigured = status?.configured === true;
  const productionValidated = status?.productionReady === true;
  const state = productionValidated
    ? 'available'
    : providerConfigured
      ? 'degraded'
      : 'disabled';
  return {
    ...status,
    configured: providerConfigured,
    productionReady: productionValidated,
    classification,
    state,
    interfaceReady: true,
    providerConfigured,
    productionValidated,
    activationAllowed: productionValidated,
    releaseImpact: classification === CAPABILITY_CLASSIFICATIONS.REQUIRED_CORE && !productionValidated
      ? 'block'
      : productionValidated ? 'pass' : providerConfigured ? 'block' : 'warn'
  };
}

function getEnterpriseMessagingStatus(env) {
  const providers = [];
  if (hasAll(env, [
    'WECOM_CALLBACK_TOKEN',
    'WECOM_CALLBACK_ENCODING_AES_KEY',
    'WECOM_CORP_TENANT_MAP',
    'WECOM_GROUP_COMPANY_MAP'
  ])) providers.push('wecom');
  if (hasAll(env, ['FEISHU_VERIFICATION_TOKEN', 'FEISHU_ENCRYPT_KEY'])) providers.push('feishu');
  if (hasAll(env, ['DINGTALK_CALLBACK_SECRET'])) providers.push('dingtalk');
  return {
    capability: 'enterprise_messaging',
    provider: providers.join(',') || 'disabled',
    configured: providers.length > 0,
    productionReady: false,
    reason: providers.length ? 'PROVIDER_VALIDATION_PENDING' : 'ENTERPRISE_MESSAGING_NOT_CONFIGURED'
  };
}

function hasAll(env, names) {
  return names.every((name) => Boolean(String(env[name] || '').trim()));
}
