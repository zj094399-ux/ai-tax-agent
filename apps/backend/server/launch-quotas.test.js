import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LAUNCH_QUOTA_CODES,
  assertQuotaAvailable,
  launchQuotaMessage
} from './launch/quotas.js';

test('launch quota allows an allocation that reaches but does not exceed the limit', () => {
  assert.doesNotThrow(() => assertQuotaAvailable({
    resource: 'organization', current: 4, requested: 1, limit: 5
  }));
});

test('launch quota returns a stable 409 error with bounded allocation facts', () => {
  assert.throws(() => assertQuotaAvailable({
    resource: 'organization', current: 5, requested: 1, limit: 5
  }), (error) => {
    assert.equal(error.code, 'LAUNCH_ORGANIZATION_LIMIT_REACHED');
    assert.equal(error.httpStatus, 409);
    assert.deepEqual(error.quota, {
      resource: 'organization', current: 5, requested: 1, limit: 5
    });
    return true;
  });
});

test('launch quota exposes stable customer and finance codes for the next enforcement points', () => {
  assert.equal(LAUNCH_QUOTA_CODES.customer_account, 'LAUNCH_CUSTOMER_LIMIT_REACHED');
  assert.equal(LAUNCH_QUOTA_CODES.finance_user, 'LAUNCH_FINANCE_USER_LIMIT_REACHED');
  for (const resource of ['customer_account', 'finance_user']) {
    assert.throws(() => assertQuotaAvailable({ resource, current: 100, requested: 1, limit: 100 }), {
      code: LAUNCH_QUOTA_CODES[resource]
    });
  }
});

test('account quotas expose the approved user-facing copy', () => {
  assert.equal(
    launchQuotaMessage('LAUNCH_CUSTOMER_LIMIT_REACHED'),
    '每家机构首发最多开放 100 个企业客户账号。'
  );
  assert.equal(
    launchQuotaMessage('LAUNCH_FINANCE_USER_LIMIT_REACHED'),
    '每家机构首发最多开放 5 名财税人员，机构管理员也占一个名额。'
  );
});

test('launch quota rejects unknown resources and malformed numeric inputs', () => {
  assert.throws(() => assertQuotaAvailable({ resource: 'unknown', current: 0, requested: 1, limit: 5 }), {
    code: 'LAUNCH_QUOTA_RESOURCE_INVALID'
  });
  assert.throws(() => assertQuotaAvailable({ resource: 'organization', current: -1, requested: 1, limit: 5 }), {
    code: 'LAUNCH_QUOTA_INPUT_INVALID'
  });
});

test('organization quota exposes the approved user-facing copy', () => {
  assert.equal(
    launchQuotaMessage('LAUNCH_ORGANIZATION_LIMIT_REACHED'),
    '首发最多开放 5 家机构，请先停用闲置机构或完成扩容验收。'
  );
});
