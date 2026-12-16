import test from 'node:test';
import assert from 'node:assert/strict';

test('机构空队列不生成零值待办或团队维护任务', async () => {
  const { agencyActionQueue } = await import('../src/components/admin/agency-overview-projection.ts');
  assert.deepEqual(agencyActionQueue({ pendingTaskCount: 0, riskCustomerCount: 0, pendingApprovalCount: 0, unassignedCustomerCount: 0 }), []);
});
test('仅真实待办进入行动队列，风险优先且保留对象数量', async () => {
  const { agencyActionQueue } = await import('../src/components/admin/agency-overview-projection.ts');
  assert.deepEqual(agencyActionQueue({ pendingTaskCount: 4, riskCustomerCount: 2, pendingApprovalCount: 0, unassignedCustomerCount: 1 }).map(({ id, count }) => ({ id, count })), [{ id: 'risk', count: 2 }, { id: 'customers', count: 4 }, { id: 'assignment', count: 1 }]);
});
test('需要关注的客户排除已完成且无异常客户', async () => {
  const { customerNeedsAttention } = await import('../src/components/admin/agency-overview-projection.ts');
  const clear = { responsibleUserId: 'a', openTaskCount: 0, overdueTaskCount: 0, riskCount: 0 };
  assert.equal(customerNeedsAttention(clear), false);
  assert.equal(customerNeedsAttention({ ...clear, responsibleUserId: '' }), true);
  assert.equal(customerNeedsAttention({ ...clear, openTaskCount: 1 }), true);
});
