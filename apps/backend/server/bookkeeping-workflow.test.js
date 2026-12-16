import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore, normalizeStore } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import { openFoundationDatabase } from './db/connection.js';
import { StructuredStoreRepository } from './repositories/structured-store-repository.js';
import {
  closeBookkeepingPeriod,
  createBookkeepingDocument,
  generateFinancialReports,
  getBookkeepingLedger,
  listBookkeepingForContext,
  processBookkeepingAttachment,
  reviewVoucherDraft,
  runBookkeepingOcr
} from './bookkeeping/workflow.js';

test('bookkeeping attachment OCR creates a scoped voucher draft for manual review', async () => {
  const fixture = createFixture();
  const result = await processBookkeepingAttachment(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    sessionId: fixture.store.sessions[0].id,
    attachment: {
      id: 'attachment_invoice_001',
      name: '供应商杭州服务费_金额1280.50_2026-06-10.pdf',
      mimeType: 'application/pdf'
    },
    documentType: 'invoice',
    extractedFields: {
      counterpartyName: '杭州虚构服务有限公司',
      amount: '1280.50',
      taxAmount: '76.83',
      invoiceDate: '2026-06-10'
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.document.status, 'voucher_generated');
  assert.equal(result.ocrResult.provider, 'local_deterministic_ocr_v1');
  assert.equal(result.voucherDraft.status, 'pending_review');
  assert.equal(result.voucherDraft.amountCents, 128050);
  assert.equal(result.voucherDraft.taxAmountCents, 7683);
  assert.equal(fixture.store.voucherDraftEvents[0].action, 'voucher:draft_generated');
  assert.ok(fixture.store.auditLogs.some((item) => item.action === 'bookkeeping:ocr_succeeded'));
});

test('bookkeeping OCR delegates to a provider and safely defers when external OCR is not configured', async () => {
  const fixture = createFixture();
  const created = createBookkeepingDocument(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    attachmentId: 'attachment_deferred_ocr',
    fileName: '待人工识别.pdf',
    mimeType: 'application/pdf'
  });
  const result = await runBookkeepingOcr(fixture.store, fixture.customerContext, {
    documentId: created.document.id
  }, {
    ocrProvider: {
      async recognize() {
        return {
          ok: false,
          status: 'needs_manual_review',
          provider: 'disabled',
          externalApiCalled: false,
          errorCode: 'OCR_PROVIDER_NOT_CONFIGURED'
        };
      }
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.document.status, 'ocr_pending_manual');
  assert.equal(result.ocrResult.status, 'needs_review');
  assert.equal(result.ocrResult.errorCode, 'OCR_PROVIDER_NOT_CONFIGURED');
  assert.equal(result.voucherDraft, null);
  const audit = fixture.store.auditLogs.find((item) => item.action === 'bookkeeping:ocr_deferred');
  assert.ok(audit);
  const handoff = JSON.parse(audit.detail).manualHandoff;
  assert.equal(handoff.operatorId, fixture.customerContext.actorUserId);
  assert.equal(handoff.reasonCode, 'OCR_PROVIDER_NOT_CONFIGURED');
  assert.equal(handoff.originalRequest.requestType, 'ocr');
  assert.equal(handoff.originalRequest.resourceId, created.document.id);
  assert.equal(handoff.finalStatus, 'pending_manual');
});

test('bookkeeping OCR loads the persisted attachment content for a real provider retry', async () => {
  const fixture = createFixture();
  fixture.store.chatAttachments = [{
    id: 'attachment_persisted_ocr',
    organizationId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    name: '增值税发票.jpg',
    mimeType: 'image/jpeg',
    storageKey: 'tenant_demo/enterprise_demo/attachment_persisted_ocr.jpg'
  }];
  const created = createBookkeepingDocument(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    attachmentId: 'attachment_persisted_ocr',
    fileName: '增值税发票.jpg',
    mimeType: 'image/jpeg'
  });
  let providerInput;
  const result = await runBookkeepingOcr(fixture.store, fixture.customerContext, {
    documentId: created.document.id
  }, {
    async attachmentContentResolver(attachment) {
      assert.equal(attachment.storageKey, 'tenant_demo/enterprise_demo/attachment_persisted_ocr.jpg');
      return { buffer: Buffer.from('persisted-invoice-content') };
    },
    ocrProvider: {
      async recognize(input) {
        providerInput = input;
        return {
          ok: true,
          status: 'needs_review',
          provider: 'tencent_cloud_ocr',
          externalApiCalled: true,
          confidenceBasisPoints: 0,
          extractedFields: { amountCents: 10000 }
        };
      }
    }
  });

  assert.equal(
    Buffer.from(providerInput.contentBase64, 'base64').toString(),
    'persisted-invoice-content'
  );
  assert.equal(result.ok, true);
  assert.equal(result.voucherDraft.status, 'pending_review');
  assert.equal(result.ocrResult.status, 'needs_review');
});

test('production never turns local OCR simulation into a voucher draft', async () => {
  const fixture = createFixture();
  const created = createBookkeepingDocument(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    attachmentId: 'attachment_simulation_ocr',
    fileName: '模拟识别_金额100.00.pdf',
    mimeType: 'application/pdf'
  });
  const result = await runBookkeepingOcr(fixture.store, fixture.customerContext, {
    documentId: created.document.id
  }, {
    env: { NODE_ENV: 'production' },
    ocrProvider: {
      async recognize() {
        return {
          ok: true,
          status: 'succeeded',
          provider: 'local_deterministic_ocr_v1',
          simulation: true,
          externalApiCalled: false,
          extractedFields: { amountCents: 10000 }
        };
      }
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.document.status, 'ocr_pending_manual');
  assert.equal(result.voucherDraft, null);
  assert.equal(result.ocrResult.simulation, true);
});

test('voucher draft review is manual, versioned and append-only', async () => {
  const fixture = createFixture();
  const created = await processBookkeepingAttachment(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    attachment: { id: 'attachment_bank_001', name: '银行流水_金额3000.00.png', mimeType: 'image/png' },
    documentType: 'bank',
    extractedFields: { amount: '3000.00', transactionDate: '2026-06-11' }
  });
  assert.throws(() => reviewVoucherDraft(fixture.store, fixture.customerContext, {
    voucherDraftId: created.voucherDraft.id,
    version: created.voucherDraft.version,
    decision: 'approve'
  }), /PERMISSION_DENIED/);
  const reviewed = reviewVoucherDraft(fixture.store, fixture.serviceContext, {
    voucherDraftId: created.voucherDraft.id,
    version: created.voucherDraft.version,
    decision: 'approve',
    patch: {
      debitAccount: '银行存款',
      creditAccount: '主营业务收入',
      summary: '根据银行流水确认收入'
    },
    comment: '仅生成凭证草稿，不自动正式入账'
  });
  assert.equal(reviewed.voucherDraft.status, 'approved');
  assert.equal(reviewed.voucherDraft.version, 2);
  assert.equal(reviewed.document.status, 'reviewed');
  assert.ok(fixture.store.voucherDraftEvents.some((item) => item.action === 'voucher:approved'));
  assert.ok(fixture.store.auditLogs.some((item) => item.action === 'bookkeeping:voucher_approved'));
});

test('bookkeeping OCR and voucher data stay isolated by trusted enterprise scope', async () => {
  const fixture = createFixture();
  fixture.store.enterprises.push({
    id: 'enterprise_other',
    organizationId: 'tenant_demo',
    name: '虚构其他企业',
    taxpayerIdentifier: '91330000FICTION099',
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  const created = await processBookkeepingAttachment(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    attachment: { id: 'attachment_receipt_001', name: '费用回单_金额88.00.jpg', mimeType: 'image/jpeg' },
    documentType: 'receipt',
    extractedFields: { amount: '88.00' }
  });
  assert.throws(() => createBookkeepingDocument(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_other',
    attachmentId: 'attachment_cross',
    fileName: '跨企业资料.pdf',
    mimeType: 'application/pdf'
  }), /ENTERPRISE_NOT_FOUND/);
  await assert.rejects(() => runBookkeepingOcr(fixture.store, {
    ...fixture.customerContext,
    allowedEnterpriseIds: ['enterprise_other'],
    enterpriseId: 'enterprise_other'
  }, {
    documentId: created.document.id
  }), /BOOKKEEPING_DOCUMENT_NOT_FOUND/);
  const visible = listBookkeepingForContext(fixture.store, fixture.customerContext);
  assert.equal(visible.documents.length, 1);
  assert.equal(visible.voucherDrafts.length, 1);
});

test('posted vouchers flow into ledger, reports and period close checks', async () => {
  const fixture = createFixture();
  const created = await processBookkeepingAttachment(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    attachment: { id: 'attachment_close_001', name: '办公用品_金额1000.00.pdf', mimeType: 'application/pdf' },
    documentType: 'invoice',
    extractedFields: {
      amount: '1000.00',
      taxAmount: '60.00',
      invoiceDate: '2026-06-13'
    }
  });
  const blocked = closeBookkeepingPeriod(fixture.store, fixture.serviceContext, {
    enterpriseId: 'enterprise_demo',
    period: '2026-06'
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.checks.find((item) => item.code === 'voucher_posted').status, 'block');

  reviewVoucherDraft(fixture.store, fixture.serviceContext, {
    voucherDraftId: created.voucherDraft.id,
    version: created.voucherDraft.version,
    decision: 'approve',
    patch: {
      summary: '根据进项票据确认办公费用',
      debitAccount: '管理费用-办公费',
      creditAccount: '银行存款'
    },
    comment: '人工复核通过'
  });
  const ledger = getBookkeepingLedger(fixture.store, fixture.serviceContext, {
    enterpriseId: 'enterprise_demo',
    period: '2026-06'
  });
  assert.equal(ledger.balanced, true);
  assert.equal(ledger.totalDebitCents, 106000);
  assert.equal(ledger.totalCreditCents, 106000);
  assert.equal(ledger.balances.find((item) => item.account === '管理费用-办公费').debitCents, 100000);
  assert.equal(ledger.balances.find((item) => item.account === '应交税费/待认证进项税额').debitCents, 6000);

  const reports = generateFinancialReports(fixture.store, fixture.serviceContext, {
    enterpriseId: 'enterprise_demo',
    period: '2026-06'
  });
  assert.equal(reports.incomeStatement.find((item) => item.item === '减:营业成本及费用').amountCents, 100000);
  const closed = closeBookkeepingPeriod(fixture.store, fixture.serviceContext, {
    enterpriseId: 'enterprise_demo',
    period: '2026-06'
  });
  assert.equal(closed.ok, true);
  assert.equal(closed.status, 'closed');
  assert.equal(fixture.store.bookkeepingPeriodClosings.length, 1);
  assert.ok(fixture.store.auditLogs.some((item) => item.action === 'bookkeeping:period_closed'));
});

test('bookkeeping OCR, voucher drafts and period closing persist through structured SQLite reload', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bookkeeping-store-'));
  const database = openFoundationDatabase(path.join(directory, 'bookkeeping.sqlite'));
  try {
    const repository = new StructuredStoreRepository(database);
    const fixture = createFixture();
    const created = await processBookkeepingAttachment(fixture.store, fixture.customerContext, {
      enterpriseId: 'enterprise_demo',
      attachment: { id: 'attachment_persist_001', name: '工资表_金额1000.00.pdf', mimeType: 'application/pdf' },
      documentType: 'payroll',
      extractedFields: { amount: '1000.00', transactionDate: '2026-06-12' }
    });
    reviewVoucherDraft(fixture.store, fixture.serviceContext, {
      voucherDraftId: created.voucherDraft.id,
      version: created.voucherDraft.version,
      decision: 'approve',
      comment: '测试持久化',
      patch: { occurredAt: '2026-06-12' }
    });
    closeBookkeepingPeriod(fixture.store, fixture.serviceContext, {
      enterpriseId: 'enterprise_demo',
      period: '2026-06'
    });
    repository.saveStore(fixture.store, { expectedRevision: 0 });
    const reloaded = normalizeStore(repository.loadStore());
    assert.equal(reloaded.bookkeepingDocuments.length, 1);
    assert.equal(reloaded.bookkeepingOcrResults.length, 1);
    assert.equal(reloaded.voucherDrafts[0].status, 'approved');
    assert.equal(reloaded.voucherDraftEvents.length, 2);
    assert.equal(reloaded.bookkeepingPeriodClosings[0].period, '2026-06');
    assert.equal(reloaded.bookkeepingPeriodClosings[0].checks.length, 4);
  } finally {
    database.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

function createFixture() {
  const store = createInitialStore();
  const customer = store.users.find((item) => item.id === 'user_customer_yunfan');
  const service = store.users.find((item) => item.id === 'user_service');
  return {
    store,
    customerContext: contextFor(store, customer),
    serviceContext: contextFor(store, service)
  };
}

function contextFor(store, actor) {
  const context = buildTrustedAccessContext(store, actor, store.sessions[0].id);
  return {
    ...context,
    enterpriseId: store.sessions[0].enterpriseId,
    requestId: `bookkeeping-${actor.id}`,
    ipAddress: '127.0.0.1',
    userAgent: 'node-test'
  };
}
