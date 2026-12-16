import type { BackendAgent, BackendTicket, BackendUser } from '@/lib/agency-api';
import type { AgentType, User, UserRole } from '@/types';
import { getTeamMemberPermissions, type TeamMemberRole } from './team-member-policy';
import type { RoleProjection } from './ui-policy';

export type AgencyAgentControl = {
  id: string;
  type: AgentType;
  enabled: boolean;
  allowedByPlan: boolean;
  permission: 'auto' | 'manual_review';
};

export function projectionForBackendUser(user: BackendUser): RoleProjection {
  const roles = user.roles || [];
  if (roles.includes('system_admin')) return 'platform_admin';
  if (roles.includes('organization_admin')) return 'org_admin';
  if (roles.includes('enterprise_user') || user.role === 'customer') return 'customer';
  if (roles.includes('reviewer') && !roles.some((role) => ['finance_operator', 'invoice_operator', 'accounting_operator', 'client_service'].includes(role))) {
    return 'reviewer';
  }
  return 'operator';
}

export function spacesForBackendUser(user: BackendUser): User['spaces'] {
  const projection = projectionForBackendUser(user);
  if (projection === 'platform_admin') return ['platform'];
  if (projection === 'customer') return ['client'];
  if (projection === 'org_admin') return ['admin', 'workbench'];
  return ['workbench'];
}

export function defaultWorkspaceForProjection(projection: RoleProjection): string {
  if (projection === 'platform_admin') return '/app/platform';
  if (projection === 'customer') return '/app/customer';
  if (projection === 'org_admin') return '/app/internal/org-admin';
  return '/app/internal';
}

export function canOpenProjection(actual: RoleProjection, required: RoleProjection): boolean {
  if (actual === required) return true;
  return actual === 'org_admin' && required === 'operator';
}

export function toFrontendAgencyUser(user: BackendUser, tenantId: string, allEnterpriseIds: string[]): User {
  const role = frontendRoleForBackend(user);
  const timestamp = user.updatedAt || user.createdAt || new Date().toISOString();
  return {
    id: user.id,
    tenantId,
    name: user.username,
    displayName: user.name,
    role,
    status: user.status === 'disabled' ? 'disabled' : 'active',
    spaces: spacesForBackendUser(user),
    permissions: frontendPermissions(role),
    enterpriseIds: enterpriseIdsForRole(role, user.enterpriseId, allEnterpriseIds),
    createdAt: user.createdAt || timestamp,
    updatedAt: timestamp
  };
}

export function countAgencyStaffUsers(users: User[]): number {
  return users.filter((user) => user.role !== 'enterprise_user').length;
}

export function isBackendAgencyStaff(user: BackendUser | undefined): boolean {
  if (!user) return false;
  return !user.roles?.includes('enterprise_user') && user.role !== 'customer';
}

export function isBackendEnterpriseCustomer(user: BackendUser | undefined): boolean {
  if (!user) return false;
  return projectionForBackendUser(user) === 'customer';
}

export function isBackendAdministrator(user: BackendUser | undefined): boolean {
  if (!user) return false;
  return ['platform_admin', 'org_admin'].includes(projectionForBackendUser(user));
}

export function canAssignBackendTicket(user: BackendUser | undefined): boolean {
  if (!user) return false;
  const projection = projectionForBackendUser(user);
  return projection === 'org_admin' || Boolean(user.roles?.includes('finance_operator'));
}

export function shouldDefaultToTeamQueue(user: BackendUser | undefined): boolean {
  if (!user) return false;
  const projection = projectionForBackendUser(user);
  const label = `${user.positionLabel || ''}${user.roleLabel || ''}`;
  return ['org_admin', 'platform_admin'].includes(projection)
    || Boolean(user.roles?.some((role) => ['reviewer', 'tax_supervisor'].includes(role)))
    || /主管|负责人|管理员/.test(label);
}

export function canProcessBackendTicket(user: BackendUser | undefined, ticket: BackendTicket): boolean {
  return Boolean(user && (ticket.assignedTo === user.id || projectionForBackendUser(user) === 'org_admin'));
}

export function backendPositionForRole(role: TeamMemberRole): { id: string; label: string } {
  if (role === 'tenant_admin') return { id: 'admin', label: '经营负责人' };
  if (role === 'invoice_operator') return { id: 'custom', label: '开票专员' };
  if (role === 'bookkeeping_operator') return { id: 'accountant', label: '做账专员' };
  if (role === 'tax_supervisor') return { id: 'custom', label: '复核负责人' };
  return { id: 'consultant', label: '财税专员' };
}

export function toAgencyAgentControl(agent: BackendAgent): AgencyAgentControl | undefined {
  const type = agentTypeForBackend(agent.type);
  if (!type) return undefined;
  return {
    id: agent.id,
    type,
    enabled: agent.enabled,
    allowedByPlan: agent.allowedByPlan,
    permission: agent.permission
  };
}

function frontendRoleForBackend(user: BackendUser): UserRole {
  const roles = user.roles || [];
  if (roles.includes('system_admin')) return 'platform_operator';
  if (roles.includes('organization_admin')) return 'tenant_admin';
  if (roles.includes('enterprise_user') || user.role === 'customer') return 'enterprise_user';
  if (user.positionLabel?.includes('开票')) return 'invoice_operator';
  if (user.positionLabel?.includes('做账') || user.positionLabel?.includes('会计')) return 'bookkeeping_operator';
  if (user.positionLabel?.includes('复核') || (roles.includes('reviewer') && roles.length === 1)) return 'tax_supervisor';
  return 'tax_operator';
}

function frontendPermissions(role: UserRole): User['permissions'] {
  if (role === 'platform_operator') return ['audit:read', 'platform:operate'];
  if (role === 'enterprise_user') return ['task:create', 'task:read'];
  return getTeamMemberPermissions(role as TeamMemberRole);
}

function enterpriseIdsForRole(role: UserRole, enterpriseId: string | undefined, allEnterpriseIds: string[]): string[] {
  if (role === 'tenant_admin') return allEnterpriseIds;
  return enterpriseId ? [enterpriseId] : [];
}

function agentTypeForBackend(type: string): AgentType | undefined {
  if (type === 'customer') return 'customer_service';
  if (type === 'invoice') return 'invoice';
  if (type === 'bookkeeping') return 'bookkeeping';
  if (type === 'supervisor') return 'tax_supervisor';
  return undefined;
}
