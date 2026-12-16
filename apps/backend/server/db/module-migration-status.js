export const MODULE_MIGRATION_STATUS = Object.freeze({
  identity_and_access: 'structured',
  organizations_and_enterprises: 'structured',
  sessions_and_messages: 'structured',
  tickets_and_events: 'structured',
  invoice_workflow: 'structured',
  approvals_and_execution_attempts: 'structured',
  knowledge_base: 'structured',
  audit_logs: 'structured',
  settings_and_statistics: 'structured',
  declarations_and_sandbox_integrations: 'structured',
  calculations_and_memory_events: 'structured',
  provider_adapters_and_execution_events: 'structured',
  operational_alerts: 'structured',
  vendor_callbacks_and_reconciliation: 'structured',
  bookkeeping_ocr_and_vouchers: 'structured'
});

export function allBusinessModulesStructured() {
  return Object.values(MODULE_MIGRATION_STATUS).every((status) => status === 'structured');
}
