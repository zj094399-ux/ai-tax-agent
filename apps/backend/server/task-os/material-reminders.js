import crypto from 'node:crypto';

import {
  appendAuthorizationAudit,
  hasPermission,
  PERMISSIONS
} from '../security/access-context.js';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9:_-]{8,120}$/;

export function sendMaterialReminder(store, context, input = {}) {
  requirePermission(context, PERMISSIONS.CONVERSATION_WRITE);
  requirePermission(context, PERMISSIONS.TICKET_UPDATE);
  const task = (store.taxTasks || []).find((item) => (
    item.id === input.taskId
      && item.organizationId === context.organizationId
      && context.allowedEnterpriseIds?.includes(item.enterpriseId)
  ));
  if (!task) throw codedError('TAX_TASK_NOT_FOUND', 404);

  const idempotencyKey = String(input.idempotencyKey || '').trim();
  if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
    throw codedError('MATERIAL_REMINDER_IDEMPOTENCY_KEY_INVALID', 400);
  }
  const replay = findReminderByKey(store, context.organizationId, idempotencyKey);
  if (replay) {
    if (replay.message.taskId !== task.id || replay.session.enterpriseId !== task.enterpriseId) {
      throw codedError('MATERIAL_REMINDER_IDEMPOTENCY_CONFLICT', 409);
    }
    return reminderResult(replay.message, replay.session, true);
  }

  if (task.stateModelVersion !== 'v2'
    || task.stateV2?.mainStatus !== 'processing'
    || task.stateV2?.businessStage !== 'material_collection') {
    throw codedError('MATERIAL_REMINDER_TASK_NOT_COLLECTING', 409);
  }
  const conversation = resolveCustomerConversation(store, context, task);
  const timestamp = new Date().toISOString();
  const message = {
    id: `msg_${crypto.randomUUID()}`,
    role: 'assistant',
    content: '您好，本期资料收集正在进行，请登录客户工作台查看本期资料清单并补充尚缺资料。如已提交，请忽略本提醒。',
    taskId: task.id,
    actorUserId: context.actorUserId,
    createdBy: context.actorUserId,
    source: 'material_reminder',
    idempotencyKey,
    delivery: {
      channel: 'customer_portal',
      status: 'delivered',
      deliveredAt: timestamp
    },
    createdAt: timestamp
  };
  conversation.messages = Array.isArray(conversation.messages) ? conversation.messages : [];
  conversation.messages.push(message);
  conversation.updatedAt = timestamp;
  task.version = Number(task.version || 1) + 1;
  task.updatedAt = timestamp;
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: task.enterpriseId,
    action: 'material_reminder:sent',
    resourceType: 'tax_task',
    resourceId: task.id,
    result: 'success',
    details: {
      messageId: message.id,
      conversationId: conversation.id,
      channel: message.delivery.channel,
      deliveryStatus: message.delivery.status,
      idempotencyKey
    }
  });
  return { ...reminderResult(message, conversation, false), taskVersion: task.version };
}

function resolveCustomerConversation(store, context, task) {
  const candidates = (store.sessions || []).filter((session) => (
    session.organizationId === context.organizationId
      && session.enterpriseId === task.enterpriseId
      && session.status !== 'disabled'
      && Boolean(session.customerUserId)
  ));
  if (task.sessionId) {
    const linked = candidates.find((session) => session.id === task.sessionId);
    if (!linked) throw codedError('MATERIAL_REMINDER_CONVERSATION_NOT_FOUND', 409);
    return linked;
  }
  if (candidates.length > 1) throw codedError('MATERIAL_REMINDER_CONVERSATION_AMBIGUOUS', 409);
  if (!candidates.length) throw codedError('MATERIAL_REMINDER_CONVERSATION_NOT_FOUND', 409);
  return candidates[0];
}

function findReminderByKey(store, organizationId, idempotencyKey) {
  for (const session of store.sessions || []) {
    if (session.organizationId !== organizationId) continue;
    const message = (session.messages || []).find((item) => (
      item.source === 'material_reminder' && item.idempotencyKey === idempotencyKey
    ));
    if (message) return { message, session };
  }
  return null;
}

function reminderResult(message, conversation, replayed) {
  return {
    ok: true,
    message,
    replayed,
    delivery: {
      channel: message.delivery.channel,
      status: message.delivery.status,
      deliveredAt: message.delivery.deliveredAt,
      conversationId: conversation.id
    }
  };
}

function requirePermission(context, permission) {
  if (!hasPermission(context, permission)) throw codedError('PERMISSION_DENIED', 403);
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
