export const CURRENT_PASSWORD_POLICY_VERSION = 2;
export const SECURITY_METADATA_SCHEMA_VERSION = 1;

const COMMON_PASSWORDS = new Set([
  'password123', 'password1234', 'qwerty12345', 'qwerty123456',
  'admin123456', 'welcome123', 'welcome1234', 'abc1234567',
  'zhangling123', 'changeme123'
]);

export function validateProductionPassword(password, { username = '', label = '新密码' } = {}) {
  const value = String(password || '');
  if (value.length < 10) return invalid(`${label}至少需要 10 位`);
  if (value.length > 128) return invalid(`${label}不能超过 128 位`);
  if (!/[A-Za-z]/.test(value) || !/[0-9]/.test(value)) {
    return invalid(`${label}需同时包含字母和数字`);
  }
  const normalized = value.toLowerCase();
  const normalizedUsername = String(username || '').trim().toLowerCase();
  if (COMMON_PASSWORDS.has(normalized)) return invalid(`${label}过于常见，请更换密码`);
  if (normalizedUsername.length >= 3 && normalized.includes(normalizedUsername)) {
    return invalid(`${label}不能包含登录账号`);
  }
  if (/^(.{2,4})\1{2,}$/i.test(value) || /^(.)\1{9,}$/i.test(value)) {
    return invalid(`${label}不能使用重复字符组合`);
  }
  return { ok: true };
}

export function projectSecurityMetadata(metadata = {}) {
  const source = objectValue(metadata);
  const nested = objectValue(source.security);
  return {
    schemaVersion: positiveInteger(nested.schemaVersion, SECURITY_METADATA_SCHEMA_VERSION),
    passwordPolicyVersion: positiveInteger(
      nested.passwordPolicyVersion,
      positiveInteger(source.passwordPolicyVersion, 1)
    ),
    mustChangePassword: booleanValue(
      nested.mustChangePassword,
      booleanValue(source.mustChangePassword, false)
    )
  };
}

export function buildSecurityMetadata(metadata = {}, changes = {}) {
  const {
    passwordPolicyVersion,
    mustChangePassword,
    ...metadataChanges
  } = objectValue(changes);
  const source = { ...objectValue(metadata), ...metadataChanges };
  const current = projectSecurityMetadata(source);
  delete source.mustChangePassword;
  delete source.passwordPolicyVersion;
  delete source.security;
  return {
    ...source,
    security: {
      schemaVersion: SECURITY_METADATA_SCHEMA_VERSION,
      passwordPolicyVersion: positiveInteger(passwordPolicyVersion, current.passwordPolicyVersion),
      mustChangePassword: booleanValue(mustChangePassword, current.mustChangePassword)
    }
  };
}

export function requiresPasswordPolicyUpgrade(actor = {}) {
  return projectSecurityMetadata(actor).passwordPolicyVersion < CURRENT_PASSWORD_POLICY_VERSION;
}

function invalid(error) {
  return { ok: false, error };
}

function objectValue(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function booleanValue(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}
