export type ISODateTime = string;

export type TenantId = string;
export type UserId = string;
export type TaskId = string;
export type AuditRecordId = string;
export type EnterpriseId = string;
export type OrganizationId = string;
export type RequestId = string;

export type TenantScoped = {
  tenantId: TenantId;
};

export type EntityBase = {
  id: string;
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
};

export type TenantScopedEntity = EntityBase & TenantScoped;

export type EntrySource = 'im' | 'api' | 'ui' | 'webhook';

export type EntryChannel =
  | 'web'
  | 'wechat_work'
  | 'feishu'
  | 'dingtalk'
  | 'open_api'
  | 'system_webhook';

export type UserSpace = 'client' | 'workbench' | 'admin' | 'platform';

export type Severity = 'info' | 'success' | 'warning' | 'danger';

export type CurrencyCode = 'CNY';

export type MoneyAmount = {
  amount: number;
  currency: CurrencyCode;
};
