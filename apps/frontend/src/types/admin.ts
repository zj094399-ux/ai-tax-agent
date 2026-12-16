import type { EnterpriseId, EntryChannel, EntrySource, ISODateTime, TenantScopedEntity } from './common';

export type OrganizationUnitType = 'headquarters' | 'branch' | 'service_team';

export type OrganizationUnit = TenantScopedEntity & {
  name: string;
  type: OrganizationUnitType;
  managerName: string;
  memberCount: number;
  serviceCapacity: number;
};

export type ManagedEnterpriseStatus = 'active' | 'pending' | 'suspended';

export type ManagedEnterprise = TenantScopedEntity & {
  id: EnterpriseId;
  name: string;
  taxIdMasked: string;
  contactName: string;
  contactChannel: EntryChannel;
  assignedTeamId: string;
  servicePlan: 'basic' | 'standard' | 'premium';
  status: ManagedEnterpriseStatus;
  openTaskCount: number;
  lastActivityAt: ISODateTime;
};

export type EntryMappingStatus = 'enabled' | 'paused';

export type EntryMapping = TenantScopedEntity & {
  enterpriseId: EnterpriseId;
  source: EntrySource;
  channel: EntryChannel;
  externalName: string;
  status: EntryMappingStatus;
  taskCountThisMonth: number;
  lastSyncedAt: ISODateTime;
};
