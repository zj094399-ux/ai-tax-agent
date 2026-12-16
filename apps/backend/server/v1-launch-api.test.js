import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';

const passwords = {
  customer: 'CustomerV1Launch!',
  service: 'ServiceV1Launch!',
  admin: 'AdminV1Launch!'
};

test('1.0 HTTP exposes Dev OS controls and blocks legacy onboarding mutation for T80 tasks', async () => {
  const fixture = await startServer();
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const admin = await login(fixture.baseUrl, 'admin');
    const initial = await bootstrap(fixture.baseUrl, customer.token);
    const sessionId = initial.sessions[0].id;
    await chat(fixture.baseUrl, customer.token, sessionId, '杭州云帆科技有限公司');
    await chat(fixture.baseUrl, customer.token, sessionId, '小规模，主要业务是服务，目前已有代账公司');
    const generated = await bootstrap(fixture.baseUrl, service.token);
    const protectedT80Task = generated.taxTasks.find((task) => task.t80Execution);
    if (protectedT80Task) {
      const beforeTask = structuredClone(protectedT80Task);
      const blocked = await requestRaw(
        fixture.baseUrl,
        '/api/onboarding/tasks/review',
        {
          token: service.token,
          body: { taskId: protectedT80Task.id, action: 'confirm' }
        }
      );
      assert.equal(blocked.response.status, 409);
      assert.equal(
        blocked.body.error,
        'T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED'
      );
      const afterBlocked = await bootstrap(fixture.baseUrl, service.token);
      assert.deepEqual(
        afterBlocked.taxTasks.find((task) => task.id === protectedT80Task.id),
        beforeTask
      );
      const agents = await request(fixture.baseUrl, '/api/agents/list', {
        token: admin.token,
        body: {}
      });
      assert.equal(agents.body.agents.length, 8);
      assert.equal(agents.body.businessCapabilities.length, 9);
      const disabled = await request(fixture.baseUrl, '/api/agents/update', {
        token: admin.token,
        body: { agentId: 'risk-agent', enabled: false, permission: 'manual_review' }
      });
      assert.equal(disabled.body.agent.enabled, false);
      return;
    }
    for (const task of generated.taxTasks) {
      await request(fixture.baseUrl, '/api/onboarding/tasks/review', {
        token: service.token,
        body: { taskId: task.id, action: 'confirm' }
      });
    }

    const routed = await chat(fixture.baseUrl, customer.token, sessionId, '帮我开票');
    const structured = JSON.parse(routed.response);
    assert.equal(structured['任务类型'], '开票任务');
    assert.equal(Array.isArray(structured['风险提示']), true);
    assert.equal(structured['下一步操作'], '提交审批');
    const serviceAfterRouting = await bootstrap(fixture.baseUrl, service.token);
    const routedTask = serviceAfterRouting.taxTasks.find((task) => task.id === routed.taskId);
    assert.equal(routedTask.type, 'invoice');
    await request(fixture.baseUrl, '/api/onboarding/tasks/review', {
      token: service.token,
      body: {
        taskId: routed.taskId,
        action: 'save',
        summary: '运营已核对资料'
      }
    });
    const completed = await request(fixture.baseUrl, '/api/onboarding/tasks/review', {
      token: service.token,
      body: {
        taskId: routed.taskId,
        action: 'confirm',
        summary: '运营审核完成'
      }
    });
    assert.equal(completed.body.task.status, 'approved_pending_manual_execution');
    const customerStore = await bootstrap(fixture.baseUrl, customer.token);
    const writeback = customerStore.sessions[0].messages.find((message) => message.taskResultId === routed.taskId);
    assert.match(writeback.content, /【任务处理结果】/);

    const agents = await request(fixture.baseUrl, '/api/agents/list', {
      token: admin.token,
      body: {}
    });
    assert.equal(agents.body.agents.length, 8);
    assert.equal(agents.body.businessCapabilities.length, 9);
    assert.equal(agents.body.businessCapabilities.some(
      (capability) => capability.id === 'material_management'
        && capability.linkedAgentIds.length === 0
        && capability.aiEnabled === false
    ), true);
    assert.equal(agents.body.invocations.some((item) => item.agentId === 'invoice-agent'), true);
    const disabled = await request(fixture.baseUrl, '/api/agents/update', {
      token: admin.token,
      body: { agentId: 'risk-agent', enabled: false, permission: 'manual_review' }
    });
    assert.equal(disabled.body.agent.enabled, false);

    const attachment = await request(fixture.baseUrl, '/api/chat/attachments', {
      token: customer.token,
      body: {
        sessionId,
        name: 'invoice.png',
        mimeType: 'image/png',
        contentBase64: Buffer.concat([
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
          Buffer.from('http-test')
        ]).toString('base64')
      }
    });
    assert.equal(attachment.body.attachment.ocrStatus, 'needs_review');
    assert.equal(attachment.body.bookkeeping, undefined);
    assert.equal(Boolean(attachment.body.taskId), true);
    assert.equal(attachment.body.businessObject.type, 'bookkeeping');
  } finally {
    await fixture.stop();
  }
});

test('customer attachment creates a trusted chat session and persists the server attachment id', async () => {
  const fixture = await startServer();
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const before = await bootstrap(fixture.baseUrl, customer.token);
    const attachment = await request(fixture.baseUrl, '/api/chat/attachments', {
      token: customer.token,
      body: {
        name: 'bank-flow.png',
        mimeType: 'image/png',
        contentBase64: Buffer.concat([
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
          Buffer.from('trusted-session-test')
        ]).toString('base64')
      }
    });
    assert.equal(attachment.response.status, 200);
    assert.match(attachment.body.attachment.id, /^attachment_/);
    assert.match(attachment.body.sessionId, /^session_/);

    const secondAttachment = await request(fixture.baseUrl, '/api/chat/attachments', {
      token: customer.token,
      body: {
        sessionId: attachment.body.sessionId,
        name: 'receipt.png',
        mimeType: 'image/png',
        contentBase64: Buffer.concat([
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
          Buffer.from('same-session-test')
        ]).toString('base64')
      }
    });
    assert.equal(secondAttachment.body.sessionId, attachment.body.sessionId);

    const after = await bootstrap(fixture.baseUrl, customer.token);
    assert.equal(after.sessions.length, before.sessions.length + 1);
    const uploadedMessage = after.sessions
      .flatMap((session) => session.messages || [])
      .find((message) => message.attachment?.id === attachment.body.attachment.id);
    assert.ok(uploadedMessage);
    assert.equal(uploadedMessage.attachment.name, 'bank-flow.png');
    const sameSession = after.sessions.find((session) => session.id === attachment.body.sessionId);
    assert.equal(sameSession.messages.some(
      (message) => message.attachment?.id === secondAttachment.body.attachment.id
    ), true);
  } finally {
    await fixture.stop();
  }
});

