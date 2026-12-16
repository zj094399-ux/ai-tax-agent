export const BUSINESS_TYPES = Object.freeze([
  'invoice',
  'tax_filing',
  'risk',
  'bookkeeping',
  'invoice_verification',
  'customer_acceptance',
  'monthly_service',
  'employee_transfer',
  'customer_pause'
]);

export const T80_BUSINESS_TYPE_BY_WORKFLOW = Object.freeze({
  customer_acceptance_handover: 'customer_acceptance',
  monthly_service_materials: 'monthly_service',
  invoice_application_review: 'invoice',
  bookkeeping_review_posting: 'bookkeeping',
  filing_authorization_receipt: 'tax_filing',
  exception_resolution_recheck: 'risk',
  employee_departure_transfer: 'employee_transfer',
  customer_pause_termination_archive: 'customer_pause'
});

const BUSINESS_TYPE_SET = new Set(BUSINESS_TYPES);

const BUSINESS_TYPE_ALIASES = Object.freeze({
  invoice: 'invoice',
  invoice_issue: 'invoice',
  invoice_application_review: 'invoice',
  tax: 'tax_filing',
  filing: 'tax_filing',
  declaration: 'tax_filing',
  tax_filing: 'tax_filing',
  filing_authorization_receipt: 'tax_filing',
  bookkeeping: 'bookkeeping',
  bookkeeping_review_posting: 'bookkeeping',
  invoice_verification: 'invoice_verification',
  verification: 'invoice_verification',
  consultation: 'customer_acceptance',
  customer_acceptance_handover: 'customer_acceptance',
  customer_handover: 'customer_acceptance',
  customer_acceptance: 'customer_acceptance',
  material: 'monthly_service',
  collection: 'monthly_service',
  monthly: 'monthly_service',
  monthly_service_materials: 'monthly_service',
  monthly_service: 'monthly_service',
  responsibility_transfer: 'employee_transfer',
  employee_departure_transfer: 'employee_transfer',
  employee_transfer: 'employee_transfer',
  customer_termination: 'customer_pause',
  customer_pause_termination_archive: 'customer_pause',
  service_archive: 'customer_pause',
  customer_pause: 'customer_pause',
  exception: 'risk',
  exception_resolution_recheck: 'risk',
  risk: 'risk'
});

export function resolveTaskBusinessType(task, fallbackType = '') {
  const workflowType = T80_BUSINESS_TYPE_BY_WORKFLOW[task?.t80Execution?.workflowId];
  if (workflowType) return workflowType;
  if (String(fallbackType || '').trim()) return normalizeBusinessType(fallbackType);
  if (/\u505a\u8d26|\u8bb0\u8d26|\u51ed\u8bc1|\u6d41\u6c34/.test(`${task?.title || ''} ${task?.summary || ''}`)) {
    return 'bookkeeping';
  }
  return normalizeBusinessType(task?.type);
}

export function normalizeBusinessType(type) {
  const value = String(type || '').trim();
  const normalized = BUSINESS_TYPE_ALIASES[value] || value;
  return BUSINESS_TYPE_SET.has(normalized) ? normalized : 'risk';
}
