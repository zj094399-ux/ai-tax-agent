import crypto from 'node:crypto';

const now = () => new Date().toISOString();
const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

export function findPendingInvoiceSupplement(store, context, session) {
  if (!session) return null;
  return (store.invoices || []).find((invoice) => (
    invoice.organizationId === context.organizationId
    && invoice.enterpriseId === session.enterpriseId
    && invoice.sessionId === session.id
    && invoice.status === 'supplement_required'
  )) || null;
}

export function listInvoiceSupplementAttachments(store, invoice) {
  const session = (store.sessions || []).find((item) => (
    item.id === invoice.sessionId
    && item.organizationId === invoice.organizationId
    && item.enterpriseId === invoice.enterpriseId
  ));
  if (!session) return [];
  const requestedAt = invoice.supplementRequestedAt
    ? new Date(invoice.supplementRequestedAt).getTime()
    : null;
  const cycle = Number(invoice.supplementCycle || 0);
  const seen = new Set();
  const attachments = (session.messages || []).flatMap((message) => {
    const attachment = message?.attachment;
    if (message?.role !== 'user' || !attachment?.id) return [];
    if (!String(message.content || '').startsWith('补充开票资料：')) return [];
    if (attachment.invoiceId && attachment.invoiceId !== invoice.id) return [];
    if (cycle && attachment.supplementCycle
      && Number(attachment.supplementCycle) !== cycle) return [];
    if (requestedAt && new Date(message.createdAt || attachment.createdAt || 0).getTime() < requestedAt) {
      return [];
    }
    if (seen.has(attachment.id)) return [];
    seen.add(attachment.id);
    return [attachment];
  });
  const supersededIds = new Set(
    attachments.map((attachment) => attachment.replacesAttachmentId).filter(Boolean)
  );
  return attachments.filter((attachment) => !supersededIds.has(attachment.id));
}

export function validateInvoiceSupplementReplacement(store, invoice, replacesAttachmentId) {
  const targetId = String(replacesAttachmentId || '').trim();
  if (!targetId) return null;
  const target = listInvoiceSupplementAttachments(store, invoice)
    .find((attachment) => attachment.id === targetId);
  if (!target) throw codedError('INVOICE_SUPPLEMENT_ATTACHMENT_NOT_FOUND');
  const review = normalizeSupplementAttachmentReviews(
    invoice.supplementAttachmentReviews
  )[target.id];
  if (review?.status !== 'rejected') {
    throw codedError('INVOICE_SUPPLEMENT_REPLACEMENT_NOT_ALLOWED');
  }
  return target;
}

export function recordInvoiceSupplementAttachment(store, context, {
  session,
  invoice,
  attachment,
  replacesAttachmentId
}) {
  const replacedAttachment = validateInvoiceSupplementReplacement(
    store,
    invoice,
    replacesAttachmentId
  );
  const response = replacedAttachment
    ? '替代资料已收到，等待财税人员重新核对。补传不代表审核通过。'
    : '资料已收到，等待财税人员人工核对。上传资料不代表审核通过。';
  const previousTime = new Date(session.messages?.at(-1)?.createdAt || 0).getTime();
  const userCreatedAt = new Date(Math.max(Date.now(), previousTime + 1));
  const invoiceAttachment = {
    ...attachment,
    invoiceId: invoice.id,
    supplementCycle: Number(invoice.supplementCycle || 1),
    reviewStatus: 'pending',
    reviewVersion: 1,
    ...(replacedAttachment ? { replacesAttachmentId: replacedAttachment.id } : {})
  };
  const userMessage = {
    id: newId('msg'),
    role: 'user',
    content: `补充开票资料：${invoiceAttachment.name}`,
    createdAt: userCreatedAt.toISOString(),
    toolCallIds: [],
    attachment: invoiceAttachment
  };
  const assistantMessage = {
    id: newId('msg'),
    role: 'assistant',
    content: response,
    createdAt: new Date(userCreatedAt.getTime() + 1).toISOString(),
    toolCallIds: []
  };

  session.messages = Array.isArray(session.messages) ? session.messages : [];
  session.messages.push(userMessage, assistantMessage);
  session.currentIntent = 'invoice';
  session.workflowState = '开票资料待人工核对';
  session.updatedAt = now();
  invoice.version = Number(invoice.version || 0) + 1;
  invoice.updatedAt = session.updatedAt;

  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  store.auditLogs.unshift({
    id: newId('audit'),
    tenantId: context.tenantId || context.organizationId,
    organizationId: context.organizationId,
    enterpriseId: session.enterpriseId,
    actorId: context.actorUserId,
    actorUserId: context.actorUserId,
    sessionId: session.id,
    action: replacedAttachment
      ? 'invoice:supplement_attachment_replaced'
      : 'invoice:supplement_attachment_uploaded',
    resourceType: 'invoice',
    resourceId: invoice.id,
    result: 'success',
    ipAddress: '',
    userAgent: '',
    detail: JSON.stringify({
      attachmentId: invoiceAttachment.id,
      attachmentName: invoiceAttachment.name,
      replacesAttachmentId: replacedAttachment?.id,
      replacesAttachmentName: replacedAttachment?.name,
      supplementCycle: invoiceAttachment.supplementCycle,
      mimeType: invoiceAttachment.mimeType,
      size: invoiceAttachment.size
    }),
    createdAt: now()
  });

  return {
    ok: true,
    intent: 'invoice',
    sessionId: session.id,
    response,
    invoice,
    attachment: invoiceAttachment
  };
}

function normalizeSupplementAttachmentReviews(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
