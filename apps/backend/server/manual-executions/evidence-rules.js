const REQUIRED_ERROR = 'EXECUTION_EVIDENCE_RECEIPT_INCOMPLETE';
const INVALID_ERROR = 'EXECUTION_EVIDENCE_RECEIPT_INVALID';
const REVIEW_STATUSES_REQUIRE_COMPLETE = new Set(['uploaded', 'reviewing', 'approved']);

const PAYMENT_STATUSES = new Set(['paid', 'unpaid', 'pending', 'not_required']);

export const EXECUTION_EVIDENCE_RECEIPT_ERROR = Object.freeze({
  incomplete: REQUIRED_ERROR,
  invalid: INVALID_ERROR
});

export const EXECUTION_EVIDENCE_RECEIPT_RULES = Object.freeze({
  invoice: Object.freeze({
    requiredFields: Object.freeze([
      'invoice_number',
      'invoice_date',
      'buyer_name',
      'amount_cents',
      'tax_cents',
      'receipt_file_refs'
    ])
  }),
  tax_filing: Object.freeze({
    requiredFields: Object.freeze([
      'declaration_type',
      'period',
      'acceptance_number',
      'declared_amount_cents',
      'payment_status',
      'receipt_file_refs'
    ])
  }),
  bookkeeping: Object.freeze({
    requiredFields: Object.freeze([
      'period',
      'voucher_count',
      'ledger_balanced',
      'closing_record_ref'
    ])
  }),
  invoice_verification: Object.freeze({
    requiredFields: Object.freeze([
      'invoice_number',
      'verification_time',
      'verification_result',
      'receipt_file_refs'
    ])
  }),
  customer_handover: Object.freeze({
    requiredFields: Object.freeze([
      'handover_record_ref',
      'confirmed_parties',
      'receipt_file_refs'
    ])
  }),
  responsibility_transfer: Object.freeze({
    requiredFields: Object.freeze([
      'responsibility_inventory_ref',
      'outgoing_owner',
      'incoming_owner',
      'handover_record_ref',
      'receipt_file_refs'
    ])
  }),
  service_archive: Object.freeze({
    requiredFields: Object.freeze([
      'service_decision_ref',
      'effective_date',
      'open_items_ref',
      'archive_record_ref',
      'receipt_file_refs'
    ])
  })
});

export function normalizeReceiptBusinessType(businessType) {
  const value = String(businessType || '').trim();
  if (['invoice', 'invoice_issue'].includes(value)) return 'invoice';
  if (['tax', 'filing', 'declaration', 'tax_filing'].includes(value)) return 'tax_filing';
  if (value === 'bookkeeping') return 'bookkeeping';
  if (['invoice_verification', 'verification'].includes(value)) return 'invoice_verification';
  if (['consultation', 'customer_acceptance_handover', 'customer_handover'].includes(value)) {
    return 'customer_handover';
  }
  if (['responsibility_transfer', 'employee_departure_transfer'].includes(value)) {
    return 'responsibility_transfer';
  }
  if (['customer_pause', 'customer_termination', 'customer_pause_termination_archive', 'service_archive'].includes(value)) {
    return 'service_archive';
  }
  return value;
}

