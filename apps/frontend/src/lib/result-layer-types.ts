export type OperatorResultLayerType =
  | 'customer_original'
  | 'system_recognition'
  | 'ai_suggestion'
  | 'ai_draft'
  | 'source_basis'
  | 'missing_information'
  | 'risk_information'
  | 'pending_human_confirmation'
  | 'human_review_result'
  | 'authorized_instruction'
  | 'final_result';

export type OperatorResultSourceType =
  | 'customer_provided'
  | 'system_recognized'
  | 'rule_derived'
  | 'ai_generated'
  | 'human_reviewed'
  | 'accounting_service'
  | 'sandbox_validation'
  | 'manual_receipt'
  | 'production_provider_receipt';

export type OperatorResultExecutionMode =
  | 'none'
  | 'sandbox_validation'
  | 'manual_processing'
  | 'accounting_service'
  | 'production_provider';

export type OperatorResultEvidenceRef = {
  resourceType: string;
  resourceId: string;
  version: number;
};

export type OperatorResultLayer = {
  schemaVersion: '2026-07-20.result-layer.v1';
  layerType: OperatorResultLayerType;
  sourceType: OperatorResultSourceType;
  executionMode: OperatorResultExecutionMode;
  displayStatus: string;
  isFormalResult: boolean;
  legalEffect: boolean;
  requiresHumanConfirmation: boolean;
  provenance: {
    capabilityId: string;
    tenantId: string;
    enterpriseId: string;
    taskId: string;
    version: number;
    evidenceRefs: OperatorResultEvidenceRef[];
  };
  humanReview?: {
    status?: string;
    reviewerId?: string;
    reviewedAt?: string;
    comment?: string;
    modificationReason?: string;
    changedFields?: string[];
  } | null;
  execution?: {
    completedBy?: string;
    completedAt?: string;
  } | null;
  safeFailure?: {
    code?: 'KNOWLEDGE_CONFLICT' | 'MISSING_INFORMATION' | 'EVIDENCE_REQUIRED' | string;
    handoffRequired?: boolean;
  } | null;
};

export type OperatorHumanRevision = {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  changedFields: string[];
  modifiedBy: string;
  modifiedAt: string;
  reason: string;
};
