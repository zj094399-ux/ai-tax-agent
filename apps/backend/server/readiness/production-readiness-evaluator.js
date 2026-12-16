import {
  isProductionReadinessRequired,
  runStartupSecurityChecks
} from '../providers/config.js';
import { getExternalCapabilityStatuses } from '../providers/external-capabilities.js';

const DEPENDENCY_STATES = new Set(['available', 'disabled', 'degraded', 'unavailable']);

export function evaluateProductionReadiness({
  env = process.env,
  storageHealth = null,
  modelProbe = null,
  startupCheck = runStartupSecurityChecks({}, env),
  capabilityStatuses = getExternalCapabilityStatuses(env),
  now = () => new Date().toISOString()
} = {}) {
  const checkedAt = now();
  const checkedAtMs = new Date(checkedAt).getTime();
  const productionRequired = isProductionReadinessRequired(env);
  const storageDriver = String(storageHealth?.driver || env.STORAGE_DRIVER || '').trim().toLowerCase();
  const postgresSelected = ['postgres', 'postgresql'].includes(storageDriver);
  const storageAvailable = Boolean(storageHealth?.ok) && (!productionRequired || postgresSelected);
  const migrationsAvailable = postgresSelected
    ? Boolean(storageHealth?.ok && storageHealth?.migrationsReady === true)
    : !productionRequired && Boolean(storageHealth?.ok);

  const critical = [
    dependency({
      id: 'configuration',
      classification: 'critical',
      state: startupCheck?.ok ? 'available' : 'degraded',
      reason: startupCheck?.ok
        ? 'CORE_CONFIGURATION_VALID'
        : 'CORE_CONFIGURATION_INVALID'
    }),
    dependency({
      id: 'postgres_storage',
      classification: 'critical',
      state: storageAvailable ? 'available' : 'unavailable',
      reason: storageAvailable
        ? postgresSelected ? 'POSTGRES_STORAGE_AVAILABLE' : 'NON_PRODUCTION_STORAGE_AVAILABLE'
        : productionRequired && !postgresSelected
          ? 'PRODUCTION_POSTGRES_REQUIRED'
          : 'STORAGE_UNAVAILABLE'
    }),
    dependency({
      id: 'database_migrations',
      classification: 'critical',
      state: migrationsAvailable ? 'available' : 'unavailable',
      reason: migrationsAvailable
        ? postgresSelected ? 'DATABASE_MIGRATIONS_READY' : 'MIGRATIONS_NOT_REQUIRED_FOR_NON_PRODUCTION_STORAGE'
        : 'DATABASE_MIGRATIONS_NOT_READY'
    })
  ];
  const optional = capabilityStatuses.map((status) => optionalDependency(status, {
    env,
    modelProbe,
    checkedAtMs
  }));
  const dependencies = [...critical, ...optional];
  const summary = summarize(dependencies, checkedAt);
  const ok = summary.block === 0;

  return {
    ok,
    status: ok ? 'ready' : 'not_ready',
    checkedAt: summary.checkedAt,
    summary,
    checks: Object.fromEntries(dependencies.map((item) => [item.id, item.state])),
    checkList: dependencies.map(toCheck),
    dependencies: { critical, optional }
  };
}

function optionalDependency(status, { env, modelProbe, checkedAtMs }) {
  const id = safeIdentifier(status?.capability, 'unknown_optional_dependency');
  const requested = activationRequested(id, status, env);
  if (!requested) {
    return dependency({
      id,
      classification: 'optional',
      state: 'disabled',
      reason: safeReason(status?.reason, 'PROVIDER_NOT_CONFIGURED')
    });
  }

  if (id === 'model') {
    const probeFresh = Boolean(modelProbe?.checkedAt)
      && Number.isFinite(checkedAtMs)
      && checkedAtMs - new Date(modelProbe.checkedAt).getTime() >= 0
      && checkedAtMs - new Date(modelProbe.checkedAt).getTime() < 10 * 60 * 1000;
    if (modelProbe?.ok === true && probeFresh) {
      return dependency({
        id,
        classification: 'optional',
        state: 'available',
        reason: 'MODEL_PROBE_PASSED'
      });
    }
    return dependency({
      id,
      classification: 'optional',
      state: 'degraded',
      reason: safeReason(modelProbe?.error, 'MODEL_PROBE_REQUIRED')
    });
  }

  return dependency({
    id,
    classification: 'optional',
    state: status?.productionReady === true || status?.productionValidated === true
      ? 'available'
      : 'degraded',
    reason: status?.productionReady === true || status?.productionValidated === true
      ? 'PROVIDER_VALIDATED'
      : safeReason(status?.reason, 'PROVIDER_VALIDATION_REQUIRED')
  });
}

function activationRequested(id, status, env) {
  if (id === 'object_storage') {
    const provider = String(status?.provider || '').trim().toLowerCase();
    return String(env.REAL_ATTACHMENT_UPLOAD_ENABLED || '').trim().toLowerCase() === 'true'
      || !['', 'disabled', 'local_filesystem'].includes(provider);
  }
  if (id === 'ocr') {
    const provider = String(status?.provider || '').trim().toLowerCase();
    return status?.providerConfigured === true && !['', 'disabled', 'local_deterministic'].includes(provider);
  }
  return status?.providerConfigured === true || status?.configured === true;
}

function dependency({ id, classification, state, reason }) {
  return {
    id: safeIdentifier(id, 'unknown_dependency'),
    classification,
    state: DEPENDENCY_STATES.has(state) ? state : 'unavailable',
    reason: safeReason(reason, 'DEPENDENCY_STATUS_UNKNOWN')
  };
}

function summarize(dependencies, checkedAt) {
  const counts = dependencies.reduce((result, item) => {
    result[item.state] += 1;
    return result;
  }, { available: 0, disabled: 0, degraded: 0, unavailable: 0 });
  return {
    status: counts.degraded || counts.unavailable ? 'blocked' : 'ready',
    ...counts,
    pass: counts.available,
    warn: counts.disabled,
    block: counts.degraded + counts.unavailable,
    total: dependencies.length,
    checkedAt
  };
}

function toCheck(item) {
  return {
    id: item.id,
    group: item.classification === 'critical' ? '核心生产依赖' : '可选外部能力',
    status: item.state === 'available' ? 'pass' : item.state === 'disabled' ? 'warn' : 'block',
    state: item.state,
    reason: item.reason
  };
}

function safeIdentifier(value, fallback) {
  const text = String(value || '').trim().toLowerCase();
  return /^[a-z][a-z0-9_]{0,79}$/.test(text) ? text : fallback;
}

function safeReason(value, fallback) {
  const text = String(value || '').trim().toUpperCase();
  return /^[A-Z][A-Z0-9_]{0,119}$/.test(text) ? text : fallback;
}
