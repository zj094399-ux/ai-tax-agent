import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore, normalizeStore } from './logic.js';
import { openFoundationDatabase } from './db/connection.js';
import { EXECUTION_EVIDENCE_RECEIPT_ERROR, validateExecutionEvidenceReceipt } from './manual-executions/evidence-rules.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';

test('manual execution receipt rules require minimum fields for each business type', () => {
  for (const [businessType, expectedFields] of [
    ['invoice', ['invoice_number', 'invoice_date', 'buyer_name', 'amount_cents', 'tax_cents', 'receipt_file_refs']],
    ['tax_filing', ['declaration_type', 'period', 'acceptance_number', 'declared_amount_cents', 'payment_status', 'receipt_file_refs']],
    ['bookkeeping', ['period', 'voucher_count', 'ledger_balanced', 'closing_record_ref']],
    ['invoice_verification', ['invoice_number', 'verification_time', 'verification_result', 'receipt_file_refs']],
    ['customer_handover', ['handover_record_ref', 'confirmed_parties', 'receipt_file_refs']],
    ['responsibility_transfer', ['responsibility_inventory_ref', 'outgoing_owner', 'incoming_owner', 'handover_record_ref', 'receipt_file_refs']],
    ['service_archive', ['service_decision_ref', 'effective_date', 'open_items_ref', 'archive_record_ref', 'receipt_file_refs']]
  ]) {
    const result = validateExecutionEvidenceReceipt({
      businessType,
      receiptSummary: {},
      receiptFileRefs: [],
      reviewStatus: 'uploaded'
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, EXECUTION_EVIDENCE_RECEIPT_ERROR.incomplete);
    assert.deepEqual(result.fields.map((item) => item.field), expectedFields);
    assert.ok(result.fields.every((item) => item.code === 'RECEIPT_FIELD_REQUIRED'));
    assert.equal(result.allowDraftOnly, true);
  }
});

test('manual execution receipt rules normalize and validate T80 service-workflow evidence', () => {
  for (const fixture of [
    {
      businessType: 'consultation',
      expectedBusinessType: 'customer_handover',
      receiptSummary: {
        handover_record_ref: 'handover-001',
        confirmed_parties: '客户与交接负责人'
      }
    },
    {
      businessType: 'employee_departure_transfer',
      expectedBusinessType: 'responsibility_transfer',
      receiptSummary: {
        responsibility_inventory_ref: 'inventory-001',
        outgoing_owner: 'user-outgoing',
        incoming_owner: 'user-incoming',
        handover_record_ref: 'handover-002'
      }
    },
    {
      businessType: 'customer_termination',
      expectedBusinessType: 'service_archive',
      receiptSummary: {
        service_decision_ref: 'decision-001',
        effective_date: '2026-07-30',
        open_items_ref: 'open-items-001',
        archive_record_ref: 'archive-001'
      }
    }
  ]) {
    const result = validateExecutionEvidenceReceipt({
      businessType: fixture.businessType,
      receiptSummary: fixture.receiptSummary,
      receiptFileRefs: ['oss://service-workflow-receipt.pdf'],
      reviewStatus: 'uploaded'
    });
    assert.equal(result.ok, true, fixture.businessType);
    assert.equal(result.businessType, fixture.expectedBusinessType);
  }
});

test('T80 manual execution receipt rules require external result identity', () => {
  const baseEvidence = {
    businessType: 'customer_handover',
    receiptSummary: {
      handover_record_ref: 'handover-001',
      confirmed_parties: '客户与交接负责人'
    },
    receiptFileRefs: ['oss://service-workflow-receipt.pdf'],
    reviewStatus: 'uploaded'
  };
  const missing = validateExecutionEvidenceReceipt(baseEvidence, {
    requireExternalIdentity: true
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, EXECUTION_EVIDENCE_RECEIPT_ERROR.incomplete);
  assert.deepEqual(missing.fields, [
    {
      field: 'external_system',
      code: 'RECEIPT_FIELD_REQUIRED',
      message: '请填写形成真实办理结果的外部系统。'
    },
    {
      field: 'external_task_id',
      code: 'RECEIPT_FIELD_REQUIRED',
      message: '请填写外部系统中的业务编号或受理号。'
    }
  ]);

  const valid = validateExecutionEvidenceReceipt({
    ...baseEvidence,
    externalSystem: '客户交接系统',
    externalTaskId: 'handover-external-001'
  }, {
    requireExternalIdentity: true
  });
  assert.equal(valid.ok, true);
});

test('manual execution receipt rules validate amount, date, period and status formats', () => {
  const invoice = validateExecutionEvidenceReceipt({
    businessType: 'invoice',
    receiptSummary: {
      invoice_number: 'INV-001',
      invoice_date: '2026-02-31',
      buyer_name: '虚构示例企业',
      amount_cents: 1000.5,
      tax_cents: -1
    },
    receiptFileRefs: ['oss://receipt.pdf'],
    reviewStatus: 'uploaded'
  });
  assert.equal(invoice.error, EXECUTION_EVIDENCE_RECEIPT_ERROR.invalid);
  assert.deepEqual(invoice.fields.map((item) => item.field), ['invoice_date', 'amount_cents', 'tax_cents']);

  const filing = validateExecutionEvidenceReceipt({
    businessType: 'tax_filing',
    receiptSummary: {
      declaration_type: 'vat',
      period: '2026-13',
      acceptance_number: 'ACCEPT-001',
      declared_amount_cents: '100',
      payment_status: 'finished'
    },
    receiptFileRefs: ['oss://filing.pdf'],
    reviewStatus: 'uploaded'
  });
  assert.equal(filing.error, EXECUTION_EVIDENCE_RECEIPT_ERROR.invalid);
  assert.deepEqual(filing.fields.map((item) => item.field), ['period', 'declared_amount_cents', 'payment_status']);

  const bookkeeping = validateExecutionEvidenceReceipt({
    businessType: 'bookkeeping',
    receiptSummary: {
      period: '2026/06',
      voucher_count: 0,
      ledger_balanced: false,
      closing_record_ref: 'closing-001'
    },
    reviewStatus: 'uploaded'
  });
  assert.equal(bookkeeping.error, EXECUTION_EVIDENCE_RECEIPT_ERROR.invalid);
  assert.deepEqual(bookkeeping.fields.map((item) => item.field), ['period', 'voucher_count', 'ledger_balanced']);

  const verification = validateExecutionEvidenceReceipt({
    businessType: 'invoice_verification',
    receiptSummary: {
      invoice_number: 'INV-001',
      verification_time: 'not-a-time',
      verification_result: 'valid'
    },
    receiptFileRefs: ['oss://verification.pdf'],
    reviewStatus: 'uploaded'
  });
  assert.equal(verification.error, EXECUTION_EVIDENCE_RECEIPT_ERROR.invalid);
  assert.deepEqual(verification.fields.map((item) => item.field), ['verification_time']);
});

test('manual execution receipt drafts may be incomplete but cannot be submitted for review', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'execution-evidence-rules-'));
  const database = openFoundationDatabase(path.join(directory, 'rules.sqlite'));
  try {
    const repository = new StructuredStoreRepository(database);
    const store = createInitialStore();
    const timestamp = '2026-06-30T09:00:00.000Z';
    store.taxTasks.push({
      id: 'tax_task_manual_filing',
      organizationId: 'tenant_demo',
      enterpriseId: 'enterprise_demo',
      type: 'tax',
      title: '人工申报任务',
      summary: '等待上传申报回执',
      status: 'manual_executing',
      statusLabel: '人工办理中',
      source: 'tax_ai_orchestrator',
      sourceMessage: '客户申请增值税申报',
      createdBy: 'user_service',
      reviewedBy: null,
      reviewedAt: null,
      idempotencyKey: 'task:manual-filing',
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp
    });
    store.executionEvidenceRecords.push({
      id: 'execution_evidence_filing_draft',
      organizationId: 'tenant_demo',
      enterpriseId: 'enterprise_demo',
      taskId: 'tax_task_manual_filing',
      businessType: 'tax_filing',
      businessId: 'tax_task_manual_filing',
      executionMode: 'manual_external',
      externalSystem: '电子税务局',
      externalTaskId: '',
      businessResult: 'draft',
      legalEffect: false,
      receiptSummary: { period: '2026-06' },
      receiptFileRefs: [],
      operatorUserId: 'user_service',
      executedAt: null,
      reviewerUserId: null,
      reviewedAt: null,
      reviewStatus: 'draft',
      failureReason: '',
      idempotencyKey: 'execution-evidence:filing:draft',
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp
    });

    repository.saveStore(store, { expectedRevision: 0 });
    const reloaded = normalizeStore(repository.loadStore());
    assert.equal(reloaded.executionEvidenceRecords[0].reviewStatus, 'draft');

    reloaded.executionEvidenceRecords[0].reviewStatus = 'uploaded';
    assert.throws(() => {
      repository.saveStore(reloaded, { expectedRevision: reloaded._storageRevision });
    }, (error) => {
      assert.equal(error.code, EXECUTION_EVIDENCE_RECEIPT_ERROR.incomplete);
      assert.deepEqual(error.details.map((item) => item.field), [
        'declaration_type',
        'acceptance_number',
        'declared_amount_cents',
        'payment_status',
        'receipt_file_refs'
      ]);
      return true;
    });
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
