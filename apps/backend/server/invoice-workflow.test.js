import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInitialStore, publicStoreForUser } from './logic.js';
import { buildTrustedAccessContext } from './security/access-context.js';
import {
  createInvoiceWorkflowDraft,
  executeInvoiceSimulation,
  prepareInvoiceExecutionRetry,
  requestCustomerConfirmation,
  returnInvoiceForSupplement,
  reviewInvoiceSupplementAttachment,
  reviewInvoice,
  submitConfirmedInvoice,
  supplementInvoice,
  updateInvoiceWorkflowDraft
} from './invoices/workflow.js';
import { recordInvoiceSupplementAttachment } from './attachments/business-context.js';
import { createStoreStorage } from './storage.js';

test('invoice workflow completes a controlled simulated issuance', () => {
  const fixture = createFixture();
  const draft = createCompleteDraft(fixture);
  const confirmation = requestCustomerConfirmation(fixture.store, fixture.customerContext, {
    invoiceId: draft.id,
    version: draft.version
  });
  const submitted = submitConfirmedInvoice(fixture.store, fixture.customerContext, {
    invoiceId: draft.id,
    version: confirmation.invoice.version
  });
  const supplemented = supplementInvoice(fixture.store, fixture.serviceContext, {
    invoiceId: draft.id,
    version: submitted.invoice.version,
    sellerName: '虚构销售方企业',
    sellerTaxId: '91330000FICTION002'
  });
  const reviewed = reviewInvoice(fixture.store, fixture.serviceContext, {
    invoiceId: draft.id,
    version: supplemented.invoice.version,
    approvalVersion: submitted.approval.version,
    decision: 'approve',
    comment: '虚构审核通过'
  });
  const executed = executeInvoiceSimulation(fixture.store, fixture.serviceContext, {
    invoiceId: draft.id,
    executionIdempotencyKey: 'execute-fictional-invoice-001'
  });

  assert.equal(reviewed.invoice.status, 'completed');
  assert.equal(executed.invoice.status, 'completed');
  assert.equal(executed.approval.currentState, 'succeeded');
  assert.equal(executed.attempt.status, 'succeeded');
  assert.equal(executed.attempt.externalApiCalled, false);
  assert.equal(executed.attempt.outputSummary.legalEffect, false);
  assert.match(executed.invoice.resultSummary, /未生成正式发票/);
});

test('invoice amount and tax use integer minor units with deterministic rounding', () => {
  const fixture = createFixture();
  const draft = createInvoiceWorkflowDraft(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    idempotencyKey: 'invoice-money-rounding',
    title: '虚构购买方企业',
    taxId: '91330000FICTION001',
    buyerName: '虚构购买方企业',
    buyerTaxId: '91330000FICTION001',
    sellerName: '虚构销售方企业',
    sellerTaxId: '91330000FICTION002',
    email: 'fictional@example.invalid',
    items: [{
      itemName: '虚构技术服务',
      quantityMilli: 3000,
      unitPriceCents: 333,
      amountCents: 999,
      taxRateBasisPoints: 600
    }]
  }).invoice;
  assert.equal(draft.totalAmountCents, 999);
  assert.equal(draft.totalTaxCents, 60);
  assert.equal(draft.amount, 9.99);
});

test('same invoice idempotency key returns the original draft', () => {
  const fixture = createFixture();
  const first = createCompleteDraft(fixture);
  const duplicate = createInvoiceWorkflowDraft(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    idempotencyKey: first.idempotencyKey
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.invoice.id, first.id);
  assert.equal(fixture.store.invoices.length, 1);
});

test('customer cannot edit an invoice after submission', () => {
  const fixture = createFixture();
  const { invoice } = submitFixture(fixture);
  assert.throws(() => updateInvoiceWorkflowDraft(fixture.store, fixture.customerContext, {
    invoiceId: invoice.id,
    version: invoice.version,
    title: '篡改后的抬头'
  }), /INVOICE_NOT_EDITABLE/);
});

