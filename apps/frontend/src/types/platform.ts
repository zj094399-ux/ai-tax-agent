import type { ISODateTime } from './common';
import type { TenantId } from './common';

export type PlatformServiceStatus = 'healthy' | 'degraded' | 'incident';

export type PlatformService = {
  id: string;
  name: string;
  status: PlatformServiceStatus;
  uptimePercent: number;
  latencyMs: number;
  updatedAt: ISODateTime;
};

export type PlatformIncidentSeverity = 'info' | 'warning' | 'critical';

export type PlatformIncident = {
  id: string;
  title: string;
  severity: PlatformIncidentSeverity;
  status: 'open' | 'monitoring' | 'resolved';
  impactedServiceIds: string[];
  startedAt: ISODateTime;
  updatedAt: ISODateTime;
};

export type ExternalServiceMode =
  | 'disabled'
  | 'local_mock'
  | 'sandbox'
  | 'production_disabled'
  | 'reserved';

export type ExternalServiceCapabilityStatus =
  | 'configured'
  | 'testing'
  | 'production_disabled'
  | 'not_enabled'
  | 'reserved';

export type ExternalServiceCredentialStatus = 'not_configured' | 'configured' | 'not_applicable';

export type ExternalServiceComplianceStatus = 'not_approved' | 'approved' | 'not_applicable';

export type ExternalServiceConnection = {
  id: string;
  tenantId?: TenantId;
  name: string;
  category: 'ocr' | 'invoice' | 'declaration' | 'accounting_system' | 'model_gateway' | 'entry_channel';
  description: string;
  mode: ExternalServiceMode;
  capabilityStatus: ExternalServiceCapabilityStatus;
  realExecutionAllowed: false;
  credentialStatus: ExternalServiceCredentialStatus;
  complianceStatus: ExternalServiceComplianceStatus;
  lastHealthCheckAt?: ISODateTime;
  lastCalledAt?: ISODateTime;
  lastError?: string;
  killSwitchActive: boolean;
};
