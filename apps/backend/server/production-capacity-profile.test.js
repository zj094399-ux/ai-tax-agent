import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIMITED_2VCPU_PROFILE,
  resolveProductionCapacityProfile
} from './http/production-capacity-profile.js';

const limitedEnv = (overrides = {}) => ({
  PRODUCTION_CAPACITY_PROFILE: 'limited_2vcpu',
  HTTP_ADMISSION_TOTAL_ACTIVE: '10',
  HTTP_ADMISSION_STANDARD_ACTIVE: '8',
  HTTP_ADMISSION_QUEUE_MAX: '20',
  HTTP_ADMISSION_QUEUE_TIMEOUT_MS: '3000',
  HTTP_ADMISSION_RETRY_AFTER_SECONDS: '5',
  LAUNCH_MAX_ORGANIZATIONS: '5',
  LAUNCH_MAX_CUSTOMER_ACCOUNTS_PER_ORG: '100',
  LAUNCH_MAX_FINANCE_USERS_PER_ORG: '5',
  REAL_ATTACHMENT_UPLOAD_ENABLED: 'false',
  ...overrides
});

test('limited production profile resolves only the immutable 2 vCPU contract', () => {
  const profile = resolveProductionCapacityProfile(limitedEnv(), { productionRequired: true });

  assert.equal(profile.name, 'limited_2vcpu');
  assert.equal(profile.admissionEnabled, true);
  assert.deepEqual(profile.admission, {
    totalActive: 10,
    standardActive: 8,
    queueMax: 20,
    queueTimeoutMs: 3000,
    retryAfterSeconds: 5
  });
  assert.deepEqual(profile.launchLimits, {
    organizations: 5,
    customerAccountsPerOrganization: 100,
    financeUsersPerOrganization: 5
  });
  assert.equal(profile.realAttachmentUploadEnabled, false);
  assert.deepEqual(profile.issues, []);
  assert.equal(Object.isFrozen(LIMITED_2VCPU_PROFILE), true);
  assert.equal(Object.isFrozen(LIMITED_2VCPU_PROFILE.admission), true);
  assert.equal(Object.isFrozen(LIMITED_2VCPU_PROFILE.launchLimits), true);
});

test('limited production profile permits the approved restricted attachment path without raising limits', () => {
  const profile = resolveProductionCapacityProfile(limitedEnv({
    REAL_ATTACHMENT_UPLOAD_ENABLED: 'true'
  }), { productionRequired: true });

  assert.equal(profile.name, 'limited_2vcpu');
  assert.equal(profile.admission.totalActive, 10);
  assert.equal(profile.launchLimits.organizations, 5);
  assert.equal(profile.realAttachmentUploadEnabled, true);
  assert.deepEqual(profile.issues, []);
});

test('production profile fails closed when missing or unknown', () => {
  for (const env of [{}, { PRODUCTION_CAPACITY_PROFILE: 'unknown' }]) {
    const profile = resolveProductionCapacityProfile(env, { productionRequired: true });
    assert.equal(profile.admissionEnabled, false);
    assert.equal(profile.issues.length, 1);
    assert.equal(profile.issues[0].severity, 'block');
    assert.match(profile.issues[0].code, /^PRODUCTION_CAPACITY_PROFILE_/);
  }
});

test('limited production profile rejects every increased fixed value without reflecting it', () => {
  const overrides = [
    ['HTTP_ADMISSION_TOTAL_ACTIVE', '11'],
    ['HTTP_ADMISSION_STANDARD_ACTIVE', '9'],
    ['HTTP_ADMISSION_QUEUE_MAX', '21'],
    ['HTTP_ADMISSION_QUEUE_TIMEOUT_MS', '3001'],
    ['HTTP_ADMISSION_RETRY_AFTER_SECONDS', '6'],
    ['LAUNCH_MAX_ORGANIZATIONS', '6'],
    ['LAUNCH_MAX_CUSTOMER_ACCOUNTS_PER_ORG', '101'],
    ['LAUNCH_MAX_FINANCE_USERS_PER_ORG', '6'],
    ['REAL_ATTACHMENT_UPLOAD_ENABLED', 'yes']
  ];

  for (const [name, rejectedValue] of overrides) {
    const profile = resolveProductionCapacityProfile(limitedEnv({ [name]: rejectedValue }), {
      productionRequired: true
    });
    assert.equal(profile.issues.some((item) => item.severity === 'block'), true, name);
    assert.equal(JSON.stringify(profile.issues).includes(rejectedValue), false, name);
  }
});

test('full profile retains existing application admission behavior', () => {
  const profile = resolveProductionCapacityProfile({ PRODUCTION_CAPACITY_PROFILE: 'full' }, {
    productionRequired: true
  });
  assert.equal(profile.name, 'full');
  assert.equal(profile.admissionEnabled, false);
  assert.deepEqual(profile.issues, []);
});

test('non-production runtime does not enable application admission', () => {
  const profile = resolveProductionCapacityProfile(limitedEnv(), { productionRequired: false });
  assert.equal(profile.name, 'disabled');
  assert.equal(profile.admissionEnabled, false);
  assert.deepEqual(profile.issues, []);
});