test('requester with confirmation permission can confirm their own high-risk invoice', () => {
  const fixture = createFixture();
  fixture.customer.roles.push('reviewer');
  delete fixture.customer.permissions;
  fixture.customerContext = buildTrustedAccessContext(fixture.store, fixture.customer);
  const { invoice, approval } = submitFixture(fixture);
  const reviewed = reviewInvoice(fixture.store, fixture.customerContext, {
    invoiceId: invoice.id,
    version: invoice.version,
    approvalVersion: approval.version,
    decision: 'approve'
  });
  assert.equal(reviewed.invoice.status, 'approved');
  assert.equal(reviewed.approval.reviewedBy, fixture.customer.id);
});

test('organization administrator cannot execute before independent approval', () => {
  const fixture = createFixture();
  const { invoice } = submitFixture(fixture);
  assert.throws(() => executeInvoiceSimulation(fixture.store, fixture.adminContext, {
    invoiceId: invoice.id
  }), /INVOICE_NOT_APPROVED/);
});

test('enterprise user cannot review an invoice by forging roles', () => {
  const fixture = createFixture();
  const { invoice, approval } = submitFixture(fixture);
  const forgedContext = {
    ...fixture.customerContext,
    roles: ['organization_admin'],
    permissions: fixture.customerContext.permissions
  };
  assert.throws(() => reviewInvoice(fixture.store, forgedContext, {
    invoiceId: invoice.id,
    version: invoice.version,
    approvalVersion: approval.version,
    decision: 'approve'
  }), /PERMISSION_DENIED/);
});

test('cross-enterprise invoice creation and access are rejected without disclosure', () => {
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
  assert.throws(() => createInvoiceWorkflowDraft(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_other',
    idempotencyKey: 'cross-enterprise-attempt'
  }), /INVOICE_NOT_FOUND/);
});

test('invoice optimistic version conflict rejects stale updates', () => {
  const fixture = createFixture();
  const draft = createCompleteDraft(fixture);
  updateInvoiceWorkflowDraft(fixture.store, fixture.customerContext, {
    invoiceId: draft.id,
    version: draft.version,
    email: 'updated@example.invalid'
  });
  assert.throws(() => updateInvoiceWorkflowDraft(fixture.store, fixture.customerContext, {
    invoiceId: draft.id,
    version: 1,
    email: 'stale@example.invalid'
  }), /INVOICE_VERSION_CONFLICT/);
});

test('duplicate successful execution is blocked', () => {
  const fixture = createFixture();
  const invoice = approveFixture(fixture);
  executeInvoiceSimulation(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    executionIdempotencyKey: 'successful-execution'
  });
  assert.throws(() => executeInvoiceSimulation(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    executionIdempotencyKey: 'successful-execution'
  }), /INVOICE_NOT_APPROVED/);
});

test('execution interruption is append-only and can resume after restart state reload', async () => {
  const fixture = createFixture();
  const invoice = approveFixture(fixture);
  const interrupted = executeInvoiceSimulation(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    executionIdempotencyKey: 'interrupted-execution',
    simulateInterruption: true
  });
  assert.equal(interrupted.attempt.status, 'interrupted');
  assert.equal(interrupted.invoice.status, 'approved');

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'invoice-restart-'));
  const previousPath = process.env.SQLITE_DATABASE_PATH;
  process.env.SQLITE_DATABASE_PATH = path.join(tempDir, 'restart.sqlite');
  let storage = createStoreStorage({ dataDir: tempDir });
  try {
    await storage.write(fixture.store);
    storage.close();
    storage = createStoreStorage({ dataDir: tempDir });
    const reloaded = await storage.read();
    const reloadedService = reloaded.users.find((user) => user.id === 'user_service');
    const resumed = executeInvoiceSimulation(
      reloaded,
      buildTrustedAccessContext(reloaded, reloadedService),
      {
        invoiceId: invoice.id,
        executionIdempotencyKey: 'resumed-execution'
      }
    );
    assert.equal(resumed.invoice.status, 'completed');
    assert.deepEqual(
      reloaded.approvalExecutionAttempts.map((attempt) => attempt.status),
      ['interrupted', 'succeeded']
    );
  } finally {
    storage.close();
    if (previousPath === undefined) delete process.env.SQLITE_DATABASE_PATH;
    else process.env.SQLITE_DATABASE_PATH = previousPath;
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('failed simulation requires a new approval and preserves the failed attempt', () => {
  const fixture = createFixture();
  const invoice = approveFixture(fixture);
  const failed = executeInvoiceSimulation(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    executionIdempotencyKey: 'failed-execution',
    simulateFailure: true
  });
  assert.equal(failed.invoice.status, 'failed');
  assert.equal(failed.attempt.status, 'failed');
  const priorApprovalId = failed.approval.id;

  const retry = prepareInvoiceExecutionRetry(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id
  });
  assert.notEqual(retry.approval.id, priorApprovalId);
  assert.equal(retry.approval.currentState, 'pending_review');
  assert.equal(fixture.store.approvalExecutionAttempts[0].status, 'failed');

  const approvedRetry = reviewInvoice(fixture.store, fixture.adminContext, {
    invoiceId: invoice.id,
    version: retry.invoice.version,
    approvalVersion: retry.approval.version,
    decision: 'approve'
  });
  const succeeded = executeInvoiceSimulation(fixture.store, fixture.adminContext, {
    invoiceId: invoice.id,
    executionIdempotencyKey: 'retry-success'
  });
  assert.equal(approvedRetry.approval.currentState, 'succeeded');
  assert.equal(succeeded.invoice.status, 'completed');
  assert.deepEqual(
    fixture.store.approvalExecutionAttempts.map((attempt) => attempt.status),
    ['failed', 'succeeded']
  );
});