test('invoice supplement attachment remains in the existing invoice workflow', async () => {
  const fixture = await startServer();
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const initial = await bootstrap(fixture.baseUrl, customer.token);
    const sessionId = initial.sessions[0].id;
    const draft = await request(fixture.baseUrl, '/api/invoice-workflow/drafts', {
      token: customer.token,
      body: {
        enterpriseId: 'enterprise_demo',
        sessionId,
        idempotencyKey: 'invoice-supplement-attachment-routing',
        title: '虚构购买方企业',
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
      }
    });
    const confirmation = await request(fixture.baseUrl, '/api/invoice-workflow/request-confirmation', {
      token: customer.token,
      body: { invoiceId: draft.body.invoice.id, version: draft.body.invoice.version }
    });
    const submitted = await request(fixture.baseUrl, '/api/invoice-workflow/submit', {
      token: customer.token,
      body: { invoiceId: draft.body.invoice.id, version: confirmation.body.invoice.version }
    });
    const returned = await request(fixture.baseUrl, '/api/invoice-workflow/return', {
      token: service.token,
      body: {
        invoiceId: draft.body.invoice.id,
        version: submitted.body.invoice.version,
        comment: '请补充销项发票清单'
      }
    });
    assert.equal(returned.body.invoice.status, 'supplement_required');

    const beforeUpload = await bootstrap(fixture.baseUrl, service.token);
    const uploaded = await request(fixture.baseUrl, '/api/chat/attachments', {
      token: customer.token,
      body: {
        sessionId,
        name: '销项发票清单.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('%PDF-1.4 fictional supplement').toString('base64')
      }
    });
    assert.equal(uploaded.response.status, 200);
    assert.equal(uploaded.body.intent, 'invoice');
    assert.equal(uploaded.body.businessCase, undefined);
    assert.match(uploaded.body.response, /等待财税人员人工核对/);

    const afterUpload = await bootstrap(fixture.baseUrl, service.token);
    assert.equal(afterUpload.bookkeepingDocuments.length, beforeUpload.bookkeepingDocuments.length);
    assert.equal(afterUpload.voucherDrafts.length, beforeUpload.voucherDrafts.length);
    assert.equal(afterUpload.taxTasks.length, beforeUpload.taxTasks.length);
    assert.equal(
      afterUpload.invoices.find((invoice) => invoice.id === draft.body.invoice.id).status,
      'supplement_required'
    );
    const invoiceAfterUpload = afterUpload.invoices
      .find((invoice) => invoice.id === draft.body.invoice.id);
    const uploadedMessage = afterUpload.sessions
      .flatMap((session) => session.messages || [])
      .find((message) => message.attachment?.id === uploaded.body.attachment.id);
    assert.equal(uploadedMessage.content, '补充开票资料：销项发票清单.pdf');

    const customerReview = await requestRaw(
      fixture.baseUrl,
      '/api/invoice-workflow/supplement-attachments/review',
      {
        token: customer.token,
        body: {
          invoiceId: draft.body.invoice.id,
          invoiceVersion: invoiceAfterUpload.version,
          attachmentId: uploaded.body.attachment.id,
          reviewVersion: 1,
          decision: 'accept'
        }
      }
    );
    assert.equal(customerReview.response.status, 403);
    assert.equal(customerReview.body.error, 'PERMISSION_DENIED');

    const reviewed = await request(
      fixture.baseUrl,
      '/api/invoice-workflow/supplement-attachments/review',
      {
        token: service.token,
        body: {
          invoiceId: draft.body.invoice.id,
          invoiceVersion: invoiceAfterUpload.version,
          attachmentId: uploaded.body.attachment.id,
          reviewVersion: 1,
          decision: 'accept'
        }
      }
    );
    assert.equal(reviewed.response.status, 200);
    assert.equal(reviewed.body.review.status, 'accepted');
    assert.equal(reviewed.body.review.reviewedBy, 'user_service');

    const resubmitted = await request(fixture.baseUrl, '/api/invoice-workflow/supplement', {
      token: service.token,
      body: {
        invoiceId: draft.body.invoice.id,
        version: reviewed.body.invoice.version
      }
    });
    assert.equal(resubmitted.response.status, 200);
    assert.equal(resubmitted.body.invoice.status, 'under_review');
  } finally {
    await fixture.stop();
  }
});

