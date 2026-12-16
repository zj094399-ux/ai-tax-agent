import type { BusinessCapability, BusinessCapabilityAvailability } from '@/lib/agent-capability-api';

export function capabilityAvailabilityLabel(value: BusinessCapabilityAvailability) {
  const labels: Record<BusinessCapabilityAvailability, string> = {
    manual_available: '日常可用',
    restricted_trial: '需确认后使用',
    safely_disabled: '暂由人工办理',
    not_open: '当前套餐未开通'
  };
  return labels[value];
}

export function capabilityActionHint(capability: BusinessCapability) {
  if (!capability.allowedByPlan) return '当前套餐未开通';
  if (!capability.hasResponsibleHuman) return '请先在人员页面选择负责人';
  return capability.aiEnabled ? '改为由人工直接办理' : '让 AI 先准备，您确认后执行';
}

export function capabilityReadinessLabel(capability: BusinessCapability): string {
  if (!capability.allowedByPlan) return '当前套餐未开通';
  if (!capability.hasResponsibleHuman) return '待设置负责人';
  if (!capability.linkedAgentIds.length) return '由您直接办理';
  if (!capability.aiEnabled) return 'AI 协助未启用';
  switch (capability.aiReadiness) {
    case 'available_for_safe_preparation': return 'AI 可用于日常协助';
    case 'safely_disabled_pending_published_knowledge': return 'AI 待就绪：缺少适用的已发布知识';
    case 'safely_disabled_pending_call_quota': return 'AI 待就绪：可用次数不足';
    case 'safely_disabled_pending_supplier_budget': return 'AI 待就绪：外部服务预算不足';
    default: return 'AI 就绪状态待确认';
  }
}
