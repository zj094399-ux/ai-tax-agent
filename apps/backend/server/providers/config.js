import net from 'node:net';
import { parseTrustedOrigins } from '../security/csrf-origin.js';
import { resolveProductionCapacityProfile } from '../http/production-capacity-profile.js';
import { hasProviderValidationEvidence } from './external-capabilities.js';

export const PROVIDER_MODES = Object.freeze([
  'local_mock',
  'vendor_sandbox',
  'production_disabled'
]);

export const PROVIDER_DOMAINS = Object.freeze([
  'invoice',
  'vat',
  'corporate_income_tax',
  'personal_income_tax',
  'social_security',
  'housing_fund'
]);

const DOMAIN_ENV = Object.freeze({
  invoice: 'INVOICE_SANDBOX_API_URL',
  vat: 'VAT_SANDBOX_API_URL',
  corporate_income_tax: 'CORPORATE_INCOME_TAX_SANDBOX_API_URL',
  personal_income_tax: 'PERSONAL_INCOME_TAX_SANDBOX_API_URL',
  social_security: 'SOCIAL_SECURITY_SANDBOX_API_URL',
  housing_fund: 'HOUSING_FUND_SANDBOX_API_URL'
});

export function defaultProviderSettings() {
  return Object.fromEntries(PROVIDER_DOMAINS.map((domain) => [domain, {
    mode: 'local_mock',
    enabled: false,
    approvedHostnames: [],
    credentialRef: '',
    admissionApproved: false,
    sandboxNoLegalEffectConfirmed: false,
    killSwitchActive: true,
    credentialExpiresAt: '',
    connectTimeoutMs: 1500,
    readTimeoutMs: 3500,
    maxResponseBytes: 256 * 1024,
    maxRetries: 0
  }]));
}

export function normalizeProviderSettings(settings = {}) {
  const defaults = defaultProviderSettings();
  return Object.fromEntries(PROVIDER_DOMAINS.map((domain) => {
    const incoming = settings?.[domain] || {};
    const mode = PROVIDER_MODES.includes(incoming.mode) ? incoming.mode : 'local_mock';
    return [domain, {
      ...defaults[domain],
      ...incoming,
      mode,
      enabled: mode === 'vendor_sandbox' && incoming.enabled === true,
      approvedHostnames: uniqueHostnames(incoming.approvedHostnames),
      credentialRef: safeReference(incoming.credentialRef),
      admissionApproved: incoming.admissionApproved === true,
      sandboxNoLegalEffectConfirmed: incoming.sandboxNoLegalEffectConfirmed === true,
      killSwitchActive: incoming.killSwitchActive !== false,
      credentialExpiresAt: safeTimestamp(incoming.credentialExpiresAt),
      connectTimeoutMs: boundedNumber(incoming.connectTimeoutMs, 100, 5000, 1500),
      readTimeoutMs: boundedNumber(incoming.readTimeoutMs, 100, 10000, 3500),
      maxResponseBytes: boundedNumber(incoming.maxResponseBytes, 1024, 1024 * 1024, 256 * 1024),
      maxRetries: boundedNumber(incoming.maxRetries, 0, 2, 0)
    }];
  }));
}

