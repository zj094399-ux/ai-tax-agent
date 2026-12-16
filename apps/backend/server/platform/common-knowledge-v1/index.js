import { ACCOUNTING_RECORDS_KNOWLEDGE_V1 } from './accounting-records.js';
import { AGENCY_BOOKKEEPING_OPERATIONS_KNOWLEDGE_V1 } from './agency-bookkeeping-operations.js';
import { ANNUAL_TASKS_ARCHIVING_KNOWLEDGE_V1 } from './annual-tasks-archiving.js';
import { CORPORATE_INCOME_TAX_KNOWLEDGE_V1 } from './corporate-income-tax.js';
import { CUSTOMER_COMMUNICATION_MATERIALS_KNOWLEDGE_V1 } from './customer-communication-materials.js';
import { ENTERPRISE_TAXPAYER_BASICS_KNOWLEDGE_V1 } from './enterprise-taxpayer-basics.js';
import { INDIVIDUAL_INCOME_SURCHARGES_KNOWLEDGE_V1 } from './individual-income-surcharges.js';
import { INVOICE_MANAGEMENT_KNOWLEDGE_V1 } from './invoice-management.js';
import { RISK_HUMAN_CONFIRMATION_KNOWLEDGE_V1 } from './risk-human-confirmation.js';
import { VAT_KNOWLEDGE_V1 } from './vat.js';

export const PLATFORM_COMMON_KNOWLEDGE_V1 = Object.freeze([
  ...ENTERPRISE_TAXPAYER_BASICS_KNOWLEDGE_V1,
  ...VAT_KNOWLEDGE_V1,
  ...CORPORATE_INCOME_TAX_KNOWLEDGE_V1,
  ...INDIVIDUAL_INCOME_SURCHARGES_KNOWLEDGE_V1,
  ...INVOICE_MANAGEMENT_KNOWLEDGE_V1,
  ...ACCOUNTING_RECORDS_KNOWLEDGE_V1,
  ...AGENCY_BOOKKEEPING_OPERATIONS_KNOWLEDGE_V1,
  ...RISK_HUMAN_CONFIRMATION_KNOWLEDGE_V1,
  ...CUSTOMER_COMMUNICATION_MATERIALS_KNOWLEDGE_V1,
  ...ANNUAL_TASKS_ARCHIVING_KNOWLEDGE_V1
]);