test('rejected invoice supplement attachment is replaced by the customer and reviewed as a new file', async () => {
  const fixture = await startServer();
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const initial = await bootstrap(fixture.baseUrl, customer.token);
    const sessionId = initial.sessions[0].id;
    const draft = await request(fixture.baseUrl, '/api/invoice-workflow/drafts', {
      token: customer.token,
      body: {
        enterpriseId: 'enterprise_demo',
        sessionId,
        idempotencyKey: 'invoice-supplement-replacement-routing',
        title: '虚构购买方企业',
        buyerName: '虚构购买方企业',
        buyerTaxId: '91330000FICTION003',
        sellerName: '虚构销售方企业',
        sellerTaxId: '91330000FICTION004',
        email: 'replacement@example.invalid',
        items: [{
          itemName: '虚构咨询服务',
          quantityMilli: 1000,
          unitPriceCents: 20000,
          amountCents: 20000,
          taxRateBasisPoints: 600
        }]
      }
    });
    const confirmation = await request(fixture.baseUrl, '/api/invoice-workflow/request-confirmation', {
      token: customer.token,
      body: { invoiceId: draft.body.invoice.id, version: draft.body.invoice.version }
    });
    const submitted = await request(fixture.baseUrl, '/api/invoice-workflow/submit', {
      token: customer.token,
      body: { invoiceId: draft.body.invoice.id, version: confirmation.body.invoice.version }
    });
    await request(fixture.baseUrl, '/api/invoice-workflow/return', {
      token: service.token,
      body: {
        invoiceId: draft.body.invoice.id,
        version: submitted.body.invoice.version,
        comment: '请补充完整销项发票清单'
      }
    });
    const original = await request(fixture.baseUrl, '/api/chat/attachments', {
      token: customer.token,
      body: {
        sessionId,
        name: '不完整销项发票清单.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('%PDF-1.4 fictional rejected supplement').toString('base64')
      }
    });
    const beforeReject = await bootstrap(fixture.baseUrl, service.token);
    const invoiceBeforeReject = beforeReject.invoices.find((item) => item.id === draft.body.invoice.id);
    const prematureReplacement = await requestRaw(fixture.baseUrl, '/api/chat/attachments', {
      token: customer.token,
      body: {
        sessionId,
        replacesAttachmentId: original.body.attachment.id,
        name: '尚不允许替代.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('%PDF-1.4 fictional premature replacement').toString('base64')
      }
    });
    assert.equal(prematureReplacement.response.status, 409);
    assert.equal(
      prematureReplacement.body.error,
      'INVOICE_SUPPLEMENT_REPLACEMENT_NOT_ALLOWED'
    );
    const rejected = await request(fixture.baseUrl, '/api/invoice-workflow/supplement-attachments/review', {
      token: service.token,
      body: {
        invoiceId: draft.body.invoice.id,
        invoiceVersion: invoiceBeforeReject.version,
        attachmentId: original.body.attachment.id,
        reviewVersion: 1,
        decision: 'reject',
        reason: '缺少发票号码，请重新导出完整文件'
      }
    });

    const customerAfterReject = await bootstrap(fixture.baseUrl, customer.token);
    const customerInvoice = customerAfterReject.invoices.find((item) => item.id === draft.body.invoice.id);
    assert.equal(
      customerInvoice.supplementAttachmentReviews[original.body.attachment.id].reason,
      '缺少发票号码，请重新导出完整文件'
    );
    assert.equal(
      'reviewedBy' in customerInvoice.supplementAttachmentReviews[original.body.attachment.id],
      false
    );

    const replacement = await request(fixture.baseUrl, '/api/chat/attachments', {
      token: customer.token,
      body: {
        sessionId,
        replacesAttachmentId: original.body.attachment.id,
        name: '完整销项发票清单.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('%PDF-1.4 fictional replacement supplement').toString('base64')
      }
    });
    assert.equal(replacement.body.attachment.replacesAttachmentId, original.body.attachment.id);
    assert.match(replacement.body.response, /替代资料已收到/);

    const afterReplacement = await bootstrap(fixture.baseUrl, service.token);
    const invoiceAfterReplacement = afterReplacement.invoices.find((item) => item.id === draft.body.invoice.id);
    const replacementMessage = afterReplacement.sessions
      .flatMap((session) => session.messages || [])
      .find((message) => message.attachment?.id === replacement.body.attachment.id);
    assert.equal(replacementMessage.attachment.replacesAttachmentId, original.body.attachment.id);

    const staleOriginalReview = await requestRaw(
      fixture.baseUrl,
      '/api/invoice-workflow/supplement-attachments/review',
      {
        token: service.token,
        body: {
          invoiceId: draft.body.invoice.id,
          invoiceVersion: invoiceAfterReplacement.version,
          attachmentId: original.body.attachment.id,
          reviewVersion: 2,
          decision: 'accept'
        }
      }
    );
    assert.equal(staleOriginalReview.response.status, 404);
    assert.equal(staleOriginalReview.body.error, 'INVOICE_SUPPLEMENT_ATTACHMENT_NOT_FOUND');

    const accepted = await request(fixture.baseUrl, '/api/invoice-workflow/supplement-attachments/review', {
      token: service.token,
      body: {
        invoiceId: draft.body.invoice.id,
        invoiceVersion: invoiceAfterReplacement.version,
        attachmentId: replacement.body.attachment.id,
        reviewVersion: 1,
        decision: 'accept'
      }
    });
    const resubmitted = await request(fixture.baseUrl, '/api/invoice-workflow/supplement', {
      token: service.token,
      body: {
        invoiceId: draft.body.invoice.id,
        version: accepted.body.invoice.version
      }
    });
    assert.equal(resubmitted.body.invoice.status, 'under_review');
    assert.equal(rejected.body.review.status, 'rejected');
  } finally {
    await fixture.stop();
  }
});

test('Accounting Service voucher drafts remain available across HTTP requests', async () => {
  const fixture = await startServer();
  try {
    const service = await login(fixture.baseUrl, 'service');
    const listedBooks = await request(fixture.baseUrl, '/api/accounting/account-books/list', {
      token: service.token,
      body: {}
    });
    const accountBook = listedBooks.body.accountBooks[0];
    assert.ok(accountBook);

    const created = await request(fixture.baseUrl, '/api/accounting/voucher-drafts/create', {
      token: service.token,
      body: {
        enterpriseId: accountBook.enterpriseId,
        accountBookId: accountBook.accountBookId,
        period: '2026-07',
        occurredAt: '2026-07-11',
        summary: '跨请求持久化验证',
        idempotencyKey: 'v1-http-accounting-persistence',
        lines: [
          { accountCode: '1002', accountName: '银行存款', debitCents: 10000, creditCents: 0 },
          { accountCode: '6001', accountName: '主营业务收入', debitCents: 0, creditCents: 10000 }
        ]
      }
    });

    const listedDrafts = await request(fixture.baseUrl, '/api/accounting/vouchers/list', {
      token: service.token,
      body: {
        enterpriseId: accountBook.enterpriseId,
        accountBookId: accountBook.accountBookId,
        period: '2026-07'
      }
    });
    assert.equal(
      listedDrafts.body.voucherDrafts.some(
        (draft) => draft.voucherDraftId === created.body.voucherDraft.voucherDraftId
      ),
      true
    );
  } finally {
    await fixture.stop();
  }
});

