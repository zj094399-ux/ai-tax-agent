export const BOOTSTRAP_DTO_VERSION = '2026-06-19.bootstrap.v1';

export const bootstrapCollectionFields = Object.freeze([
  'organizations',
  'enterprises',
  'users',
  'sessions',
  'invoices',
  'tickets',
  'toolCalls',
  'qualityReports',
  'approvals',
  'approvalEvents',
  'declarations',
  'businessExecutionAttempts',
  'executionAttemptEvents',
  'executionEvidenceRecords',
  'calculationAttempts',
  'memoryEvents',
  'bookkeepingDocuments',
  'bookkeepingOcrResults',
  'voucherDrafts',
  'voucherDraftEvents',
  'bookkeepingPeriodClosings',
  'taxTasks',
  'taxTaskEvents',
  'businessCases',
  'businessCaseEvents',
  'businessObjects',
  'businessObjectEvents',
  'businessInsights',
  'businessAlerts',
  'onboardingEvents',
  'domainEvents',
  'alerts',
  'alertEvents',
  'vendorCallbacks',
  'reconciliationRecords',
  'pendingKnowledge',
  'policyUpdateTasks',
  'knowledgeBase',
  'auditLogs',
  'fixedAgents',
  'agentWorkflows',
  'agentInvocations'
]);

export const bootstrapObjectFields = Object.freeze([
  'currentUser',
  'organization',
  'settings',
  'memoryProfile',
  'readiness'
]);

export const bootstrapDtoFields = Object.freeze([
  'dtoVersion',
  ...bootstrapObjectFields,
  ...bootstrapCollectionFields
]);

export function normalizeBootstrapDTO(input = {}) {
  const dto = {
    dtoVersion: String(input.dtoVersion || BOOTSTRAP_DTO_VERSION),
    currentUser: input.currentUser || null,
    organization: input.organization || input.organizations?.[0] || null,
    settings: input.settings || {},
    memoryProfile: input.memoryProfile || null,
    readiness: input.readiness || null
  };
  for (const field of bootstrapCollectionFields) {
    dto[field] = Array.isArray(input[field]) ? input[field] : [];
  }
  return dto;
}

export function assertBootstrapDTOShape(input = {}) {
  const missing = bootstrapDtoFields.filter((field) => !(field in input));
  if (missing.length) {
    const error = new Error(`BOOTSTRAP_DTO_FIELD_MISSING:${missing.join(',')}`);
    error.code = 'BOOTSTRAP_DTO_FIELD_MISSING';
    error.missing = missing;
    throw error;
  }
  for (const field of bootstrapCollectionFields) {
    if (!Array.isArray(input[field])) {
      const error = new Error(`BOOTSTRAP_DTO_COLLECTION_INVALID:${field}`);
      error.code = 'BOOTSTRAP_DTO_COLLECTION_INVALID';
      error.field = field;
      throw error;
    }
  }
  return true;
}
