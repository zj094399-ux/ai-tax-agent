const issue = (code) => Object.freeze({ code, severity: 'block' });

export const LIMITED_2VCPU_PROFILE = Object.freeze({
  name: 'limited_2vcpu',
  admissionEnabled: true,
  admission: Object.freeze({
    totalActive: 10,
    standardActive: 8,
    queueMax: 20,
    queueTimeoutMs: 3000,
    retryAfterSeconds: 5
  }),
  launchLimits: Object.freeze({
    organizations: 5,
    customerAccountsPerOrganization: 100,
    financeUsersPerOrganization: 5
  }),
  realAttachmentUploadEnabled: false
});

const LIMITED_ENV_CONTRACT = Object.freeze({
  HTTP_ADMISSION_TOTAL_ACTIVE: '10',
  HTTP_ADMISSION_STANDARD_ACTIVE: '8',
  HTTP_ADMISSION_QUEUE_MAX: '20',
  HTTP_ADMISSION_QUEUE_TIMEOUT_MS: '3000',
  HTTP_ADMISSION_RETRY_AFTER_SECONDS: '5',
  LAUNCH_MAX_ORGANIZATIONS: '5',
  LAUNCH_MAX_CUSTOMER_ACCOUNTS_PER_ORG: '100',
  LAUNCH_MAX_FINANCE_USERS_PER_ORG: '5'
});

export function resolveProductionCapacityProfile(env = {}, { productionRequired = false } = {}) {
  if (!productionRequired) return disabledProfile();
  const name = String(env.PRODUCTION_CAPACITY_PROFILE || '').trim().toLowerCase();
  if (name === 'full') return fullProfile();
  if (!name) return blockedProfile('PRODUCTION_CAPACITY_PROFILE_REQUIRED');
  if (name !== LIMITED_2VCPU_PROFILE.name) {
    return blockedProfile('PRODUCTION_CAPACITY_PROFILE_UNSUPPORTED');
  }
  return validateExactLimitedValues(env);
}

function validateExactLimitedValues(env) {
  const issues = [];
  for (const [name, expected] of Object.entries(LIMITED_ENV_CONTRACT)) {
    if (String(env[name] ?? '').trim().toLowerCase() !== expected) {
      issues.push(issue(`PRODUCTION_CAPACITY_PROFILE_${name}_INVALID`));
    }
  }
  const realAttachmentUpload = String(env.REAL_ATTACHMENT_UPLOAD_ENABLED ?? '')
    .trim().toLowerCase();
  if (!['true', 'false'].includes(realAttachmentUpload)) {
    issues.push(issue('PRODUCTION_CAPACITY_PROFILE_REAL_ATTACHMENT_UPLOAD_ENABLED_INVALID'));
  }
  return immutableResult({
    ...LIMITED_2VCPU_PROFILE,
    realAttachmentUploadEnabled: realAttachmentUpload === 'true',
    issues: Object.freeze(issues)
  });
}

function blockedProfile(code) {
  return immutableResult({
    name: 'blocked',
    admissionEnabled: false,
    admission: null,
    launchLimits: null,
    realAttachmentUploadEnabled: false,
    issues: Object.freeze([issue(code)])
  });
}

function fullProfile() {
  return immutableResult({
    name: 'full',
    admissionEnabled: false,
    admission: null,
    launchLimits: null,
    realAttachmentUploadEnabled: true,
    issues: Object.freeze([])
  });
}

function disabledProfile() {
  return immutableResult({
    name: 'disabled',
    admissionEnabled: false,
    admission: null,
    launchLimits: null,
    realAttachmentUploadEnabled: true,
    issues: Object.freeze([])
  });
}

function immutableResult(value) {
  return Object.freeze(value);
}