test('invoice transitions append audit and linked ticket events', () => {
  const fixture = createFixture();
  fixture.store.tickets.push({
    id: 'ticket_invoice_fixture',
    organizationId: 'tenant_demo',
    tenantId: 'tenant_demo',
    enterpriseId: 'enterprise_demo',
    sessionId: fixture.store.sessions[0].id,
    customerUserId: fixture.customer.id,
    createdBy: fixture.customer.id,
    invoiceId: 'pending',
    type: 'invoice',
    status: 'open',
    reason: '虚构开票工单',
    version: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  const draft = createCompleteDraft(fixture);
  fixture.store.tickets[0].invoiceId = draft.id;
  requestCustomerConfirmation(fixture.store, fixture.customerContext, {
    invoiceId: draft.id,
    version: draft.version
  });
  assert.ok(fixture.store.auditLogs.some((log) => log.action === 'invoice:confirmation_requested'));
  assert.ok(fixture.store.ticketEvents.some((event) => event.eventType === 'invoice_confirmation_requested'));
});

test('finance operator reviews each invoice supplement attachment with audit evidence', () => {
  const fixture = createFixture();
  const { invoice } = createSupplementFixture(fixture, [
    { id: 'attachment_bank_statement', name: '6月银行回单.pdf' },
    { id: 'attachment_sales_invoice', name: '销项发票清单.pdf' }
  ]);

  const accepted = reviewInvoiceSupplementAttachment(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    invoiceVersion: invoice.version,
    attachmentId: 'attachment_bank_statement',
    reviewVersion: 1,
    decision: 'accept'
  });
  assert.equal(accepted.review.status, 'accepted');
  assert.equal(accepted.review.reviewedBy, fixture.service.id);
  assert.equal(accepted.review.version, 2);
  assert.equal(accepted.invoice.version, invoice.version);

  const rejected = reviewInvoiceSupplementAttachment(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    invoiceVersion: accepted.invoice.version,
    attachmentId: 'attachment_sales_invoice',
    reviewVersion: 1,
    decision: 'reject',
    reason: '清单缺少发票号码，请重新导出完整文件'
  });
  assert.equal(rejected.review.status, 'rejected');
  assert.equal(rejected.review.reason, '清单缺少发票号码，请重新导出完整文件');
  assert.ok(rejected.review.reviewedAt);
  assert.equal(
    fixture.store.auditLogs.some((log) => (
      log.action === 'invoice:supplement_attachment_rejected'
      && log.resourceId === invoice.id
      && String(log.detail).includes('attachment_sales_invoice')
      && String(log.detail).includes('销项发票清单.pdf')
      && String(log.detail).includes('清单缺少发票号码，请重新导出完整文件')
    )),
    true
  );
  const customerInvoice = publicStoreForUser(fixture.store, fixture.customer.id)
    .invoices.find((item) => item.id === invoice.id);
  assert.equal(
    customerInvoice.supplementAttachmentReviews.attachment_sales_invoice.status,
    'rejected'
  );
  assert.equal(
    'reviewedBy' in customerInvoice.supplementAttachmentReviews.attachment_sales_invoice,
    false
  );
});