export function resolveProviderConfig(domain, settings = {}, env = process.env) {
  if (!PROVIDER_DOMAINS.includes(domain)) return disabled('UNSUPPORTED_PROVIDER_DOMAIN');
  const normalized = normalizeProviderSettings(settings)[domain];
  if (normalized.mode === 'production_disabled') {
    return disabled('PRODUCTION_MODE_DISABLED', { domain, mode: normalized.mode });
  }
  if (normalized.mode === 'local_mock') {
    return {
      ready: true,
      domain,
      mode: 'local_mock',
      environment: 'sandbox',
      provider: 'local_mock',
      ...normalized
    };
  }
  if (!normalized.enabled) {
    return disabled('VENDOR_SANDBOX_DISABLED', { domain, mode: normalized.mode });
  }
  if (normalized.killSwitchActive) {
    return disabled('VENDOR_KILL_SWITCH_ACTIVE', { domain, mode: normalized.mode });
  }
  const endpoint = String(env[DOMAIN_ENV[domain]] || '').trim();
  if (!endpoint) return disabled('VENDOR_ENDPOINT_MISSING', { domain, mode: normalized.mode });
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return disabled('VENDOR_ENDPOINT_INVALID', { domain, mode: normalized.mode });
  }
  if (url.protocol !== 'https:') {
    return disabled('VENDOR_HTTPS_REQUIRED', { domain, mode: normalized.mode });
  }
  if (!normalized.approvedHostnames.includes(url.hostname.toLowerCase())) {
    return disabled('VENDOR_HOST_NOT_APPROVED', { domain, mode: normalized.mode });
  }
  if (!normalized.credentialRef) {
    return disabled('VENDOR_CREDENTIAL_REFERENCE_MISSING', { domain, mode: normalized.mode });
  }
  if (!normalized.admissionApproved) {
    return disabled('VENDOR_ADMISSION_NOT_APPROVED', { domain, mode: normalized.mode });
  }
  if (String(env.P4_GATE_A_VERIFIED || '').toLowerCase() !== 'true') {
    return disabled('DEPLOYMENT_GATE_NOT_VERIFIED', { domain, mode: normalized.mode });
  }
  if (!String(env.P4_VENDOR_ADMISSION_APPROVAL_ID || '').trim()) {
    return disabled('VENDOR_APPROVAL_RECORD_MISSING', { domain, mode: normalized.mode });
  }
  if (!String(env.P4_APPROVED_VENDOR_NAME || '').trim()) {
    return disabled('APPROVED_VENDOR_NAME_MISSING', { domain, mode: normalized.mode });
  }
  if (!normalized.sandboxNoLegalEffectConfirmed) {
    return disabled('VENDOR_SANDBOX_EFFECT_NOT_CONFIRMED', { domain, mode: normalized.mode });
  }
  if (!normalized.credentialExpiresAt) {
    return disabled('VENDOR_CREDENTIAL_EXPIRY_MISSING', { domain, mode: normalized.mode });
  }
  if (new Date(normalized.credentialExpiresAt).getTime() <= Date.now() + 24 * 60 * 60 * 1000) {
    return disabled('VENDOR_CREDENTIAL_EXPIRED_OR_EXPIRING', { domain, mode: normalized.mode });
  }
  return {
    ready: true,
    domain,
    mode: 'vendor_sandbox',
    environment: 'sandbox',
    provider: String(env.P4_APPROVED_VENDOR_NAME).slice(0, 80),
    endpoint: url,
    ...normalized
  };
}

export function runStartupSecurityChecks(settings = {}, env = process.env) {
  const issues = [];
  issues.push(...productionEnvironmentIssues(env));
  if (String(env.PROVIDER_EXECUTION_ENV || '').toLowerCase() === 'production') {
    issues.push(issue('PRODUCTION_MODE_FORBIDDEN', 'block'));
  }
  for (const name of ['TOKEN_SECRET', 'CUSTOMER_INITIAL_PASSWORD', 'SERVICE_INITIAL_PASSWORD', 'ADMIN_INITIAL_PASSWORD', 'PLATFORM_ADMIN_INITIAL_PASSWORD']) {
    const value = String(env[name] || '');
    if (value && /^(change-me|password|123456|secret|example|placeholder|qwer1234)$/i.test(value)) {
      issues.push(issue(`DANGEROUS_${name}`, 'block'));
    }
  }
  for (const domain of PROVIDER_DOMAINS) {
    const config = resolveProviderConfig(domain, settings, env);
    if (settings?.[domain]?.mode === 'vendor_sandbox' && !config.ready) {
      issues.push(issue(`${domain.toUpperCase()}_${config.errorCode}`, 'block'));
    }
  }
  if (String(env.LOG_LEVEL || '').toLowerCase() === 'trace') {
    issues.push(issue('TRACE_LOGGING_FORBIDDEN', 'block'));
  }
  return {
    ok: !issues.some((item) => item.severity === 'block'),
    issues
  };
}

export function isProductionReadinessRequired(env = process.env) {
  return String(env.PRODUCTION_READINESS_REQUIRED || '').toLowerCase() === 'true'
    || String(env.NODE_ENV || '').toLowerCase() === 'production'
    || ['production', 'hongkong-gray', 'hk-gray'].includes(String(env.ZHANGLING_DEPLOYMENT_TARGET || '').toLowerCase());
}

export function getExternalCapabilityPolicy(env = process.env) {
  return String(env.EXTERNAL_CAPABILITY_POLICY || 'strict').trim().toLowerCase();
}