test('Accounting HTTP returns stable T80 provenance errors before any formal posting write', async () => {
  const fixture = await startServer();
  try {
    const service = await login(fixture.baseUrl, 'service');
    const admin = await login(fixture.baseUrl, 'admin');
    const period = new Date().toISOString().slice(0, 7);
    const listedBooks = await request(fixture.baseUrl, '/api/accounting/account-books/list', {
      token: service.token,
      body: {}
    });
    const accountBook = listedBooks.body.accountBooks[0];
    const created = await request(fixture.baseUrl, '/api/accounting/voucher-drafts/create', {
      token: service.token,
      body: {
        enterpriseId: accountBook.enterpriseId,
        accountBookId: accountBook.accountBookId,
        period,
        occurredAt: `${period}-01`,
        summary: 'T80 HTTP 错误合同验证',
        idempotencyKey: `t80-http-error-contract:${period}`,
        lines: [
          { accountCode: '1002', accountName: '银行存款', debitCents: 10000, creditCents: 0 },
          { accountCode: '6001', accountName: '主营业务收入', debitCents: 0, creditCents: 10000 }
        ]
      }
    });
    const submitted = await request(fixture.baseUrl, '/api/accounting/voucher-drafts/submit-review', {
      token: service.token,
      body: {
        voucherDraftId: created.body.voucherDraft.voucherDraftId,
        version: created.body.voucherDraft.version
      }
    });
    const approved = await request(fixture.baseUrl, '/api/accounting/voucher-drafts/approve', {
      token: admin.token,
      body: {
        voucherDraftId: submitted.body.voucherDraft.voucherDraftId,
        version: submitted.body.voucherDraft.version,
        comment: '仅用于 T80 HTTP 错误合同测试'
      }
    });

    const incompleteLink = await requestRaw(
      fixture.baseUrl,
      '/api/accounting/vouchers/request-posting',
      {
        token: service.token,
        body: {
          voucherDraftId: approved.body.voucherDraft.voucherDraftId,
          idempotencyKey: `t80-http-incomplete-link:${period}`,
          t80TaskId: 'task_missing_version'
        }
      }
    );
    assert.equal(incompleteLink.response.status, 400);
    assert.equal(incompleteLink.body.error, 'T80_ACCOUNTING_TASK_LINK_INCOMPLETE');

    const requested = await request(fixture.baseUrl, '/api/accounting/vouchers/request-posting', {
      token: service.token,
      body: {
        voucherDraftId: approved.body.voucherDraft.voucherDraftId,
        idempotencyKey: `t80-http-unlinked-posting:${period}`
      }
    });
    await request(fixture.baseUrl, '/api/accounting/posting-requests/review', {
      token: admin.token,
      body: {
        approvalRequestId: requested.body.approvalRequest.approvalRequestId,
        version: requested.body.approvalRequest.version,
        decision: 'approve',
        reason: '批准未关联 T80 的传统入账请求'
      }
    });
    const lateLink = await requestRaw(fixture.baseUrl, '/api/accounting/vouchers/post', {
      token: service.token,
      body: {
        voucherDraftId: approved.body.voucherDraft.voucherDraftId,
        businessCommandId: requested.body.businessCommand.businessCommandId,
        t80TaskId: 'task_late_binding_forbidden',
        t80ExpectedVersion: 1
      }
    });
    assert.equal(lateLink.response.status, 409);
    assert.equal(lateLink.body.error, 'T80_ACCOUNTING_PROVENANCE_REQUIRED');
  } finally {
    await fixture.stop();
  }
});

test('Task OS compatibility APIs enforce agent to approval to execution gates', async () => {
  const fixture = await startServer();
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const initial = await bootstrap(fixture.baseUrl, customer.token);
    const sessionId = initial.sessions[0].id;
    await chat(fixture.baseUrl, customer.token, sessionId, '杭州云帆科技有限公司');
    await chat(fixture.baseUrl, customer.token, sessionId, '小规模，主要业务是服务，目前已有代账公司');
    const generated = await bootstrap(fixture.baseUrl, service.token);
    for (const task of generated.taxTasks) {
      if (task.t80Execution) continue;
      await request(fixture.baseUrl, '/approval/action', {
        token: service.token,
        body: { taskId: task.id, action: 'approve', approvalType: 'finance' }
      });
    }
    const protectedT80Task = generated.taxTasks.find((task) => task.t80Execution);
    if (protectedT80Task) {
      for (const [requestPath, body] of [
        ['/approval/action', {
          taskId: protectedT80Task.id,
          action: 'approve',
          approvalType: 'finance'
        }],
        ['/execution/run', {
          taskId: protectedT80Task.id,
          idempotencyKey: 'legacy-execution-forbidden'
        }],
        ['/api/manual-executions/start', {
          taskId: protectedT80Task.id,
          version: protectedT80Task.version,
          idempotencyKey: 'legacy-manual-start-forbidden'
        }]
      ]) {
        const blocked = await requestRaw(fixture.baseUrl, requestPath, {
          token: service.token,
          body
        });
        assert.equal(blocked.response.status, 409, requestPath);
        assert.equal(
          blocked.body.error,
          'T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED',
          requestPath
        );
      }
      return;
    }

    const agent = await request(fixture.baseUrl, '/agent/run', {
      token: customer.token,
      body: { sessionId, message: '我要开票' }
    });
    assert.equal(agent.body.ok, true);
    const agentTask = (await bootstrap(fixture.baseUrl, service.token)).taxTasks.find((task) => task.id === agent.body.taskId);
    assert.equal(agentTask.type, 'invoice');
    assert.equal(agentTask.status, 'created');

    const blockedExecution = await request(fixture.baseUrl, '/execution/run', {
      token: service.token,
      body: { taskId: agent.body.taskId, idempotencyKey: 'task-os-test-execution' }
    });
    assert.equal(blockedExecution.body.ok, false);
    assert.equal(blockedExecution.body.error, 'TASK_APPROVAL_REQUIRED');

    const collecting = await request(fixture.baseUrl, '/approval/action', {
      token: service.token,
      body: { taskId: agent.body.taskId, action: 'collect', approvalType: 'finance', version: agentTask.version }
    });
    assert.equal(collecting.body.task.status, 'collecting');

    const staleApprove = await requestRaw(fixture.baseUrl, '/approval/action', {
      token: service.token,
      body: { taskId: agent.body.taskId, action: 'approve', approvalType: 'finance', version: agentTask.version }
    });
    assert.equal(staleApprove.response.status, 409);
    assert.equal(staleApprove.body.error, 'TASK_VERSION_CONFLICT');

    const approved = await request(fixture.baseUrl, '/approval/action', {
      token: service.token,
      body: { taskId: agent.body.taskId, action: 'approve', approvalType: 'finance', version: collecting.body.rawTask.version }
    });
    assert.equal(approved.body.task.status, 'approved_pending_manual_execution');

    const staleCollect = await request(fixture.baseUrl, '/approval/action', {
      token: service.token,
      body: { taskId: agent.body.taskId, action: 'collect', approvalType: 'finance' }
    });
    assert.equal(staleCollect.body.ok, false);
    assert.equal(staleCollect.body.error, 'TASK_ACTION_STATE_INVALID');

    const executed = await request(fixture.baseUrl, '/execution/run', {
      token: service.token,
      body: { taskId: agent.body.taskId, idempotencyKey: 'task-os-test-execution' }
    });
    assert.equal(executed.body.ok, true);
    assert.equal(executed.body.task.status, 'manual_executing');
    assert.equal(executed.body.status, 'manual_executing');
    assert.match(executed.body.message, /上传回执/);
  } finally {
    await fixture.stop();
  }
});

