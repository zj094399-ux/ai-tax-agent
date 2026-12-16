import type { TenantId, User, UserRole } from '@/types';

export type TeamMemberRole = Extract<UserRole, 'tax_operator' | 'invoice_operator' | 'bookkeeping_operator' | 'tax_supervisor' | 'tenant_admin'>;

export const teamMemberRoleOptions: Array<{ value: TeamMemberRole; label: string; helper: string }> = [
  { value: 'tax_operator', label: '财税专员', helper: '跟进客户资料、日常咨询和基础事项。' },
  { value: 'invoice_operator', label: '开票专员', helper: '负责开票资料核对和开票事项流转。' },
  { value: 'bookkeeping_operator', label: '做账专员', helper: '负责票据整理、做账准备和账务事项跟进。' },
  { value: 'tax_supervisor', label: '复核负责人', helper: '复核关键结论、风险事项和客户交付结果。' },
  { value: 'tenant_admin', label: '经营负责人', helper: '查看经营情况、协调团队分工和服务质量。' }
];

const teamMemberRoleLabels: Record<UserRole, string> = {
  enterprise_user: '客户联系人',
  tax_operator: '财税专员',
  invoice_operator: '开票专员',
  bookkeeping_operator: '做账专员',
  tax_supervisor: '复核负责人',
  tenant_admin: '经营负责人',
  platform_operator: '平台运营'
};

const roleSpaces: Record<TeamMemberRole, User['spaces']> = {
  tax_operator: ['workbench'],
  invoice_operator: ['workbench'],
  bookkeeping_operator: ['workbench'],
  tax_supervisor: ['workbench', 'admin'],
  tenant_admin: ['workbench', 'admin']
};

const rolePermissions: Record<TeamMemberRole, User['permissions']> = {
  tax_operator: ['task:read', 'task:execute_ai', 'task:review', 'audit:read'],
  invoice_operator: ['task:read', 'task:execute_ai', 'task:review', 'audit:read'],
  bookkeeping_operator: ['task:read', 'task:execute_ai', 'task:review', 'audit:read'],
  tax_supervisor: ['task:read', 'task:execute_ai', 'task:review', 'task:complete', 'task:mark_risk', 'audit:read', 'tenant:manage'],
  tenant_admin: ['task:read', 'audit:read', 'tenant:manage']
};

export function getTeamMemberRoleLabel(role: UserRole): string {
  return teamMemberRoleLabels[role];
}

export function getTeamMemberSpaces(role: TeamMemberRole): User['spaces'] {
  return roleSpaces[role];
}

export function getTeamMemberPermissions(role: TeamMemberRole): User['permissions'] {
  return rolePermissions[role];
}

export function buildActiveTeamMemberUser(input: {
  tenantId: TenantId;
  account: string;
  displayName: string;
  role: TeamMemberRole;
  timestamp: string;
}): User {
  return {
    id: `user-${input.tenantId}-team-${Date.now()}`,
    tenantId: input.tenantId,
    name: input.account,
    displayName: input.displayName,
    role: input.role,
    status: 'active',
    spaces: getTeamMemberSpaces(input.role),
    permissions: getTeamMemberPermissions(input.role),
    enterpriseIds: [],
    createdAt: input.timestamp,
    updatedAt: input.timestamp
  };
}
