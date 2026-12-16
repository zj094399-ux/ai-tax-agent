import type { EnterpriseId, TenantScopedEntity, UserSpace } from './common';

export type UserRole =
  | 'enterprise_user'
  | 'tax_operator'
  | 'invoice_operator'
  | 'bookkeeping_operator'
  | 'tax_supervisor'
  | 'tenant_admin'
  | 'platform_operator';

export type UserStatus = 'active' | 'invited' | 'disabled';

export type Permission =
  | 'task:create'
  | 'task:read'
  | 'task:execute_ai'
  | 'task:review'
  | 'task:complete'
  | 'task:mark_risk'
  | 'audit:read'
  | 'tenant:manage'
  | 'platform:operate';

export type User = TenantScopedEntity & {
  name: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  spaces: UserSpace[];
  permissions: Permission[];
  enterpriseIds: EnterpriseId[];
};
