export const USER_STATUSES = Object.freeze(['active', 'disabled']);
export const ORGANIZATION_STATUSES = Object.freeze(['active', 'disabled']);
export const ENTERPRISE_STATUSES = Object.freeze(['active', 'disabled']);

export const ROLES = Object.freeze({
  SYSTEM_ADMIN: 'system_admin',
  ORGANIZATION_OWNER: 'organization_owner',
  ORGANIZATION_ADMIN: 'organization_admin',
  ENTERPRISE_ADMIN: 'enterprise_admin',
  CLIENT_SERVICE: 'client_service',
  ACCOUNTING_OPERATOR: 'accounting_operator',
  INVOICE_OPERATOR: 'invoice_operator',
  FINANCE_OPERATOR: 'finance_operator',
  ENTERPRISE_USER: 'enterprise_user',
  REVIEWER: 'reviewer',
  KNOWLEDGE_ADMIN: 'knowledge_admin',
  KNOWLEDGE_EDITOR: 'knowledge_editor',
  KNOWLEDGE_PUBLISHER: 'knowledge_publisher',
  AUDITOR: 'auditor'
});

export const PERMISSIONS = Object.freeze({
  CONVERSATION_READ: 'conversation.read',
  CONVERSATION_WRITE: 'conversation.write',
  TICKET_CREATE: 'ticket.create',
  TICKET_ASSIGN: 'ticket.assign',
  TICKET_UPDATE: 'ticket.update',
  INVOICE_CREATE: 'invoice.create',
  INVOICE_SUPPLEMENT: 'invoice.supplement',
  INVOICE_REVIEW: 'invoice.review',
  INVOICE_EXECUTE_SIMULATION: 'invoice.execute_simulation',
  BOOKKEEPING_CREATE: 'bookkeeping.create',
  BOOKKEEPING_OCR_RUN: 'bookkeeping.ocr_run',
  BOOKKEEPING_VOUCHER_REVIEW: 'bookkeeping.voucher_review',
  ACCOUNTING_READ: 'accounting.read',
  ACCOUNTING_DRAFT_WRITE: 'accounting.draft_write',
  ACCOUNTING_REVIEW: 'accounting.review',
  ACCOUNTING_POST: 'accounting.post',
  ACCOUNTING_REPORT: 'accounting.report',
  DECLARATION_CREATE: 'declaration.create',
  DECLARATION_REVIEW: 'declaration.review',
  DECLARATION_EXECUTE_SANDBOX: 'declaration.execute_sandbox',
  CALCULATION_EXECUTE: 'calculation.execute',
  STANDARD_WORKFLOW_TRANSITION: 'standard_workflow.transition',
  MEMORY_MANAGE: 'memory.manage',
  EXECUTION_MANAGE: 'execution.manage',
  PROVIDER_CONFIG_MANAGE: 'provider_config.manage',
  ALERT_MANAGE: 'alert.manage',
  KNOWLEDGE_EDIT: 'knowledge.edit',
  KNOWLEDGE_PUBLISH: 'knowledge.publish',
  USER_MANAGE: 'user.manage',
  ROLE_MANAGE: 'role.manage',
  AUDIT_READ: 'audit.read',
  SENSITIVE_EXPORT: 'sensitive.export'
});

export const MANUAL_EXECUTION_TASK_STATUSES = Object.freeze({
  APPROVED_PENDING: 'approved_pending_manual_execution',
  MANUAL_EXECUTING: 'manual_executing',
  RECEIPT_UPLOADED: 'receipt_uploaded',
  RECEIPT_REVIEWING: 'receipt_reviewing',
  RECEIPT_REJECTED: 'receipt_rejected',
  COMPLETED_WITH_EVIDENCE: 'completed_with_evidence'
});