test('invoice supplement attachment rejection requires a reason', () => {
  const fixture = createFixture();
  const { invoice } = createSupplementFixture(fixture, [
    { id: 'attachment_missing_reason', name: '开票资料.pdf' }
  ]);
  assert.throws(() => reviewInvoiceSupplementAttachment(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    invoiceVersion: invoice.version,
    attachmentId: 'attachment_missing_reason',
    reviewVersion: 1,
    decision: 'reject',
    reason: ' '
  }), /INVOICE_SUPPLEMENT_REJECTION_REASON_REQUIRED/);
});

test('customer and cross-enterprise actors cannot review invoice supplement attachments', () => {
  const fixture = createFixture();
  const { invoice } = createSupplementFixture(fixture, [
    { id: 'attachment_scoped', name: '开票资料.pdf' }
  ]);
  assert.throws(() => reviewInvoiceSupplementAttachment(fixture.store, fixture.customerContext, {
    invoiceId: invoice.id,
    invoiceVersion: invoice.version,
    attachmentId: 'attachment_scoped',
    reviewVersion: 1,
    decision: 'accept'
  }), /PERMISSION_DENIED/);

  fixture.store.enterprises.push({
    id: 'enterprise_other',
    organizationId: 'tenant_demo',
    name: '其他企业',
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });
  const crossEnterpriseService = {
    ...fixture.serviceContext,
    allowedEnterpriseIds: ['enterprise_other']
  };
  assert.throws(() => reviewInvoiceSupplementAttachment(fixture.store, crossEnterpriseService, {
    invoiceId: invoice.id,
    invoiceVersion: invoice.version,
    attachmentId: 'attachment_scoped',
    reviewVersion: 1,
    decision: 'accept'
  }), /INVOICE_NOT_FOUND/);
});

test('stale invoice or attachment review versions cannot overwrite a newer conclusion', () => {
  const fixture = createFixture();
  const { invoice } = createSupplementFixture(fixture, [
    { id: 'attachment_versioned', name: '开票资料.pdf' }
  ]);
  const originalInvoiceVersion = invoice.version;
  const accepted = reviewInvoiceSupplementAttachment(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    invoiceVersion: originalInvoiceVersion,
    attachmentId: 'attachment_versioned',
    reviewVersion: 1,
    decision: 'accept'
  });
  assert.throws(() => reviewInvoiceSupplementAttachment(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    invoiceVersion: originalInvoiceVersion,
    attachmentId: 'attachment_versioned',
    reviewVersion: 2,
    decision: 'reject',
    reason: '使用了旧的开票版本'
  }), /INVOICE_VERSION_CONFLICT/);
  assert.throws(() => reviewInvoiceSupplementAttachment(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    invoiceVersion: accepted.invoice.version,
    attachmentId: 'attachment_versioned',
    reviewVersion: 1,
    decision: 'reject',
    reason: '使用了旧的附件核对版本'
  }), /INVOICE_SUPPLEMENT_REVIEW_VERSION_CONFLICT/);
});

test('invoice supplement cannot return to review until every attachment is accepted', () => {
  const fixture = createFixture();
  const { invoice } = createSupplementFixture(fixture, [
    { id: 'attachment_first', name: '银行回单.pdf' },
    { id: 'attachment_second', name: '销项发票清单.pdf' }
  ]);
  const first = reviewInvoiceSupplementAttachment(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    invoiceVersion: invoice.version,
    attachmentId: 'attachment_first',
    reviewVersion: 1,
    decision: 'accept'
  });
  assert.throws(() => supplementInvoice(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    version: first.invoice.version
  }), /INVOICE_SUPPLEMENT_ATTACHMENTS_UNREVIEWED/);

  const second = reviewInvoiceSupplementAttachment(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    invoiceVersion: first.invoice.version,
    attachmentId: 'attachment_second',
    reviewVersion: 1,
    decision: 'accept'
  });
  const supplemented = supplementInvoice(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    version: second.invoice.version
  });
  assert.equal(supplemented.invoice.status, 'under_review');
  assert.equal(supplemented.invoice.failureReason, null);
});

