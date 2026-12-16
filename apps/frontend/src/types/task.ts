import type {
  EnterpriseId,
  EntryChannel,
  EntrySource,
  ISODateTime,
  MoneyAmount,
  RequestId,
  Severity,
  TaskId,
  TenantScopedEntity,
  UserId
} from './common';
import type { AgentType, AiRun } from './ai';
import type { UserRole } from './user';

export type TaskType = 'invoice' | 'bookkeeping' | 'tax_review' | 'customer_service';

export type TaskPriority = 'low' | 'normal' | 'high' | 'urgent';

export type TaskStatus =
  | 'created'
  | 'queued'
  | 'ai_running'
  | 'review_required'
  | 'human_reviewing'
  | 'approved'
  | 'completed'
  | 'rejected'
  | 'risk'
  | 'archived';

export type ReviewDecision = 'approved' | 'rejected' | 'risk';

export type ReviewStatus = 'not_required' | 'pending' | 'in_review' | 'approved' | 'rejected';

export type ReceiptStatus = 'not_ready' | 'drafted' | 'issued' | 'archived';

export type ProviderVerificationStatus = 'not_applicable' | 'manual_attestation' | 'provider_verified';

export type TaskEntryProtocol = {
  source: EntrySource;
  channel: EntryChannel;
  externalThreadId?: string;
  externalMessageId?: string;
  requestId: RequestId;
};

export type TaskInput = {
  title: string;
  description: string;
  attachments: TaskAttachment[];
  declaredAmount?: MoneyAmount;
};

export type TaskAttachment = {
  id: string;
  name: string;
  mimeType: string;
  sizeInBytes: number;
  uploadedAt: ISODateTime;
};

export type TaskReview = {
  status: ReviewStatus;
  requiredRole: UserRole;
  reviewerUserId?: UserId;
  decision?: ReviewDecision;
  comment?: string;
  startedAt?: ISODateTime;
  completedAt?: ISODateTime;
};

export type TaskReceipt = {
  status: ReceiptStatus;
  providerVerificationStatus: ProviderVerificationStatus;
  providerRequestId?: string;
  providerResponseHash?: string;
  archivedAt?: ISODateTime;
  summary?: string;
};

export type TaskRisk = {
  level: 'none' | 'watch' | 'high' | 'blocked';
  reasons: string[];
  ownerUserId?: UserId;
  markedAt?: ISODateTime;
};

export type TaskTimelineEvent = {
  id: string;
  status: TaskStatus;
  title: string;
  detail: string;
  actorUserId?: UserId;
  occurredAt: ISODateTime;
  severity: Severity;
};

export type Task = TenantScopedEntity & {
  id: TaskId;
  enterpriseId: EnterpriseId;
  enterpriseName: string;
  type: TaskType;
  title: string;
  priority: TaskPriority;
  status: TaskStatus;
  assigneeRole: UserRole;
  agentType: AgentType;
  entryProtocol: TaskEntryProtocol;
  input: TaskInput;
  aiRun: AiRun;
  review: TaskReview;
  receipt: TaskReceipt;
  risk: TaskRisk;
  timeline: TaskTimelineEvent[];
};
