import test from 'node:test';
import assert from 'node:assert/strict';
import { capabilityReadinessLabel } from '../src/components/admin/agency-settings-presentation.ts';
const base = { allowedByPlan: true, hasResponsibleHuman: true, linkedAgentIds: ['customer-agent'], aiEnabled: true };
test('开关开启但知识缺失时明确未就绪', () => assert.match(capabilityReadinessLabel({ ...base, aiReadiness: 'safely_disabled_pending_published_knowledge' }), /缺少适用的已发布知识/));
test('未知状态不兜底为可用', () => assert.equal(capabilityReadinessLabel(base), 'AI 就绪状态待确认'));
test('计划与负责人条件优先于知识就绪', () => {
  assert.equal(capabilityReadinessLabel({ ...base, allowedByPlan: false, aiReadiness: 'available_for_safe_preparation' }), '当前套餐未开通');
  assert.equal(capabilityReadinessLabel({ ...base, hasResponsibleHuman: false }), '待设置负责人');
});
test('关闭开关和缺预算次数分别呈现', () => {
  assert.equal(capabilityReadinessLabel({ ...base, aiEnabled: false }), 'AI 协助未启用');
  assert.match(capabilityReadinessLabel({ ...base, aiReadiness: 'safely_disabled_pending_call_quota' }), /次数不足/);
  assert.match(capabilityReadinessLabel({ ...base, aiReadiness: 'safely_disabled_pending_supplier_budget' }), /预算不足/);
});