test('customer replacement supersedes one rejected supplement attachment without losing audit history', () => {
  const fixture = createFixture();
  const { invoice } = createSupplementFixture(fixture, [
    { id: 'attachment_rejected_original', name: '不完整销项发票清单.pdf' }
  ]);
  const rejected = reviewInvoiceSupplementAttachment(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    invoiceVersion: invoice.version,
    attachmentId: 'attachment_rejected_original',
    reviewVersion: 1,
    decision: 'reject',
    reason: '缺少发票号码，请补传完整清单'
  });
  const session = fixture.store.sessions.find((item) => item.id === invoice.sessionId);
  const replacement = recordInvoiceSupplementAttachment(fixture.store, fixture.customerContext, {
    session,
    invoice: rejected.invoice,
    replacesAttachmentId: 'attachment_rejected_original',
    attachment: {
      id: 'attachment_replacement',
      name: '完整销项发票清单.pdf',
      mimeType: 'application/pdf',
      size: 256,
      createdAt: new Date().toISOString()
    }
  });

  assert.equal(replacement.attachment.replacesAttachmentId, 'attachment_rejected_original');
  assert.equal(replacement.attachment.reviewStatus, 'pending');
  assert.equal(replacement.invoice.version, rejected.invoice.version);
  assert.match(replacement.response, /替代资料已收到/);
  assert.equal(
    fixture.store.auditLogs.some((log) => (
      log.action === 'invoice:supplement_attachment_replaced'
      && String(log.detail).includes('attachment_rejected_original')
      && String(log.detail).includes('attachment_replacement')
      && String(log.detail).includes('不完整销项发票清单.pdf')
      && String(log.detail).includes('完整销项发票清单.pdf')
    )),
    true
  );

  assert.throws(() => reviewInvoiceSupplementAttachment(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    invoiceVersion: replacement.invoice.version,
    attachmentId: 'attachment_rejected_original',
    reviewVersion: 2,
    decision: 'accept'
  }), /INVOICE_SUPPLEMENT_ATTACHMENT_NOT_FOUND/);

  const accepted = reviewInvoiceSupplementAttachment(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    invoiceVersion: replacement.invoice.version,
    attachmentId: 'attachment_replacement',
    reviewVersion: 1,
    decision: 'accept'
  });
  const supplemented = supplementInvoice(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    version: accepted.invoice.version
  });
  assert.equal(supplemented.invoice.status, 'under_review');
  assert.equal(
    rejected.invoice.supplementAttachmentReviews.attachment_rejected_original.status,
    'rejected'
  );
});

test('customer cannot replace a pending, accepted, unknown or already superseded supplement attachment', () => {
  const fixture = createFixture();
  const { invoice } = createSupplementFixture(fixture, [
    { id: 'attachment_pending_target', name: '待核对资料.pdf' },
    { id: 'attachment_rejected_target', name: '退回资料.pdf' }
  ]);
  const session = fixture.store.sessions.find((item) => item.id === invoice.sessionId);

  assert.throws(() => recordInvoiceSupplementAttachment(fixture.store, fixture.customerContext, {
    session,
    invoice,
    replacesAttachmentId: 'attachment_pending_target',
    attachment: { id: 'replacement_for_pending', name: '替代文件.pdf' }
  }), /INVOICE_SUPPLEMENT_REPLACEMENT_NOT_ALLOWED/);
  assert.throws(() => recordInvoiceSupplementAttachment(fixture.store, fixture.customerContext, {
    session,
    invoice,
    replacesAttachmentId: 'attachment_unknown',
    attachment: { id: 'replacement_for_unknown', name: '替代文件.pdf' }
  }), /INVOICE_SUPPLEMENT_ATTACHMENT_NOT_FOUND/);

  const rejected = reviewInvoiceSupplementAttachment(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    invoiceVersion: invoice.version,
    attachmentId: 'attachment_rejected_target',
    reviewVersion: 1,
    decision: 'reject',
    reason: '内容不完整'
  });
  recordInvoiceSupplementAttachment(fixture.store, fixture.customerContext, {
    session,
    invoice: rejected.invoice,
    replacesAttachmentId: 'attachment_rejected_target',
    attachment: { id: 'first_replacement', name: '第一次补传.pdf' }
  });
  assert.throws(() => recordInvoiceSupplementAttachment(fixture.store, fixture.customerContext, {
    session,
    invoice: rejected.invoice,
    replacesAttachmentId: 'attachment_rejected_target',
    attachment: { id: 'second_replacement', name: '第二次补传.pdf' }
  }), /INVOICE_SUPPLEMENT_ATTACHMENT_NOT_FOUND/);
});