export const ROLE_PERMISSION_GRANTS = Object.freeze({
  [ROLES.SYSTEM_ADMIN]: Object.freeze([
    PERMISSIONS.PROVIDER_CONFIG_MANAGE,
    PERMISSIONS.AUDIT_READ,
    PERMISSIONS.SENSITIVE_EXPORT
  ]),
  [ROLES.ORGANIZATION_OWNER]: Object.freeze(Object.values(PERMISSIONS)),
  [ROLES.ORGANIZATION_ADMIN]: Object.freeze(Object.values(PERMISSIONS)),
  [ROLES.ENTERPRISE_ADMIN]: Object.freeze([
    PERMISSIONS.CONVERSATION_READ,
    PERMISSIONS.CONVERSATION_WRITE,
    PERMISSIONS.TICKET_CREATE,
    PERMISSIONS.INVOICE_CREATE,
    PERMISSIONS.INVOICE_SUPPLEMENT,
    PERMISSIONS.BOOKKEEPING_CREATE,
    PERMISSIONS.CALCULATION_EXECUTE,
    PERMISSIONS.MEMORY_MANAGE
  ]),
  [ROLES.CLIENT_SERVICE]: Object.freeze([
    PERMISSIONS.CONVERSATION_READ,
    PERMISSIONS.CONVERSATION_WRITE,
    PERMISSIONS.TICKET_CREATE,
    PERMISSIONS.TICKET_UPDATE,
    PERMISSIONS.DECLARATION_CREATE,
    PERMISSIONS.BOOKKEEPING_CREATE,
    PERMISSIONS.BOOKKEEPING_OCR_RUN,
    PERMISSIONS.BOOKKEEPING_VOUCHER_REVIEW,
    PERMISSIONS.ACCOUNTING_READ,
    PERMISSIONS.STANDARD_WORKFLOW_TRANSITION,
    PERMISSIONS.CALCULATION_EXECUTE
  ]),
  [ROLES.ACCOUNTING_OPERATOR]: Object.freeze([
    PERMISSIONS.CONVERSATION_READ,
    PERMISSIONS.TICKET_CREATE,
    PERMISSIONS.TICKET_UPDATE,
    PERMISSIONS.DECLARATION_CREATE,
    PERMISSIONS.CALCULATION_EXECUTE,
    PERMISSIONS.ACCOUNTING_READ,
    PERMISSIONS.ACCOUNTING_DRAFT_WRITE,
    PERMISSIONS.ACCOUNTING_REPORT,
    PERMISSIONS.STANDARD_WORKFLOW_TRANSITION
  ]),
  [ROLES.INVOICE_OPERATOR]: Object.freeze([
    PERMISSIONS.CONVERSATION_READ,
    PERMISSIONS.TICKET_CREATE,
    PERMISSIONS.TICKET_UPDATE,
    PERMISSIONS.INVOICE_CREATE,
    PERMISSIONS.INVOICE_SUPPLEMENT,
    PERMISSIONS.INVOICE_EXECUTE_SIMULATION,
    PERMISSIONS.BOOKKEEPING_CREATE,
    PERMISSIONS.DECLARATION_CREATE,
    PERMISSIONS.DECLARATION_EXECUTE_SANDBOX,
    PERMISSIONS.CALCULATION_EXECUTE,
    PERMISSIONS.EXECUTION_MANAGE,
    PERMISSIONS.STANDARD_WORKFLOW_TRANSITION
  ]),
  [ROLES.FINANCE_OPERATOR]: Object.freeze([
    PERMISSIONS.CONVERSATION_READ,
    PERMISSIONS.CONVERSATION_WRITE,
    PERMISSIONS.TICKET_CREATE,
    PERMISSIONS.TICKET_ASSIGN,
    PERMISSIONS.TICKET_UPDATE,
    PERMISSIONS.INVOICE_CREATE,
    PERMISSIONS.INVOICE_SUPPLEMENT,
    PERMISSIONS.INVOICE_EXECUTE_SIMULATION,
    PERMISSIONS.BOOKKEEPING_CREATE,
    PERMISSIONS.BOOKKEEPING_OCR_RUN,
    PERMISSIONS.BOOKKEEPING_VOUCHER_REVIEW,
    PERMISSIONS.ACCOUNTING_READ,
    PERMISSIONS.ACCOUNTING_DRAFT_WRITE,
    PERMISSIONS.ACCOUNTING_REPORT,
    PERMISSIONS.KNOWLEDGE_EDIT,
    PERMISSIONS.DECLARATION_CREATE,
    PERMISSIONS.DECLARATION_EXECUTE_SANDBOX,
    PERMISSIONS.CALCULATION_EXECUTE,
    PERMISSIONS.MEMORY_MANAGE,
    PERMISSIONS.EXECUTION_MANAGE,
    PERMISSIONS.ALERT_MANAGE,
    PERMISSIONS.STANDARD_WORKFLOW_TRANSITION
  ]),
  [ROLES.ENTERPRISE_USER]: Object.freeze([
    PERMISSIONS.CONVERSATION_READ,
    PERMISSIONS.CONVERSATION_WRITE,
    PERMISSIONS.TICKET_CREATE,
    PERMISSIONS.INVOICE_CREATE,
    PERMISSIONS.BOOKKEEPING_CREATE,
    PERMISSIONS.BOOKKEEPING_OCR_RUN,
    PERMISSIONS.DECLARATION_CREATE,
    PERMISSIONS.CALCULATION_EXECUTE,
    PERMISSIONS.MEMORY_MANAGE
  ]),
  [ROLES.REVIEWER]: Object.freeze([
    PERMISSIONS.CONVERSATION_READ,
    PERMISSIONS.INVOICE_REVIEW,
    PERMISSIONS.INVOICE_EXECUTE_SIMULATION,
    PERMISSIONS.BOOKKEEPING_OCR_RUN,
    PERMISSIONS.BOOKKEEPING_VOUCHER_REVIEW,
    PERMISSIONS.ACCOUNTING_READ,
    PERMISSIONS.ACCOUNTING_REVIEW,
    PERMISSIONS.ACCOUNTING_POST,
    PERMISSIONS.ACCOUNTING_REPORT,
    PERMISSIONS.DECLARATION_REVIEW,
    PERMISSIONS.DECLARATION_EXECUTE_SANDBOX,
    PERMISSIONS.EXECUTION_MANAGE,
    PERMISSIONS.STANDARD_WORKFLOW_TRANSITION
  ]),
  [ROLES.KNOWLEDGE_ADMIN]: Object.freeze([
    PERMISSIONS.KNOWLEDGE_EDIT,
    PERMISSIONS.KNOWLEDGE_PUBLISH
  ]),
  [ROLES.KNOWLEDGE_EDITOR]: Object.freeze([
    PERMISSIONS.KNOWLEDGE_EDIT
  ]),
  [ROLES.KNOWLEDGE_PUBLISHER]: Object.freeze([
    PERMISSIONS.KNOWLEDGE_PUBLISH
  ]),
  [ROLES.AUDITOR]: Object.freeze([
    PERMISSIONS.AUDIT_READ
  ])
});

