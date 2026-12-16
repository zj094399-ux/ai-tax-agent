import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('单人默认本人，多人优先当前用户，缺少本人时不冒用其他负责人', async () => {
  const { defaultCustomerOwner } = await import('../src/components/admin/customer-create-defaults.ts');
  assert.equal(defaultCustomerOwner([{ userId: 'self' }], 'self'), 'self');
  assert.equal(defaultCustomerOwner([{ userId: 'other' }, { userId: 'self' }], 'self'), 'self');
  assert.equal(defaultCustomerOwner([{ userId: 'other' }], 'self'), '');
  assert.equal(defaultCustomerOwner([], 'self'), '');
});
test('客户创建在三屏内结束，服务配置与账号同屏', async () => {
  const source = await readFile(new URL('../src/components/admin/agency-customer-create-wizard.tsx', import.meta.url), 'utf8');
  assert.match(source, /const steps = \['基本信息', '账号与服务', '完成'\]/);
  assert.doesNotMatch(source, /setStep\(4\)/);
  assert.match(source, /defaultCustomerOwner\(team, currentUserId\)/);
});