function createFixture() {
  const store = createInitialStore();
  const customer = store.users.find((user) => user.role === 'customer');
  const service = store.users.find((user) => user.role === 'service');
  const admin = store.users.find((user) => user.role === 'admin');
  customer.permissions = [];
  service.permissions = [];
  admin.permissions = [];
  return {
    store,
    customer,
    service,
    admin,
    customerContext: buildTrustedAccessContext(store, customer),
    serviceContext: buildTrustedAccessContext(store, service),
    adminContext: buildTrustedAccessContext(store, admin)
  };
}

function createSupplementFixture(fixture, attachments) {
  const submitted = submitFixture(fixture);
  const returned = returnInvoiceForSupplement(fixture.store, fixture.serviceContext, {
    invoiceId: submitted.invoice.id,
    version: submitted.invoice.version,
    comment: '请补充并逐份核对开票资料'
  });
  const session = fixture.store.sessions.find((item) => item.id === returned.invoice.sessionId);
  const createdAt = new Date(Date.now() + 1000).toISOString();
  for (const attachment of attachments) {
    session.messages.push({
      id: `message_${attachment.id}`,
      role: 'user',
      content: `补充开票资料：${attachment.name}`,
      createdAt,
      attachment: {
        ...attachment,
        mimeType: 'application/pdf',
        size: 128,
        invoiceId: returned.invoice.id,
        supplementCycle: returned.invoice.supplementCycle,
        reviewStatus: 'pending',
        reviewVersion: 1,
        createdAt
      }
    });
  }
  return returned;
}

function createCompleteDraft(fixture) {
  return createInvoiceWorkflowDraft(fixture.store, fixture.customerContext, {
    enterpriseId: 'enterprise_demo',
    sessionId: fixture.store.sessions[0].id,
    idempotencyKey: `invoice-${fixture.store.invoices.length + 1}`,
    title: '虚构购买方企业',
    taxId: '91330000FICTION001',
    buyerName: '虚构购买方企业',
    buyerTaxId: '91330000FICTION001',
    sellerName: '虚构销售方企业',
    sellerTaxId: '91330000FICTION002',
    email: 'fictional@example.invalid',
    items: [{
      itemName: '虚构技术服务',
      quantityMilli: 1000,
      unitPriceCents: 10000,
      amountCents: 10000,
      taxRateBasisPoints: 600
    }]
  }).invoice;
}

function submitFixture(fixture) {
  const invoice = createCompleteDraft(fixture);
  requestCustomerConfirmation(fixture.store, fixture.customerContext, {
    invoiceId: invoice.id,
    version: invoice.version
  });
  const submitted = submitConfirmedInvoice(fixture.store, fixture.customerContext, {
    invoiceId: invoice.id,
    version: invoice.version
  });
  return { invoice: submitted.invoice, approval: submitted.approval };
}

function approveFixture(fixture) {
  const { invoice, approval } = submitFixture(fixture);
  supplementInvoice(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    version: invoice.version
  });
  reviewInvoice(fixture.store, fixture.serviceContext, {
    invoiceId: invoice.id,
    version: invoice.version,
    approvalVersion: approval.version,
    decision: 'approve'
  });
  return invoice;
}
