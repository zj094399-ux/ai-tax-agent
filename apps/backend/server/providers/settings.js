import { appendAuthorizationAudit, hasPermission } from '../security/access-context.js';
import { PERMISSIONS } from '../db/statuses.js';
import {
  normalizeProviderSettings,
  runStartupSecurityChecks
} from './config.js';

export function updateProviderSettings(store, context, payload) {
  if (!hasPermission(context, PERMISSIONS.PROVIDER_CONFIG_MANAGE)) {
    throw codedError('PERMISSION_DENIED');
  }
  if (Object.values(payload.providers || {}).some((config) => {
    return !['local_mock', 'vendor_sandbox', 'production_disabled'].includes(config?.mode);
  })) {
    throw codedError('PRODUCTION_MODE_FORBIDDEN');
  }
  if (Object.entries(payload.providers || {}).some(([domain, config]) => {
    return domain !== 'invoice' && config?.mode === 'vendor_sandbox';
  })) {
    throw codedError('P4_SINGLE_PROVIDER_SCOPE_REQUIRED');
  }
  const current = normalizeProviderSettings(store.settings?.integrations?.sandboxProviders);
  const merged = Object.fromEntries(Object.entries(payload.providers || {}).map(([domain, config]) => [
    domain,
    {
      ...config,
      credentialRef: !config.credentialRef || config.credentialRef === '[configured-reference]'
        ? current[domain]?.credentialRef || ''
        : config.credentialRef
    }
  ]));
  const next = normalizeProviderSettings(merged);
  const checks = runStartupSecurityChecks(next);
  if (!checks.ok) {
    const error = codedError('PROVIDER_CONFIGURATION_UNSAFE');
    error.details = checks.issues.map((item) => item.code);
    throw error;
  }
  store.settings.integrations.sandboxProviders = next;
  store.runtimeSignals = store.runtimeSignals || {};
  const killSwitchChanged = Object.keys(next).some((domain) => {
    return next[domain].killSwitchActive !== current[domain].killSwitchActive;
  });
  if (killSwitchChanged) {
    store.runtimeSignals.killSwitchOperations =
      Number(store.runtimeSignals.killSwitchOperations || 0) + 1;
  }
  appendAuthorizationAudit(store, {
    context,
    action: 'provider_config:updated',
    resourceType: 'sandbox_provider_configuration',
    details: {
      providers: Object.fromEntries(Object.entries(next).map(([domain, config]) => [domain, {
        mode: config.mode,
        enabled: config.enabled,
        admissionApproved: config.admissionApproved,
        sandboxNoLegalEffectConfirmed: config.sandboxNoLegalEffectConfirmed,
        killSwitchActive: config.killSwitchActive,
        credentialExpiresAt: config.credentialExpiresAt,
        approvedHostnames: config.approvedHostnames,
        credentialReferenceConfigured: Boolean(config.credentialRef)
      }]))
    }
  });
  return {
    ok: true,
    providers: redactProviderSettings(next)
  };
}

export function redactProviderSettings(settings) {
  return Object.fromEntries(Object.entries(normalizeProviderSettings(settings)).map(([domain, config]) => [
    domain,
    {
      ...config,
      credentialRef: config.credentialRef ? '[configured-reference]' : ''
    }
  ]));
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