test('new customer can start chat without an existing session', async () => {
  const fixture = await startServer();
  try {
    const admin = await login(fixture.baseUrl, 'admin');
    const username = 'pilot_customer_no_session';
    const password = 'PilotCustomerNoSession2026!';
    const created = await request(fixture.baseUrl, '/api/customers', {
      token: admin.token,
      body: {
        username,
        name: '试点客户无会话',
        company: '杭州试点无会话有限公司',
        initialPassword: password
      }
    });
    assert.equal(created.body.ok, true);

    const loginResult = await request(fixture.baseUrl, '/api/auth/login', {
      body: await withLoginCaptcha(fixture.baseUrl, { username, password })
    });
    const token = loginResult.body.user.token;
    const started = await request(fixture.baseUrl, '/api/chat/messages', {
      token,
      body: { message: '杭州试点无会话有限公司' }
    });
    assert.equal(started.body.onboarding.state, 'ASK_PROFILE');
    assert.match(started.body.response, /企业类型/);

    const bootstrapped = await bootstrap(fixture.baseUrl, token);
    assert.equal(bootstrapped.sessions.length, 1);
    assert.equal(bootstrapped.sessions[0].customerUserId, created.body.customer.id);
    assert.equal(bootstrapped.sessions[0].enterpriseId, created.body.enterprise.id);
    assert.equal(bootstrapped.sessions[0].messages.some((message) => message.role === 'user'), true);
  } finally {
    await fixture.stop();
  }
});

test('manual execution APIs require approval, receipt evidence and independent review', async () => {
  const fixture = await startServer();
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const admin = await login(fixture.baseUrl, 'admin');
    const initial = await bootstrap(fixture.baseUrl, customer.token);
    const sessionId = initial.sessions[0].id;
    await chat(fixture.baseUrl, customer.token, sessionId, '杭州云帆科技有限公司');
    await chat(fixture.baseUrl, customer.token, sessionId, '小规模，主要业务是服务，目前已有代账公司');
    const generated = await bootstrap(fixture.baseUrl, service.token);
    for (const task of generated.taxTasks) {
      if (task.t80Execution) continue;
      await request(fixture.baseUrl, '/approval/action', {
        token: service.token,
        body: { taskId: task.id, action: 'approve', approvalType: 'finance' }
      });
    }
    const protectedT80Task = generated.taxTasks.find((task) => task.t80Execution);
    if (protectedT80Task) {
      const startBlocked = await requestRaw(
        fixture.baseUrl,
        '/api/manual-executions/start',
        {
          token: service.token,
          body: {
            taskId: protectedT80Task.id,
            version: protectedT80Task.version,
            idempotencyKey: 't80-manual-start-blocked'
          }
        }
      );
      assert.equal(startBlocked.response.status, 409);
      assert.equal(
        startBlocked.body.error,
        'T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED'
      );
      return;
    }
    const agent = await request(fixture.baseUrl, '/agent/run', {
      token: customer.token,
      body: { sessionId, message: '我要开票' }
    });
    assert.equal(agent.body.businessCase.sourceTaskId, agent.body.taskId);
    assert.equal(agent.body.businessCase.businessType, 'invoice');
    assert.equal(agent.body.businessCase.status, 'created');
    const agentTask = (await bootstrap(fixture.baseUrl, service.token)).taxTasks.find((task) => task.id === agent.body.taskId);

    const startBlocked = await requestRaw(fixture.baseUrl, '/api/manual-executions/start', {
      token: service.token,
      body: {
        taskId: agent.body.taskId,
        version: agentTask.version,
        idempotencyKey: 'manual-start-blocked'
      }
    });
    assert.equal(startBlocked.response.status, 409);
    assert.equal(startBlocked.body.error, 'MANUAL_EXECUTION_APPROVAL_REQUIRED');

    const approved = await request(fixture.baseUrl, '/approval/action', {
      token: service.token,
      body: { taskId: agent.body.taskId, action: 'approve', approvalType: 'finance' }
    });
    const started = await request(fixture.baseUrl, '/api/manual-executions/start', {
      token: service.token,
      body: {
        taskId: agent.body.taskId,
        version: approved.body.rawTask.version,
        idempotencyKey: 'manual-start-invoice'
      }
    });
    assert.equal(started.body.status, 'manual_executing');
    assert.equal(started.body.task.status, 'manual_executing');

    const incompleteReceipt = await requestRaw(fixture.baseUrl, '/api/manual-executions/receipt', {
      token: service.token,
      body: {
        taskId: agent.body.taskId,
        version: started.body.rawTask.version,
        idempotencyKey: 'manual-receipt-incomplete',
        receiptSummary: { invoice_number: 'INV-001' },
        receiptFileRefs: []
      }
    });
    assert.equal(incompleteReceipt.response.status, 400);
    assert.equal(incompleteReceipt.body.error, 'EXECUTION_EVIDENCE_RECEIPT_INCOMPLETE');

    const receipt = await request(fixture.baseUrl, '/api/manual-executions/receipt', {
      token: service.token,
      body: {
        taskId: agent.body.taskId,
        version: started.body.rawTask.version,
        idempotencyKey: 'manual-receipt-invoice',
        externalSystem: '电子税务局',
        externalTaskId: 'external-invoice-001',
        businessResult: 'succeeded',
        legalEffect: true,
        receiptSummary: {
          invoice_number: 'INV-20260701-001',
          invoice_date: '2026-07-01',
          buyer_name: '虚构示例企业',
          amount_cents: 128000,
          tax_cents: 7245
        },
        receiptFileRefs: ['oss://receipts/manual-invoice-001.pdf']
      }
    });
    assert.equal(receipt.body.status, 'receipt_uploaded');
    assert.equal(receipt.body.evidence.reviewStatus, 'uploaded');
    assert.equal(receipt.body.evidence.evidenceSource, 'manual_attestation');
    assert.equal(receipt.body.evidence.providerVerified, false);
    assert.equal(receipt.body.businessCase.status, 'receipt_uploaded');

    const pendingMetrics = await request(fixture.baseUrl, '/api/metrics', {
      token: admin.token,
      method: 'GET'
    });
    assert.equal(pendingMetrics.body.metrics.manualExecution.receiptPendingReviewCount, 1);
    assert.equal(typeof pendingMetrics.body.metrics.manualExecution.averageManualExecutionDurationMs, 'number');
    assert.equal(pendingMetrics.body.metrics.manualExecution.completionRateByBusinessType.invoice.completed, 0);

    const selfReview = await requestRaw(fixture.baseUrl, '/api/manual-executions/review', {
      token: service.token,
      body: {
        taskId: agent.body.taskId,
        evidenceId: receipt.body.evidence.id,
        version: receipt.body.rawTask.version,
        decision: 'approve',
        idempotencyKey: 'manual-review-self'
      }
    });
    assert.equal(selfReview.response.status, 403);
    assert.equal(selfReview.body.error, 'MANUAL_EXECUTION_SELF_REVIEW_FORBIDDEN');

    const approvedReview = await request(fixture.baseUrl, '/api/manual-executions/review', {
      token: admin.token,
      body: {
        taskId: agent.body.taskId,
        evidenceId: receipt.body.evidence.id,
        version: receipt.body.rawTask.version,
        decision: 'approve',
        idempotencyKey: 'manual-review-admin'
      }
    });
    assert.equal(approvedReview.body.status, 'completed_with_evidence');
    assert.equal(approvedReview.body.evidence.reviewStatus, 'approved');
    assert.equal(approvedReview.body.businessCase.status, 'customer_confirming');
    assert.equal(approvedReview.body.businessCase.customerConfirmationStatus, 'pending');

    const completedMetrics = await request(fixture.baseUrl, '/api/metrics', {
      token: admin.token,
      method: 'GET'
    });
    assert.equal(completedMetrics.body.metrics.manualExecution.receiptPendingReviewCount, 0);
    assert.equal(completedMetrics.body.metrics.manualExecution.receiptRejectionRate, 0);
    assert.equal(completedMetrics.body.metrics.manualExecution.completionRateByBusinessType.invoice.completed, 1);
    assert.equal(completedMetrics.body.metrics.manualExecution.completionRateByTenant[admin.organizationId].completed >= 1, true);

    const startedAudit = await auditAction(fixture.baseUrl, admin.token, 'manual_execution:started');
    assert.equal(startedAudit.resourceId, agent.body.taskId);
    assert.equal(startedAudit.enterpriseId, agentTask.enterpriseId);
    assert.equal(startedAudit.actorUserId, service.id);
    assert.equal(startedAudit.detail.beforeStatus, 'approved_pending_manual_execution');
    assert.equal(startedAudit.detail.afterStatus, 'manual_executing');

    const receiptAudit = await auditAction(fixture.baseUrl, admin.token, 'manual_execution:receipt_uploaded');
    assert.equal(receiptAudit.resourceId, agent.body.taskId);
    assert.equal(receiptAudit.detail.beforeStatus, 'manual_executing');
    assert.equal(receiptAudit.detail.afterStatus, 'receipt_uploaded');
    assert.equal(receiptAudit.detail.externalTaskId, 'external-invoice-001');

    const reviewAudit = await auditAction(fixture.baseUrl, admin.token, 'manual_execution:review_approved');
    assert.equal(reviewAudit.resourceId, agent.body.taskId);
    assert.equal(reviewAudit.actorUserId, admin.id);
    assert.equal(reviewAudit.detail.beforeStatus, 'receipt_uploaded');
    assert.equal(reviewAudit.detail.afterStatus, 'completed_with_evidence');

    const listed = await request(fixture.baseUrl, '/api/manual-executions/list', {
      token: admin.token,
      body: { taskId: agent.body.taskId }
    });
    assert.equal(listed.body.evidenceRecords.length, 1);
    assert.equal(listed.body.evidenceRecords[0].id, receipt.body.evidence.id);

    const customerResultStore = await bootstrap(fixture.baseUrl, customer.token);
    const customerEvidence = customerResultStore.executionEvidenceRecords.find((record) => record.id === receipt.body.evidence.id);
    assert.equal(customerEvidence.reviewStatus, 'approved');
    assert.equal(customerEvidence.evidenceSource, 'manual_attestation');
    assert.equal(customerEvidence.providerVerified, false);
    assert.equal(customerEvidence.receiptSummary.invoice_number, 'INV-20260701-001');
    assert.equal(customerEvidence.receiptSummary.receipt_file_refs, undefined);
    assert.deepEqual(customerEvidence.receiptFileRefs, []);
    const customerBusinessCase = customerResultStore.businessCases.find((item) => item.sourceTaskId === agent.body.taskId);
    assert.equal(customerBusinessCase.status, 'customer_confirming');
    assert.equal(customerBusinessCase.customerConfirmationStatus, 'pending');
    assert.equal(typeof customerBusinessCase.currentOwnerName, 'string');
    assert.equal(customerBusinessCase.currentOwnerName.length > 0, true);
    assert.equal(customerBusinessCase.currentOwnerUserId, undefined);
  } finally {
    await fixture.stop();
  }
});