export function isModelProbeRequiredForReadiness(env = process.env) {
  if (!isProductionReadinessRequired(env)) return false;
  if (getExternalCapabilityPolicy(env) !== 'deferred') return true;
  const explicitProvider = String(env.MODEL_PROVIDER || env.LLM_PROVIDER || '').trim().toLowerCase();
  const provider = explicitProvider || (String(env.DEEPSEEK_API_KEY || '').trim() ? 'deepseek' : 'disabled');
  return provider === 'deepseek'
    && String(env.MODEL_GATEWAY_ENABLED || '').trim().toLowerCase() !== 'false'
    && Boolean(String(env.DEEPSEEK_API_KEY || '').trim());
}

export function productionEnvironmentIssues(env = process.env) {
  const productionRequired = isProductionReadinessRequired(env);
  if (!productionRequired) return [];
  const issues = [];
  const capacityProfile = resolveProductionCapacityProfile(env, { productionRequired });
  issues.push(...capacityProfile.issues);
  const externalCapabilityPolicy = getExternalCapabilityPolicy(env);
  const deferredExternalCapabilities = externalCapabilityPolicy === 'deferred';
  const messageCredentialGroups = [
    [
      'WECOM_CALLBACK_TOKEN',
      'WECOM_CALLBACK_ENCODING_AES_KEY',
      'WECOM_CORP_TENANT_MAP',
      'WECOM_GROUP_COMPANY_MAP'
    ],
    ['FEISHU_VERIFICATION_TOKEN', 'FEISHU_ENCRYPT_KEY'],
    ['DINGTALK_CALLBACK_SECRET']
  ];
  if (!['strict', 'deferred'].includes(externalCapabilityPolicy)) {
    issues.push(issue('EXTERNAL_CAPABILITY_POLICY_INVALID', 'block'));
  }
  for (const name of requiredProductionBaseEnvNames(env)) {
    if (!String(env[name] || '').trim()) issues.push(issue(`MISSING_${name}`, 'block'));
  }
  if (deferredExternalCapabilities) {
    const modelRequested = String(env.MODEL_GATEWAY_ENABLED || '').toLowerCase() === 'true'
      || (String(env.MODEL_PROVIDER || '').toLowerCase() === 'deepseek'
        && String(env.MODEL_GATEWAY_ENABLED || '').toLowerCase() !== 'false');
    if (modelRequested && !String(env.DEEPSEEK_API_KEY || '').trim()) {
      issues.push(issue('MISSING_DEEPSEEK_API_KEY', 'block'));
    }
    if (modelRequested && String(env.DEEPSEEK_API_KEY || '').trim()) {
      requireProviderValidationEvidence(issues, env, 'MODEL_PROVIDER');
    }
  }
  let messagingProviderConfigured = false;
  for (const names of messageCredentialGroups) {
    const configuredNames = names.filter((name) => Boolean(String(env[name] || '').trim()));
    if (configuredNames.length > 0 && configuredNames.length < names.length) {
      for (const name of names) {
        const code = `MISSING_${name}`;
        if (!String(env[name] || '').trim() && !issues.some((item) => item.code === code)) {
          issues.push(issue(code, 'block'));
        }
      }
    }
    if (configuredNames.length === names.length) messagingProviderConfigured = true;
  }
  if (messagingProviderConfigured) {
    if (String(env.IM_REPLAY_HMAC_SECRET || '').length < 32) {
      issues.push(issue('IM_REPLAY_HMAC_SECRET_TOO_SHORT', 'block'));
    }
    requireProviderValidationEvidence(issues, env, 'ENTERPRISE_MESSAGING_PROVIDER');
  }
  const ocrProvider = String(env.OCR_PROVIDER || '').trim().toLowerCase();
  if (ocrProvider && !['disabled', 'local_deterministic'].includes(ocrProvider)) {
    requireProviderValidationEvidence(issues, env, 'OCR_PROVIDER');
  }
  if (String(env.SEARCH_EXECUTION_ENABLED || '').trim().toLowerCase() === 'true') {
    requireProviderValidationEvidence(issues, env, 'SEARCH_PROVIDER');
  }
  const storageProvider = String(env.ATTACHMENT_STORAGE_PROVIDER || '').trim().toLowerCase();
  if (storageProvider && storageProvider !== 'local_filesystem') {
    requireProviderValidationEvidence(issues, env, 'OBJECT_STORAGE_PROVIDER');
  }
  const realAttachmentUploadEnabled =
    String(env.REAL_ATTACHMENT_UPLOAD_ENABLED || '').trim().toLowerCase() === 'true';
  if (realAttachmentUploadEnabled) {
    const scanEnabled =
      String(env.ATTACHMENT_SECURITY_SCAN_ENABLED || '').trim().toLowerCase() === 'true';
    const scanProvider =
      String(env.ATTACHMENT_SECURITY_SCAN_PROVIDER || '').trim().toLowerCase();
    if (!scanEnabled) {
      issues.push(issue('ATTACHMENT_SECURITY_SCAN_REQUIRED', 'block'));
    }
    const scanProviderAllowed = scanProvider === 'clamav'
      || (scanProvider === 'restricted_file' && storageProvider === 'postgres_object_store');
    if (!scanProviderAllowed) {
      issues.push(issue('ATTACHMENT_SECURITY_SCAN_PROVIDER_INVALID', 'block'));
    }
    if (!numberInRange(env.ATTACHMENT_SECURITY_SCAN_TIMEOUT_MS, 100, 30000)) {
      issues.push(issue('ATTACHMENT_SECURITY_SCAN_TIMEOUT_INVALID', 'block'));
    }
    if (!numberInRange(env.ATTACHMENT_SECURITY_SCAN_MAX_RETRIES, 0, 1)) {
      issues.push(issue('ATTACHMENT_SECURITY_SCAN_RETRY_POLICY_INVALID', 'block'));
    }
    requireProviderValidationEvidence(issues, env, 'ATTACHMENT_SECURITY_SCAN_PROVIDER');
    const scanEvidenceId = String(
      env.ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_ID || ''
    ).trim();
    const scanEvidenceRef = String(
      env.ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_EVIDENCE_REF || ''
    ).trim();
    if (scanProvider === 'clamav') {
      const clamAvSocketPath = String(env.CLAMAV_SOCKET_PATH || '').trim();
      if (!isControlledScannerSocketConfiguration(clamAvSocketPath)) {
        issues.push(issue('CLAMAV_SOCKET_PATH_INVALID', 'block'));
      }
      if (String(env.CLAMAV_HOST || '').trim() || String(env.CLAMAV_PORT || '').trim()) {
        issues.push(issue('CLAMAV_TCP_TRANSPORT_FORBIDDEN', 'block'));
      }
      if (!numberInRange(env.CLAMAV_SOCKET_GID, 2000, 60000)) {
        issues.push(issue('CLAMAV_SOCKET_GID_INVALID', 'block'));
      }
      if (!numberInRange(
        env.CLAMAV_SOCKET_TIMEOUT_MS || env.ATTACHMENT_SECURITY_SCAN_TIMEOUT_MS,
        100,
        30000
      )) {
        issues.push(issue('CLAMAV_SOCKET_TIMEOUT_INVALID', 'block'));
      }
      if (!numberInRange(env.CLAMAV_MAX_STREAM_BYTES, 1, 1024 * 1024)) {
        issues.push(issue('CLAMAV_MAX_STREAM_BYTES_INVALID', 'block'));
      }
      if (!isCredentialReference(scanEvidenceRef)) {
        issues.push(issue('ATTACHMENT_SECURITY_SCAN_EVIDENCE_REFERENCE_INVALID', 'block'));
      }
      if (!/^clamav-probe-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
        .test(scanEvidenceId)
        && !issues.some((item) =>
          item.code === 'ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_REQUIRED')) {
        issues.push(issue('ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_REQUIRED', 'block'));
      }
    } else if (scanProvider === 'restricted_file') {
      if (scanEvidenceId !== 'restricted-file-v1'
        && !issues.some((item) =>
          item.code === 'ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_REQUIRED')) {
        issues.push(issue('ATTACHMENT_SECURITY_SCAN_PROVIDER_VALIDATION_REQUIRED', 'block'));
      }
      if (scanEvidenceRef) {
        issues.push(issue('ATTACHMENT_SECURITY_SCAN_EVIDENCE_REFERENCE_INVALID', 'block'));
      }
    }
  }
  if (String(env.STORAGE_DRIVER || '').toLowerCase() !== 'postgres') {
    issues.push(issue('PRODUCTION_STORAGE_DRIVER_NOT_POSTGRES', 'block'));
  }
  const hasConnectionString = Boolean(String(env.DATABASE_URL || env.POSTGRES_URL || '').trim());
  const hasPostgresParts = ['POSTGRES_HOST', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD']
    .every((name) => Boolean(String(env[name] || '').trim()));
  if (!hasConnectionString && !hasPostgresParts) {
    issues.push(issue('POSTGRES_CONNECTION_ENV_MISSING', 'block'));
  }
  for (const name of ['CUSTOMER_INITIAL_PASSWORD', 'SERVICE_INITIAL_PASSWORD', 'ADMIN_INITIAL_PASSWORD']) {
    const value = String(env[name] || '').trim();
    if (value === '123456') issues.push(issue(`DEFAULT_${name}`, 'block'));
  }
  if (/^qwer1234$/i.test(String(env.PLATFORM_ADMIN_INITIAL_PASSWORD || '').trim())) {
    issues.push(issue('DANGEROUS_PLATFORM_ADMIN_INITIAL_PASSWORD', 'block'));
  }
  if (String(env.TOKEN_SECRET || '').length < 32) issues.push(issue('TOKEN_SECRET_TOO_SHORT', 'block'));
  if (String(env.LOGIN_RATE_LIMIT_SECRET || '').trim()
    && String(env.LOGIN_RATE_LIMIT_SECRET).length < 32) {
    issues.push(issue('LOGIN_RATE_LIMIT_SECRET_TOO_SHORT', 'block'));
  }
  if (String(env.ENCRYPTION_KEY || '').length < 32) issues.push(issue('ENCRYPTION_KEY_TOO_SHORT', 'block'));
  const trustedOrigins = parseTrustedOrigins(env.TRUSTED_WEB_ORIGINS);
  if (trustedOrigins.size === 0 || [...trustedOrigins].some((origin) => !origin.startsWith('https://'))) {
    issues.push(issue('TRUSTED_WEB_ORIGINS_INVALID', 'block'));
  }
  const alertProvider = String(env.ALERT_PROVIDER || '').trim().toLowerCase();
  const alertWebhookUrl = String(env.ALERT_WEBHOOK_URL || '').trim();
  const alertWebhookReference = String(env.ALERT_WEBHOOK_URL_REF || '').trim();
  const alertRequested = !deferredExternalCapabilities
    || Boolean(alertWebhookUrl)
    || (alertProvider && alertProvider !== 'disabled');
  if (alertRequested && alertWebhookUrl && !isHttpsUrl(alertWebhookUrl)) {
    issues.push(issue('ALERT_WEBHOOK_URL_INVALID', 'block'));
  }
  if (alertRequested && alertWebhookUrl) {
    issues.push(issue('ALERT_WEBHOOK_PLAINTEXT_FORBIDDEN', 'block'));
  }
  if (alertRequested && !isCredentialReference(alertWebhookReference)) {
    issues.push(issue('ALERT_WEBHOOK_REFERENCE_INVALID', 'block'));
  }
  if (alertRequested && !hasValidAlertApprovedHostnames(env.ALERT_WEBHOOK_APPROVED_HOSTNAMES)) {
    issues.push(issue('ALERT_WEBHOOK_HOST_ALLOWLIST_INVALID', 'block'));
  }
  if (alertProvider && !['disabled', 'https_webhook'].includes(alertProvider)) {
    issues.push(issue('ALERT_PROVIDER_INVALID', 'block'));
  }
  if (alertRequested) {
    requireProviderValidationEvidence(issues, env, 'ALERT_PROVIDER');
  }
  const centralLoggingProvider = String(env.CENTRAL_LOGGING_PROVIDER || '').trim().toLowerCase();
  const centralLoggingRequested = !deferredExternalCapabilities
    || !['', 'disabled'].includes(centralLoggingProvider);
  if (centralLoggingRequested && ['', 'disabled'].includes(centralLoggingProvider)) {
    issues.push(issue('CENTRAL_LOGGING_PROVIDER_REQUIRED', 'block'));
  }
  if (centralLoggingRequested
    && !['', 'disabled', 'tencent_cls_loglistener'].includes(centralLoggingProvider)) {
    issues.push(issue('CENTRAL_LOGGING_PROVIDER_INVALID', 'block'));
  }
  if (centralLoggingRequested
    && String(env.DOCKER_LOGGING_DRIVER || '').trim().toLowerCase() !== 'json-file') {
    issues.push(issue('CENTRAL_LOGGING_DRIVER_REQUIRED', 'block'));
  }
  if (centralLoggingRequested) {
    requireProviderValidationEvidence(issues, env, 'CENTRAL_LOGGING_PROVIDER');
  }
  if (!numberInRange(env.AUDIT_RETENTION_DAYS, 2555, 3650)) {
    issues.push(issue('AUDIT_RETENTION_POLICY_INVALID', 'block'));
  }
  if (!numberInRange(env.LOG_RETENTION_DAYS, 90, 365)) {
    issues.push(issue('LOG_RETENTION_POLICY_INVALID', 'block'));
  }
  if (!numberInRange(env.SECRET_ROTATION_DAYS, 1, 90)) {
    issues.push(issue('SECRET_ROTATION_POLICY_INVALID', 'block'));
  }
  if (['postgres', 'root'].includes(resolvePostgresUsername(env))) {
    issues.push(issue('POSTGRES_SUPERUSER_FORBIDDEN', 'block'));
  }
  return issues;
}

export function requiredProductionEnvNames(env = process.env) {
  return [
    ...requiredProductionBaseEnvNames(env),
    'POSTGRES_HOST',
    'POSTGRES_DB',
    'POSTGRES_USER',
    'POSTGRES_PASSWORD',
    'DATABASE_URL 或 POSTGRES_URL'
  ];
}

function requiredProductionBaseEnvNames(env = process.env) {
  const names = [
    'STORAGE_DRIVER',
    'ENCRYPTION_KEY',
    'TOKEN_SECRET',
    'CUSTOMER_INITIAL_PASSWORD',
    'SERVICE_INITIAL_PASSWORD',
    'ADMIN_INITIAL_PASSWORD',
    'PLATFORM_ADMIN_USERNAME',
    'PLATFORM_ADMIN_INITIAL_PASSWORD',
    'TRUSTED_WEB_ORIGINS',
    'AUDIT_RETENTION_DAYS',
    'LOG_RETENTION_DAYS',
    'SECRET_ROTATION_DAYS'
  ];
  if (getExternalCapabilityPolicy(env) !== 'deferred') {
    names.push(
      'DEEPSEEK_API_KEY',
      'WECOM_CALLBACK_TOKEN',
      'WECOM_CALLBACK_ENCODING_AES_KEY',
      'WECOM_CORP_TENANT_MAP',
      'WECOM_GROUP_COMPANY_MAP',
      'ALERT_WEBHOOK_URL_REF',
      'ALERT_WEBHOOK_APPROVED_HOSTNAMES',
      'DOCKER_LOGGING_DRIVER'
    );
  }
  return names;
}

function isHttpsUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function isCredentialReference(value) {
  return /^file:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(String(value || ''));
}

function hasValidAlertApprovedHostnames(value) {
  const entries = String(value || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return entries.length > 0 && entries.every((entry) => (
    entry !== 'localhost'
    && !entry.endsWith('.localhost')
    && !entry.includes('*')
    && !net.isIP(entry)
    && entry.length <= 253
    && entry.split('.').every((label) => (
      label.length > 0
      && label.length <= 63
      && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
    ))
  ));
}

function resolvePostgresUsername(env) {
  const explicitUser = String(env.POSTGRES_USER || '').trim().toLowerCase();
  if (explicitUser) return explicitUser;
  const connectionString = String(env.DATABASE_URL || env.POSTGRES_URL || '').trim();
  if (!connectionString) return '';
  try {
    return decodeURIComponent(new URL(connectionString).username).trim().toLowerCase();
  } catch {
    return '';
  }
}

function numberInRange(value, minimum, maximum) {
  const number = Number(value);
  return Number.isInteger(number) && number >= minimum && number <= maximum;
}

function requireProviderValidationEvidence(issues, env, prefix) {
  if (!hasProviderValidationEvidence(env, prefix)) {
    issues.push(issue(`${prefix}_VALIDATION_REQUIRED`, 'block'));
  }
}

function isControlledScannerSocketConfiguration(value) {
  return /^\/run\/clamav\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value);
}

export function isForbiddenTargetAddress(address) {
  const family = net.isIP(address);
  if (!family) return true;
  if (family === 4) return isForbiddenIpv4(address);

  const value = ipv6ToBigInt(address);
  if (value === null) return true;
  if ((value >> 32n) === 0xffffn) {
    return isForbiddenIpv4(bigIntToIpv4(value & 0xffff_ffffn));
  }

  // Outbound webhooks only need globally-routable IPv6 unicast. Reject all
  // other scopes first, then the IANA special-purpose ranges inside 2000::/3.
  if (!isInIpv6Range(value, '2000::', 3)) return true;
  return [
    ['2001::', 23], // protocol assignments, benchmarking and ORCHID
    ['2001:db8::', 32], // documentation
    ['2002::', 16], // deprecated 6to4
    ['3fff::', 20] // documentation
  ].some(([network, prefix]) => isInIpv6Range(value, network, prefix));
}

function isForbiddenIpv4(address) {
  const value = ipv4ToInteger(address);
  if (value === null) return true;
  return [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10], // carrier-grade NAT
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24], // IETF protocol assignments
    ['192.0.2.0', 24], // documentation
    ['192.31.196.0', 24], // AS112 special purpose
    ['192.52.193.0', 24], // AMT
    ['192.88.99.0', 24], // deprecated 6to4 relay
    ['192.168.0.0', 16],
    ['192.175.48.0', 24], // AS112 direct delegation
    ['198.18.0.0', 15], // benchmarking
    ['198.51.100.0', 24], // documentation
    ['203.0.113.0', 24], // documentation
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4] // reserved and limited broadcast
  ].some(([network, prefix]) => isInIpv4Range(value, network, prefix));
}

