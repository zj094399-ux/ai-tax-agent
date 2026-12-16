import type {
  EntityBase,
  ISODateTime,
  MoneyAmount,
  OrganizationId,
  TenantId
} from './common';

export type TenantPlan = 'trial' | 'standard' | 'professional' | 'enterprise';

export type TenantStatus = 'active' | 'suspended' | 'archived';

export type TenantRiskLevel = 'normal' | 'watch' | 'restricted';

export type Tenant = EntityBase & {
  id: TenantId;
  name: string;
  shortName: string;
  organizationId: OrganizationId;
  plan: TenantPlan;
  status: TenantStatus;
  riskLevel: TenantRiskLevel;
  serviceRegion: 'cn-mainland' | 'hk';
  billingCycleStartedAt: ISODateTime;
  billingCycleEndsAt: ISODateTime;
  kpis: TenantKpis;
};

export type TenantKpis = {
  openTaskCount: number;
  aiRunningTaskCount: number;
  reviewRequiredTaskCount: number;
  completedTaskCount: number;
  riskTaskCount: number;
  averageReviewMinutes: number;
  monthlyTaskVolume: number;
  monthlyServiceRevenue: MoneyAmount;
};

export type TenantSwitchState = {
  currentTenantId: TenantId;
  availableTenantIds: TenantId[];
  lastSwitchedAt: ISODateTime;
};