test('customer confirmation closes reviewed manual business cases and disputes return to operations', async () => {
  const fixture = await startServer();
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const admin = await login(fixture.baseUrl, 'admin');
    const initial = await bootstrap(fixture.baseUrl, customer.token);
    const sessionId = initial.sessions[0].id;
    await chat(fixture.baseUrl, customer.token, sessionId, '杭州云帆科技有限公司');
    await chat(fixture.baseUrl, customer.token, sessionId, '小规模，主要业务是服务，目前已有代账公司');
    const generated = await bootstrap(fixture.baseUrl, service.token);
    for (const task of generated.taxTasks) {
      if (task.t80Execution) continue;
      await request(fixture.baseUrl, '/approval/action', {
        token: service.token,
        body: { taskId: task.id, action: 'approve', approvalType: 'finance' }
      });
    }
    const protectedT80Task = generated.taxTasks.find((task) => task.t80Execution);
    if (protectedT80Task) {
      const blocked = await requestRaw(fixture.baseUrl, '/approval/action', {
        token: service.token,
        body: {
          taskId: protectedT80Task.id,
          action: 'approve',
          approvalType: 'finance'
        }
      });
      assert.equal(blocked.response.status, 409);
      assert.equal(blocked.body.error, 'T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED');
      return;
    }

    const pendingCase = await createApprovedReceiptCase({
      fixture,
      customer,
      service,
      admin,
      sessionId,
      message: '我要开票，客户确认测试',
      suffix: 'confirm'
    });
    assert.equal(pendingCase.businessObject.status, 'customer_confirming');
    assert.equal(pendingCase.businessObject.payload.customerConfirmationStatus, 'pending');
    assert.equal(pendingCase.businessCase.status, 'customer_confirming');
    assert.equal(pendingCase.businessCase.customerConfirmationStatus, 'pending');

    const serviceConfirm = await requestRaw(
      fixture.baseUrl,
      `/api/business-cases/${pendingCase.businessObject.id}/customer-confirm`,
      { token: service.token, body: { comment: '运营代确认' } }
    );
    assert.equal(serviceConfirm.response.status, 403);
    assert.equal(serviceConfirm.body.error, 'BUSINESS_CASE_CUSTOMER_REQUIRED');

    const confirmed = await request(
      fixture.baseUrl,
      `/api/business-cases/${pendingCase.businessObject.id}/customer-confirm`,
      { token: customer.token, body: { comment: '企业确认无误' } }
    );
    assert.equal(confirmed.body.status, 'customer_confirmed');
    assert.equal(confirmed.body.businessObject.payload.customerConfirmationStatus, 'confirmed');
    assert.equal(confirmed.body.businessCase.status, 'customer_confirmed');
    assert.equal(confirmed.body.businessCase.customerConfirmationStatus, 'confirmed');

    const confirmedStore = await bootstrap(fixture.baseUrl, customer.token);
    const confirmedObject = confirmedStore.businessObjects.find((item) => item.id === pendingCase.businessObject.id);
    assert.equal(confirmedObject.status, 'customer_confirmed');
    assert.equal(confirmedObject.payload.customerConfirmationComment, '企业确认无误');
    const confirmedBusinessCase = confirmedStore.businessCases.find((item) => item.id === pendingCase.businessCase.id);
    assert.equal(confirmedBusinessCase.status, 'customer_confirmed');
    assert.equal(confirmedBusinessCase.payload.customerConfirmationComment, '企业确认无误');

    const disputeAfterConfirm = await requestRaw(
      fixture.baseUrl,
      `/api/business-cases/${pendingCase.businessObject.id}/customer-dispute`,
      { token: customer.token, body: { reason: '确认后再异议' } }
    );
    assert.equal(disputeAfterConfirm.response.status, 409);
    assert.equal(disputeAfterConfirm.body.error, 'BUSINESS_CASE_CONFIRMATION_STATE_INVALID');

    const disputedCase = await createApprovedReceiptCase({
      fixture,
      customer,
      service,
      admin,
      sessionId,
      message: '我要开票，客户异议测试',
      suffix: 'dispute'
    });
    const emptyDispute = await requestRaw(
      fixture.baseUrl,
      `/api/business-cases/${disputedCase.businessObject.id}/customer-dispute`,
      { token: customer.token, body: { reason: '' } }
    );
    assert.equal(emptyDispute.response.status, 400);
    assert.equal(emptyDispute.body.error, 'BUSINESS_CASE_DISPUTE_REASON_REQUIRED');

    const disputed = await request(
      fixture.baseUrl,
      `/api/business-cases/${disputedCase.businessObject.id}/customer-dispute`,
      { token: customer.token, body: { reason: '回执金额需要运营人员复核' } }
    );
    assert.equal(disputed.body.status, 'customer_disputed');
    assert.equal(disputed.body.businessObject.payload.customerConfirmationStatus, 'disputed');
    assert.equal(disputed.body.businessCase.status, 'customer_disputed');
    assert.equal(disputed.body.businessCase.customerConfirmationStatus, 'disputed');

    const operationsAfterDispute = await bootstrap(fixture.baseUrl, service.token);
    const disputeTicket = operationsAfterDispute.tickets.find((ticket) => {
      return ticket.businessObjectId === disputedCase.businessObject.id && ticket.type === 'customer_dispute';
    });
    assert.ok(disputeTicket);
    assert.equal(disputeTicket.status, 'open');
    assert.equal(disputeTicket.reason, '回执金额需要运营人员复核');

    const confirmAfterDispute = await requestRaw(
      fixture.baseUrl,
      `/api/business-cases/${disputedCase.businessObject.id}/customer-confirm`,
      { token: customer.token, body: { comment: '异议后确认' } }
    );
    assert.equal(confirmAfterDispute.response.status, 409);
    assert.equal(confirmAfterDispute.body.error, 'BUSINESS_CASE_CONFIRMATION_STATE_INVALID');

    const confirmAudit = await auditAction(fixture.baseUrl, admin.token, 'business_case:customer_confirmed');
    assert.equal(confirmAudit.resourceId, pendingCase.businessObject.id);
    const confirmCoreAudit = await auditAction(fixture.baseUrl, admin.token, 'business_case_core:customer_confirmed');
    assert.equal(confirmCoreAudit.resourceId, pendingCase.businessCase.id);
    const disputeAudit = await auditAction(fixture.baseUrl, admin.token, 'business_case:customer_disputed');
    assert.equal(disputeAudit.resourceId, disputedCase.businessObject.id);
    const disputeCoreAudit = await auditAction(fixture.baseUrl, admin.token, 'business_case_core:customer_disputed');
    assert.equal(disputeCoreAudit.resourceId, disputedCase.businessCase.id);
  } finally {
    await fixture.stop();
  }
});

