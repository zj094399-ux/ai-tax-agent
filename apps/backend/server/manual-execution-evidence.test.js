import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore, normalizeStore } from './logic.js';
import { openFoundationDatabase } from './db/connection.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';

test('manual execution evidence persists with tenant scope, receipt details and idempotency', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'execution-evidence-'));
  const database = openFoundationDatabase(path.join(directory, 'evidence.sqlite'));
  try {
    const repository = new StructuredStoreRepository(database);
    const store = createInitialStore();
    const timestamp = '2026-06-30T09:00:00.000Z';
    store.taxTasks.push({
      id: 'tax_task_manual_invoice',
      organizationId: 'tenant_demo',
      enterpriseId: 'enterprise_demo',
      type: 'invoice',
      title: '人工开票任务',
      summary: '上传外部系统办理回执后才能确认完成',
      status: 'manual_executing',
      statusLabel: '人工办理中',
      source: 'tax_ai_orchestrator',
      sourceMessage: '客户申请开具服务费发票',
      createdBy: 'user_service',
      reviewedBy: null,
      reviewedAt: null,
      idempotencyKey: 'task:manual-invoice',
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp
    });
    store.executionEvidenceRecords.push({
      id: 'execution_evidence_invoice_001',
      organizationId: 'tenant_demo',
      enterpriseId: 'enterprise_demo',
      taskId: 'tax_task_manual_invoice',
      businessType: 'invoice',
      businessId: 'tax_task_manual_invoice',
      executionMode: 'manual_external',
      externalSystem: '电子税务局',
      externalTaskId: 'external-invoice-001',
      businessResult: 'succeeded',
      legalEffect: true,
      receiptSummary: {
        invoice_number: 'INV-20260630-001',
        invoice_date: '2026-06-30',
        buyer_name: '虚构示例企业',
        amount_cents: 128000,
        tax_cents: 7245
      },
      receiptFileRefs: ['oss://receipts/invoice-001.pdf'],
      operatorUserId: 'user_service',
      executedAt: timestamp,
      reviewerUserId: null,
      reviewedAt: null,
      reviewStatus: 'uploaded',
      failureReason: '',
      idempotencyKey: 'execution-evidence:invoice:001',
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp
    });

    repository.saveStore(store, { expectedRevision: 0 });
    const reloaded = normalizeStore(repository.loadStore());
    assert.equal(reloaded.executionEvidenceRecords.length, 1);
    assert.deepEqual(reloaded.executionEvidenceRecords[0].receiptSummary, {
      invoice_number: 'INV-20260630-001',
      invoice_date: '2026-06-30',
      buyer_name: '虚构示例企业',
      amount_cents: 128000,
      tax_cents: 7245
    });
    assert.deepEqual(reloaded.executionEvidenceRecords[0].receiptFileRefs, ['oss://receipts/invoice-001.pdf']);
    assert.equal(reloaded.executionEvidenceRecords[0].legalEffect, true);
    assert.equal(reloaded.executionEvidenceRecords[0].reviewStatus, 'uploaded');

    assert.throws(() => {
      database.prepare(`
        INSERT INTO execution_evidence_records (
          id, organization_id, enterprise_id, task_id, business_type, business_id,
          execution_mode, external_system, external_task_id, business_result,
          legal_effect, receipt_summary, receipt_file_refs, operator_user_id,
          review_status, idempotency_key, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'execution_evidence_invoice_duplicate',
        'tenant_demo',
        'enterprise_demo',
        'tax_task_manual_invoice',
        'invoice',
        'tax_task_manual_invoice',
        'manual_external',
        '电子税务局',
        'external-invoice-duplicate',
        'succeeded',
        1,
        '{}',
        '[]',
        'user_service',
        'uploaded',
        'execution-evidence:invoice:001',
        timestamp,
        timestamp
      );
    }, /UNIQUE constraint failed/);
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
