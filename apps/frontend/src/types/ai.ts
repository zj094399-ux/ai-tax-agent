import type { ISODateTime, RequestId, Severity, TaskId, TenantScoped, UserId } from './common';

export type AgentType =
  | 'customer_service'
  | 'invoice'
  | 'bookkeeping'
  | 'tax_supervisor';

export type AiRunStatus =
  | 'not_started'
  | 'queued'
  | 'running'
  | 'waiting_for_review'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type AiOutputKind =
  | 'suggestion'
  | 'draft'
  | 'risk_notice'
  | 'review_required'
  | 'authorized_instruction'
  | 'execution_result';

export type AiStepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export type AiExecutionStep = {
  id: string;
  label: string;
  status: AiStepStatus;
  startedAt?: ISODateTime;
  completedAt?: ISODateTime;
  detail: string;
  severity: Severity;
};

export type AiOutput = {
  id: string;
  kind: AiOutputKind;
  title: string;
  summary: string;
  confidence: number;
  requiresHumanReview: boolean;
  generatedAt: ISODateTime;
};

export type AiRun = TenantScoped & {
  id: string;
  taskId: TaskId;
  agentType: AgentType;
  agentName: string;
  modelLabel: string;
  status: AiRunStatus;
  requestId: RequestId;
  startedByUserId?: UserId;
  startedAt?: ISODateTime;
  completedAt?: ISODateTime;
  steps: AiExecutionStep[];
  outputs: AiOutput[];
  failureReason?: string;
};