test('customer handoff ticket is claimed, replied, resolved and closed through HTTP', async () => {
  const fixture = await startServer();
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const initial = await bootstrap(fixture.baseUrl, customer.token);
    const sessionId = initial.sessions[0].id;
    const created = await request(fixture.baseUrl, '/api/tickets', {
      token: customer.token,
      body: { sessionId, type: 'human_handoff', reason: '需要人工核对本月资料', priority: 'high' }
    });
    let ticket = created.body.ticket;

    const assigned = await request(fixture.baseUrl, '/api/tickets/assign', {
      token: service.token,
      body: { ticketId: ticket.id, assignedTo: service.id, version: ticket.version }
    });
    ticket = assigned.body.ticket;
    const started = await request(fixture.baseUrl, '/api/tickets/transition', {
      token: service.token,
      body: { ticketId: ticket.id, toStatus: 'in_progress', version: ticket.version, comment: '开始核对' }
    });
    ticket = started.body.ticket;
    const replied = await request(fixture.baseUrl, '/api/tickets/reply', {
      token: service.token,
      body: { ticketId: ticket.id, version: ticket.version, message: '资料已收到，今天完成核对。' }
    });
    ticket = replied.body.ticket;
    assert.equal(replied.body.message.content, '资料已收到，今天完成核对。');

    const customerAfterReply = await bootstrap(fixture.baseUrl, customer.token);
    const conversation = customerAfterReply.sessions.find((session) => session.id === sessionId);
    assert.equal(conversation.messages.some((message) => message.ticketId === ticket.id && message.content === '资料已收到，今天完成核对。'), true);

    const resolved = await request(fixture.baseUrl, '/api/tickets/transition', {
      token: service.token,
      body: { ticketId: ticket.id, toStatus: 'resolved', version: ticket.version, comment: '资料核对完成' }
    });
    const closed = await request(fixture.baseUrl, '/api/tickets/transition', {
      token: service.token,
      body: { ticketId: ticket.id, toStatus: 'closed', version: resolved.body.ticket.version, comment: '客户问题已解决' }
    });
    assert.equal(closed.body.ticket.status, 'closed');
    const customerAfterClose = await bootstrap(fixture.baseUrl, customer.token);
    assert.equal(customerAfterClose.tickets.find((item) => item.id === ticket.id).status, 'closed');
  } finally {
    await fixture.stop();
  }
});