function ipv4ToInteger(address) {
  const octets = String(address || '').split('.').map(Number);
  if (octets.length !== 4 || octets.some((octet) => (
    !Number.isInteger(octet) || octet < 0 || octet > 255
  ))) return null;
  return (((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256 + octets[3]) >>> 0;
}

function isInIpv4Range(value, network, prefix) {
  const base = ipv4ToInteger(network);
  if (base === null) return true;
  const shift = 32 - prefix;
  return (value >>> shift) === (base >>> shift);
}

function ipv6ToBigInt(address) {
  const input = String(address || '').toLowerCase().split('%', 1)[0];
  if (!input || input.indexOf('::') !== input.lastIndexOf('::')) return null;
  const [head = '', tail = ''] = input.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const expandIpv4 = (parts) => {
    if (!parts.length || !parts.at(-1).includes('.')) return parts;
    const ipv4 = ipv4ToInteger(parts.at(-1));
    if (ipv4 === null) return null;
    return [
      ...parts.slice(0, -1),
      ((ipv4 >>> 16) & 0xffff).toString(16),
      (ipv4 & 0xffff).toString(16)
    ];
  };
  const expandedHead = expandIpv4(headParts);
  const expandedTail = expandIpv4(tailParts);
  if (!expandedHead || !expandedTail) return null;
  const missing = 8 - expandedHead.length - expandedTail.length;
  if ((input.includes('::') && missing < 1) || (!input.includes('::') && missing !== 0)) return null;
  const parts = [
    ...expandedHead,
    ...Array.from({ length: Math.max(0, missing) }, () => '0'),
    ...expandedTail
  ];
  if (parts.length !== 8 || parts.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  return parts.reduce((result, part) => (result << 16n) | BigInt(`0x${part}`), 0n);
}

function bigIntToIpv4(value) {
  return [24n, 16n, 8n, 0n]
    .map((shift) => Number((value >> shift) & 0xffn))
    .join('.');
}

function isInIpv6Range(value, network, prefix) {
  const base = ipv6ToBigInt(network);
  if (base === null) return true;
  const shift = BigInt(128 - prefix);
  return (value >> shift) === (base >> shift);
}

function uniqueHostnames(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value || '').trim().toLowerCase())
    .filter((value) => /^[a-z0-9.-]+$/.test(value) && !net.isIP(value)))];
}

function safeReference(value) {
  const text = String(value || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9_./:-]{0,159}$/.test(text) ? text : '';
}

function safeTimestamp(value) {
  const text = String(value || '').trim();
  if (!text || !Number.isFinite(new Date(text).getTime())) return '';
  return new Date(text).toISOString();
}

function boundedNumber(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.trunc(number))) : fallback;
}

function disabled(errorCode, details = {}) {
  return {
    ready: false,
    errorCode,
    environment: 'sandbox',
    provider: 'disabled',
    ...details
  };
}

function issue(code, severity) {
  return { code, severity };
}
