import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CURRENT_PASSWORD_POLICY_VERSION,
  buildSecurityMetadata,
  projectSecurityMetadata,
  validateProductionPassword
} from './security/password-policy.js';

test('T41 password policy requires 10-128 characters with letters and digits for every account', () => {
  assert.equal(validateProductionPassword('Abc123', { username: 'customer_a' }).ok, false);
  assert.equal(validateProductionPassword('abcdefghij', { username: 'customer_a' }).ok, false);
  assert.equal(validateProductionPassword('1234567890', { username: 'customer_a' }).ok, false);
  assert.equal(validateProductionPassword('StrongPass123', { username: 'customer_a' }).ok, true);
  assert.equal(validateProductionPassword(`A1${'x'.repeat(127)}`, { username: 'customer_a' }).ok, false);
});

test('T41 password policy rejects common, username-derived and trivial repeated credentials', () => {
  for (const password of ['Password123', 'Qwerty12345', 'customer_a123', 'A1A1A1A1A1']) {
    assert.equal(validateProductionPassword(password, { username: 'customer_a' }).ok, false, password);
  }
});

test('T41 security metadata reads legacy fields but writes one canonical security object', () => {
  const legacy = projectSecurityMetadata({ mustChangePassword: true, passwordPolicyVersion: 1 });
  assert.deepEqual(legacy, {
    schemaVersion: 1,
    passwordPolicyVersion: 1,
    mustChangePassword: true
  });

  const metadata = buildSecurityMetadata({
    position: 'accountant',
    mustChangePassword: true,
    passwordPolicyVersion: 1,
    mfaEnabled: false
  }, {
    passwordPolicyVersion: CURRENT_PASSWORD_POLICY_VERSION,
    mustChangePassword: false
  });
  assert.equal(metadata.position, 'accountant');
  assert.equal(metadata.mfaEnabled, false);
  assert.equal('mustChangePassword' in metadata, false);
  assert.equal('passwordPolicyVersion' in metadata, false);
  assert.deepEqual(metadata.security, {
    schemaVersion: 1,
    passwordPolicyVersion: 2,
    mustChangePassword: false
  });
});
