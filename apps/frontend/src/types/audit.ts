import type {
  AuditRecordId,
  EntrySource,
  ISODateTime,
  RequestId,
  TaskId,
  TenantScoped,
  UserId
} from './common';
import type { AgentType } from './ai';
import type { TaskStatus } from './task';
import type { UserRole } from './user';

export type AuditActorType = 'user' | 'agent' | 'system';

export type AuditObjectType =
  | 'task'
  | 'ai_run'
  | 'review'
  | 'receipt'
  | 'enterprise'
  | 'tenant'
  | 'user'
  | 'organization'
  | 'entry_mapping';

export type AuditAction =
  | 'task:create'
  | 'task:queue'
  | 'task:ai_start'
  | 'task:ai_complete'
  | 'task:ai_step_complete'
  | 'task:review_start'
  | 'task:review_approve'
  | 'task:review_reject'
  | 'task:mark_risk'
  | 'task:complete'
  | 'task:customer_confirm'
  | 'task:archive'
  | 'enterprise:update'
  | 'organization:update'
  | 'entry_mapping:update'
  | 'tenant:switch'
  | 'tenant:update'
  | 'platform:cross_tenant_query';

export type AuditRecord = TenantScoped & {
  id: AuditRecordId;
  action: AuditAction;
  objectType: AuditObjectType;
  objectId: string;
  taskId?: TaskId;
  actorType: AuditActorType;
  actorUserId?: UserId;
  actorRole?: UserRole;
  source: EntrySource;
  requestId: RequestId;
  occurredAt: ISODateTime;
  beforeStatus?: TaskStatus;
  afterStatus?: TaskStatus;
  agentType?: AgentType;
  modelLabel?: string;
  humanReviewed: boolean;
  reviewerUserId?: UserId;
  failureReason?: string;
  retryCount: number;
  detail: string;
};