test('enterprise Chat OS contracts expose status and metrics while T80 rejects legacy onboarding review', async () => {
  const fixture = await startServer();
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const initial = await bootstrap(fixture.baseUrl, customer.token);
    const sessionId = initial.sessions[0].id;
    await request(fixture.baseUrl, '/chat/message', {
      token: customer.token,
      body: { sessionId, message: '杭州云帆科技有限公司' }
    });
    await request(fixture.baseUrl, '/chat/message', {
      token: customer.token,
      body: { sessionId, message: '小规模，主要业务是服务，目前已有代账公司' }
    });
    const generated = await bootstrap(fixture.baseUrl, service.token);
    const protectedT80Task = generated.taxTasks.find((task) => task.t80Execution);
    if (protectedT80Task) {
      const blocked = await requestRaw(
        fixture.baseUrl,
        '/api/onboarding/tasks/review',
        {
          token: service.token,
          body: { taskId: protectedT80Task.id, action: 'confirm' }
        }
      );
      assert.equal(blocked.response.status, 409);
      assert.equal(
        blocked.body.error,
        'T80_STANDARD_WORKFLOW_TRANSITION_REQUIRED'
      );
    } else {
      for (const task of generated.taxTasks) {
        await request(fixture.baseUrl, '/api/onboarding/tasks/review', {
          token: service.token,
          body: { taskId: task.id, action: 'confirm' }
        });
      }
      const taskDraft = await request(fixture.baseUrl, '/task/generate', {
        token: customer.token,
        body: { sessionId, message: '我要开票' }
      });
      const structured = JSON.parse(taskDraft.body.response);
      assert.equal(structured['任务类型'], '开票任务');
      const generatedTask = (await bootstrap(fixture.baseUrl, service.token)).taxTasks.find((task) => task.id === taskDraft.body.taskId);
      assert.equal(generatedTask.type, 'invoice');
    }

    const status = await request(fixture.baseUrl, '/enterprise/status', {
      token: customer.token,
      method: 'GET'
    });
    assert.equal(status.body.ok, true);
    assert.equal(status.body.status.tenantIsolated, true);

    const metrics = await request(fixture.baseUrl, '/enterprise/metrics', {
      token: customer.token,
      method: 'GET'
    });
    assert.equal(metrics.body.ok, true);
    assert.equal(metrics.body.source, 'completed_tasks_execution_results_risk_outputs');
    assert.equal(typeof metrics.body.metrics.healthScore, 'number');
  } finally {
    await fixture.stop();
  }
});

async function chat(baseUrl, token, sessionId, message) {
  const result = await request(baseUrl, '/api/chat/messages', {
    token,
    body: { sessionId, message }
  });
  assert.equal(result.response.status, 200);
  return result.body;
}

async function bootstrap(baseUrl, token) {
  const result = await request(baseUrl, '/api/bootstrap', { token, method: 'GET' });
  assert.equal(result.response.status, 200);
  return result.body;
}

async function auditAction(baseUrl, token, action) {
  const result = await request(baseUrl, '/api/audit-logs/list', {
    token,
    body: { action, page: 1, pageSize: 10 }
  });
  assert.equal(result.body.ok, true);
  assert.equal(result.body.items.length >= 1, true);
  return {
    ...result.body.items[0],
    detail: JSON.parse(result.body.items[0].detail)
  };
}

async function createApprovedReceiptCase({
  fixture,
  customer,
  service,
  admin,
  sessionId,
  message,
  suffix
}) {
  const agent = await request(fixture.baseUrl, '/agent/run', {
    token: customer.token,
    body: { sessionId, message }
  });
  const agentTask = (await bootstrap(fixture.baseUrl, service.token)).taxTasks.find((task) => task.id === agent.body.taskId);
  const approved = await request(fixture.baseUrl, '/approval/action', {
    token: service.token,
    body: { taskId: agent.body.taskId, action: 'approve', approvalType: 'finance' }
  });
  const started = await request(fixture.baseUrl, '/api/manual-executions/start', {
    token: service.token,
    body: {
      taskId: agent.body.taskId,
      version: approved.body.rawTask.version,
      idempotencyKey: `manual-start-${suffix}`
    }
  });
  const receipt = await request(fixture.baseUrl, '/api/manual-executions/receipt', {
    token: service.token,
    body: {
      taskId: agent.body.taskId,
      version: started.body.rawTask.version,
      idempotencyKey: `manual-receipt-${suffix}`,
      externalSystem: '电子税务局',
      externalTaskId: `external-invoice-${suffix}`,
      businessResult: 'succeeded',
      legalEffect: true,
      receiptSummary: {
        invoice_number: `INV-20260702-${suffix}`,
        invoice_date: '2026-07-02',
        buyer_name: '虚构示例企业',
        amount_cents: 128000,
        tax_cents: 7245
      },
      receiptFileRefs: [`oss://receipts/manual-invoice-${suffix}.pdf`]
    }
  });
  await request(fixture.baseUrl, '/api/manual-executions/review', {
    token: admin.token,
    body: {
      taskId: agent.body.taskId,
      evidenceId: receipt.body.evidence.id,
      version: receipt.body.rawTask.version,
      decision: 'approve',
      idempotencyKey: `manual-review-${suffix}`
    }
  });
  const customerStore = await bootstrap(fixture.baseUrl, customer.token);
  const businessObject = customerStore.businessObjects.find((item) => item.sourceTaskId === agent.body.taskId);
  const businessCase = customerStore.businessCases.find((item) => item.sourceTaskId === agent.body.taskId);
  assert.ok(businessObject);
  assert.ok(businessCase);
  return { task: agentTask, businessObject, businessCase };
}

async function login(baseUrl, username) {
  const result = await request(baseUrl, '/api/auth/login', {
    body: await withLoginCaptcha(baseUrl, { username, password: passwords[username] })
  });
  assert.equal(result.response.status, 200);
  return result.body.user;
}

async function request(baseUrl, requestPath, { token, body, method = 'POST' } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const responseBody = await response.json();
  if (!response.ok) throw new Error(`${requestPath}: ${response.status} ${JSON.stringify(responseBody)}`);
  return { response, body: responseBody };
}

async function requestRaw(baseUrl, requestPath, { token, body, method = 'POST' } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${baseUrl}${requestPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { response, body: await response.json() };
}

async function startServer() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'v1-launch-api-'));
  const port = await reserveFreePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(tempDir, 'v1.sqlite'),
      UPLOAD_ROOT: path.join(tempDir, 'uploads'),
      CUSTOMER_INITIAL_PASSWORD: passwords.customer,
      SERVICE_INITIAL_PASSWORD: passwords.service,
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      TOKEN_SECRET: 'v1-launch-api-test-secret',
      API_EXECUTION_ENABLED: 'false',
      PROVIDER_EXECUTION_ENV: 'sandbox',
      MODEL_PROVIDER: 'disabled',
      MODEL_GATEWAY_ENABLED: 'false',
      DEEPSEEK_API_KEY: '',
      LOG_LEVEL: 'info'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await waitForServer(port, child);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  };
}

async function waitForServer(port, child) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited with code ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/live`);
      if (response.ok) return;
    } catch {
      // Wait for isolated startup.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('server did not start');
}

async function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}