export function validateExecutionEvidenceReceipt(evidence, options = {}) {
  const businessType = normalizeReceiptBusinessType(evidence?.businessType || evidence?.business_type);
  const receiptSummary = evidence?.receiptSummary || evidence?.receipt_summary || {};
  const receiptFileRefs = receiptFileRefsFor(evidence, receiptSummary);
  const requireComplete = Boolean(options.requireComplete)
    || REVIEW_STATUSES_REQUIRE_COMPLETE.has(evidence?.reviewStatus || evidence?.review_status);
  const requireExternalIdentity = Boolean(options.requireExternalIdentity);

  if (!EXECUTION_EVIDENCE_RECEIPT_RULES[businessType]) {
    return invalidResult([fieldError(
      'business_type',
      'RECEIPT_BUSINESS_TYPE_UNSUPPORTED',
      '业务类型暂不支持回执字段校验，请联系管理员补充规则。'
    )]);
  }

  const missingErrors = requireComplete
    ? [
        ...(requireExternalIdentity ? missingExternalIdentityErrors(evidence) : []),
        ...missingRequiredFieldErrors(businessType, receiptSummary, receiptFileRefs)
      ]
    : [];
  const formatErrors = formatFieldErrors(businessType, receiptSummary, receiptFileRefs);
  const errors = [...missingErrors, ...formatErrors];

  if (!errors.length) {
    return { ok: true, businessType, fields: [], message: '回执字段校验通过。' };
  }
  const hasMissing = errors.some((item) => item.code === 'RECEIPT_FIELD_REQUIRED');
  return {
    ok: false,
    businessType,
    error: hasMissing ? REQUIRED_ERROR : INVALID_ERROR,
    message: hasMissing ? '回执字段不完整，只能保存草稿，补齐后才能提交复核。' : '回执字段格式不正确，请按提示修正后再提交。',
    fields: errors,
    allowDraftOnly: hasMissing
  };
}

function missingExternalIdentityErrors(evidence) {
  const externalSystem = evidence?.externalSystem ?? evidence?.external_system;
  const externalTaskId = evidence?.externalTaskId ?? evidence?.external_task_id;
  return [
    ['external_system', externalSystem],
    ['external_task_id', externalTaskId]
  ].filter(([, value]) => isEmpty(value)).map(([field]) => (
    fieldError(field, 'RECEIPT_FIELD_REQUIRED', guidanceFor(field))
  ));
}

export function assertExecutionEvidenceReceipt(evidence, options = {}) {
  const result = validateExecutionEvidenceReceipt(evidence, options);
  if (result.ok) return result;
  const error = new Error(result.message);
  error.code = result.error;
  error.details = result.fields;
  error.allowDraftOnly = result.allowDraftOnly;
  throw error;
}

function missingRequiredFieldErrors(businessType, receiptSummary, receiptFileRefs) {
  return EXECUTION_EVIDENCE_RECEIPT_RULES[businessType].requiredFields
    .filter((field) => {
      if (field === 'receipt_file_refs') return receiptFileRefs.length === 0;
      return isEmpty(receiptSummary[field]);
    })
    .map((field) => fieldError(field, 'RECEIPT_FIELD_REQUIRED', guidanceFor(field)));
}

function formatFieldErrors(businessType, receiptSummary, receiptFileRefs) {
  const errors = [];
  if (receiptFileRefs.some((item) => isEmpty(item))) {
    errors.push(fieldError('receipt_file_refs', 'RECEIPT_FILE_REF_INVALID', '附件引用不能为空。'));
  }
  if (hasValue(receiptSummary.invoice_date) && !isValidDate(receiptSummary.invoice_date)) {
    errors.push(fieldError('invoice_date', 'RECEIPT_DATE_INVALID', '开票日期必须使用 YYYY-MM-DD 格式。'));
  }
  if (hasValue(receiptSummary.effective_date) && !isValidDate(receiptSummary.effective_date)) {
    errors.push(fieldError('effective_date', 'RECEIPT_DATE_INVALID', '生效日期必须使用 YYYY-MM-DD 格式。'));
  }
  if (hasValue(receiptSummary.period) && !isValidPeriod(receiptSummary.period)) {
    errors.push(fieldError('period', 'RECEIPT_PERIOD_INVALID', '所属期必须使用 YYYY-MM 格式。'));
  }
  if (hasValue(receiptSummary.verification_time) && !isValidDateTime(receiptSummary.verification_time)) {
    errors.push(fieldError('verification_time', 'RECEIPT_TIME_INVALID', '查验时间必须是有效日期时间，例如 2026-06-30T09:00:00.000Z。'));
  }
  for (const amountField of ['amount_cents', 'tax_cents', 'declared_amount_cents']) {
    if (hasValue(receiptSummary[amountField]) && !isNonNegativeInteger(receiptSummary[amountField])) {
      errors.push(fieldError(amountField, 'RECEIPT_AMOUNT_INVALID', `${amountField} 必须是非负整数分。`));
    }
  }
  if (hasValue(receiptSummary.voucher_count) && !isPositiveInteger(receiptSummary.voucher_count)) {
    errors.push(fieldError('voucher_count', 'RECEIPT_COUNT_INVALID', '凭证数量必须是大于 0 的整数。'));
  }
  if (businessType === 'bookkeeping' && hasValue(receiptSummary.ledger_balanced) && receiptSummary.ledger_balanced !== true) {
    errors.push(fieldError('ledger_balanced', 'RECEIPT_LEDGER_NOT_BALANCED', '做账回执必须确认借贷平衡后才能提交复核。'));
  }
  if (businessType === 'tax_filing' && hasValue(receiptSummary.payment_status) && !PAYMENT_STATUSES.has(receiptSummary.payment_status)) {
    errors.push(fieldError('payment_status', 'RECEIPT_PAYMENT_STATUS_INVALID', '缴款状态只能是 paid、unpaid、pending 或 not_required。'));
  }
  return errors;
}