export const INVOICE_BUSINESS_STATES = Object.freeze([
  'draft',
  'awaiting_customer_confirmation',
  'submitted',
  'supplement_required',
  'under_review',
  'approved',
  'executing',
  'completed',
  'failed',
  'rejected',
  'cancelled'
]);

export const INVOICE_BUSINESS_TRANSITIONS = Object.freeze({
  draft: Object.freeze(['awaiting_customer_confirmation', 'cancelled']),
  awaiting_customer_confirmation: Object.freeze(['submitted', 'draft', 'cancelled']),
  submitted: Object.freeze(['supplement_required', 'under_review', 'cancelled']),
  supplement_required: Object.freeze(['submitted', 'cancelled']),
  under_review: Object.freeze(['approved', 'rejected', 'supplement_required']),
  approved: Object.freeze(['executing']),
  executing: Object.freeze(['completed', 'failed']),
  completed: Object.freeze([]),
  failed: Object.freeze(['approved']),
  rejected: Object.freeze([]),
  cancelled: Object.freeze([])
});

export const APPROVAL_STATES = Object.freeze([
  'draft',
  'pending_review',
  'approved',
  'rejected',
  'executing',
  'succeeded',
  'failed',
  'cancelled'
]);

export const APPROVAL_TRANSITIONS = Object.freeze({
  draft: Object.freeze(['pending_review', 'cancelled']),
  pending_review: Object.freeze(['approved', 'rejected', 'cancelled']),
  approved: Object.freeze(['executing']),
  executing: Object.freeze(['succeeded', 'failed']),
  rejected: Object.freeze([]),
  succeeded: Object.freeze([]),
  failed: Object.freeze([]),
  cancelled: Object.freeze([])
});

export const HIGH_RISK_BUSINESS_TYPES = Object.freeze([
  'invoice_issue',
  'invoice_red',
  'invoice_void',
  'vat_declaration',
  'corporate_income_tax_declaration',
  'personal_income_tax_declaration',
  'social_security_declaration',
  'housing_fund_declaration',
  'enterprise_registration_change',
  'taxpayer_identifier_change',
  'invoice_profile_change',
  'bank_account_change',
  'voucher_delete',
  'sensitive_data_export',
  'formal_tax_document_send',
  'role_permission_change'
]);

export function assertEnum(value, allowed, field) {
  if (!allowed.includes(value)) {
    const error = new Error(`INVALID_${String(field || 'VALUE').toUpperCase()}`);
    error.code = error.message;
    throw error;
  }
  return value;
}
