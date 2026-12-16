export const TASK_STATE_SCHEMA_VERSION: '2026-07-20.task-state.v2';

export const TASK_LIFECYCLE_TYPES: readonly [
  'customer_relationship',
  'periodic_service',
  'exception'
];

export const TASK_MAIN_STATUSES: readonly [
  'created',
  'assigned',
  'processing',
  'reviewing',
  'completed',
  'archived',
  'paused',
  'terminated'
];

export const TASK_WAITING_REASONS: readonly [
  'waiting_customer_material',
  'waiting_customer_confirm',
  'waiting_authorization',
  'waiting_external_result',
  'waiting_receipt',
  'waiting_review',
  'waiting_manual_operation'
];

export const TASK_REVIEW_STATUSES: readonly [
  'not_started',
  'pending',
  'approved',
  'returned',
  'rejected'
];

export const TASK_AUTHORIZATION_STATUSES: readonly [
  'not_required',
  'pending',
  'approved',
  'rejected',
  'expired',
  'revoked'
];

export const TASK_EXCEPTION_STATUSES: readonly [
  'none',
  'warning',
  'blocked',
  'failed'
];

export const TASK_EXECUTION_MODES: readonly [
  'ai_preparation',
  'human_operation',
  'manual_external',
  'provider_sandbox',
  'provider_production',
  'manual_intervention'
];

export const TASK_STATE_EVENT_TYPES: readonly [
  'created',
  'assigned',
  'updated',
  'reviewed',
  'authorized',
  'reopened',
  'reassigned',
  'retried',
  'withdrawn',
  'corrected',
  'escalated',
  'review_returned',
  'manual_intervention'
];

export const TASK_BUSINESS_STAGES: Readonly<{
  customer_relationship: readonly [
    'opportunity',
    'contracted',
    'acceptance_assessment',
    'customer_profile',
    'material_handover',
    'in_service',
    'renewal_or_pause',
    'service_terminated',
    'handover_archived'
  ];
  periodic_service: readonly [
    'period_plan',
    'material_collection',
    'material_verification',
    'accounting_processing',
    'independent_review',
    'formal_posting',
    'filing_preparation',
    'authorization',
    'external_result',
    'receipt_upload',
    'receipt_review',
    'customer_notification',
    'archived'
  ];
  exception: readonly [
    'detected',
    'assigned',
    'evidence_collection',
    'waiting_intervention',
    'handling',
    'rechecking',
    'closed',
    'reopened'
  ];
}>;

export type TaskStateSchemaVersion = typeof TASK_STATE_SCHEMA_VERSION;
export type TaskLifecycleType = typeof TASK_LIFECYCLE_TYPES[number];
export type TaskMainStatus = typeof TASK_MAIN_STATUSES[number];
export type TaskWaitingReason = typeof TASK_WAITING_REASONS[number];
export type TaskReviewStatus = typeof TASK_REVIEW_STATUSES[number];
export type TaskAuthorizationStatus = typeof TASK_AUTHORIZATION_STATUSES[number];
export type TaskExceptionStatus = typeof TASK_EXCEPTION_STATUSES[number];
export type TaskExecutionMode = typeof TASK_EXECUTION_MODES[number];
export type TaskStateEventType = typeof TASK_STATE_EVENT_TYPES[number];
export type TaskBusinessStage = typeof TASK_BUSINESS_STAGES[TaskLifecycleType][number];