function receiptFileRefsFor(evidence, receiptSummary) {
  if (Array.isArray(evidence?.receiptFileRefs)) return evidence.receiptFileRefs;
  if (Array.isArray(evidence?.receipt_file_refs)) return evidence.receipt_file_refs;
  if (Array.isArray(receiptSummary?.receipt_file_refs)) return receiptSummary.receipt_file_refs;
  return [];
}

function fieldError(field, code, message) {
  return { field, code, message };
}

function invalidResult(fields) {
  return {
    ok: false,
    error: INVALID_ERROR,
    message: '回执字段格式不正确，请按提示修正后再提交。',
    fields,
    allowDraftOnly: false
  };
}

function guidanceFor(field) {
  return ({
    invoice_number: '请填写发票号码。',
    invoice_date: '请填写开票日期，格式 YYYY-MM-DD。',
    buyer_name: '请填写购买方名称。',
    amount_cents: '请填写价税合计金额，单位为分。',
    tax_cents: '请填写税额，单位为分。',
    receipt_file_refs: '请上传或关联办理回执附件。',
    declaration_type: '请填写申报类型。',
    period: '请填写所属期，格式 YYYY-MM。',
    acceptance_number: '请填写申报受理编号。',
    declared_amount_cents: '请填写申报金额，单位为分。',
    payment_status: '请填写缴款状态。',
    voucher_count: '请填写凭证数量。',
    ledger_balanced: '请确认总账借贷已平衡。',
    closing_record_ref: '请填写结账记录引用。',
    verification_time: '请填写发票查验时间。',
    verification_result: '请填写发票查验结果。',
    external_system: '请填写形成真实办理结果的外部系统。',
    external_task_id: '请填写外部系统中的业务编号或受理号。',
    handover_record_ref: '请填写交接签收记录引用。',
    confirmed_parties: '请填写完成确认的交接双方。',
    responsibility_inventory_ref: '请填写责任和未结事项清单引用。',
    outgoing_owner: '请填写原责任人。',
    incoming_owner: '请填写接任责任人。',
    service_decision_ref: '请填写暂停或终止服务决定引用。',
    effective_date: '请填写生效日期，格式 YYYY-MM-DD。',
    open_items_ref: '请填写未结事项清单引用。',
    archive_record_ref: '请填写归档记录引用。'
  })[field] || '请补齐该字段。';
}

function isEmpty(value) {
  return value === null || value === undefined || String(value).trim() === '';
}

function hasValue(value) {
  return !isEmpty(value);
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function isValidPeriod(value) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(value || ''))) return false;
  return true;
}

function isValidDate(value) {
  const text = String(value || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])-([0-2]\d|3[01])$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00.000Z`);
  return date.toISOString().slice(0, 10) === text;
}

function isValidDateTime(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime());
}
