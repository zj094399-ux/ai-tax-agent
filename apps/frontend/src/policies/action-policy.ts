import type { UserRole } from '@/types';
import type { RoleProjection, Space } from './ui-policy';

export type TaskActionId =
  | 'task:create'
  | 'task:queue'
  | 'task:ai_start'
  | 'task:ai_complete'
  | 'task:review_start'
  | 'task:review_approve'
  | 'task:review_reject'
  | 'task:mark_risk'
  | 'task:complete'
  | 'task:customer_confirm'
  | 'task:dispute';

type ActionDecisionInput = {
  action: TaskActionId;
  space: Space;
  projection: RoleProjection;
  backendAllowedActions?: readonly TaskActionId[];
};

type ActionDecision = {
  allowed: boolean;
  reason?: string;
  requiresReason?: boolean;
  requiresConfirmation?: boolean;
};

const projectionAllowedActions: Record<RoleProjection, TaskActionId[]> = {
  customer: ['task:create', 'task:customer_confirm', 'task:dispute'],
  operator: ['task:create', 'task:queue', 'task:ai_start', 'task:ai_complete', 'task:mark_risk'],
  reviewer: ['task:review_start', 'task:review_approve', 'task:review_reject', 'task:mark_risk', 'task:complete'],
  org_admin: ['task:create'],
  platform_admin: []
};

export function decideTaskAction(input: ActionDecisionInput): ActionDecision {
  const allowedByProjection = projectionAllowedActions[input.projection].includes(input.action);
  if (!allowedByProjection) return { allowed: false, reason: '当前投影不可执行此动作。' };

  if (input.action === 'task:create' && input.space === 'platform') {
    return { allowed: false, reason: '平台运营不能创建客户财税任务。' };
  }
  if (!input.backendAllowedActions?.includes(input.action)) {
    return { allowed: false, reason: '后端未授权当前操作，请刷新任务状态。' };
  }

  return {
    allowed: true,
    requiresReason: ['task:review_reject', 'task:mark_risk', 'task:dispute'].includes(input.action),
    requiresConfirmation: ['task:review_reject', 'task:mark_risk', 'task:complete', 'task:customer_confirm'].includes(input.action)
  };
}

export function canOperateAgentForRole(users: Array<{ role: UserRole }>, ownerRole: UserRole): boolean {
  return users.some((user) => user.role === ownerRole);
}

export function countUsersByProjection(users: Array<{ role: UserRole }>, projection: RoleProjection): number {
  return users.filter((user) => roleToProjection(user.role) === projection).length;
}

export function roleToProjection(role: UserRole): RoleProjection {
  const map: Record<UserRole, RoleProjection> = {
    enterprise_user: 'customer',
    tax_operator: 'operator',
    invoice_operator: 'operator',
    bookkeeping_operator: 'operator',
    tax_supervisor: 'reviewer',
    tenant_admin: 'org_admin',
    platform_operator: 'platform_admin'
  };

  return map[role];
}
