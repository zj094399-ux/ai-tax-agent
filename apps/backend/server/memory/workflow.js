import crypto from 'node:crypto';
import { PERMISSIONS } from '../db/statuses.js';
import {
  appendAuthorizationAudit,
  canAccessEnterprise,
  hasPermission
} from '../security/access-context.js';

const ALLOWED_KEYS = Object.freeze(['city', 'taxpayerType', 'industry']);

export function listMemory(store, context, payload) {
  if (payload?.scope === 'organization') {
    return listOrganizationMemories(store, context, payload);
  }
  const target = resolveTarget(store, context, payload);
  const memory = memoryFor(store, target.userId);
  return {
    ok: true,
    memory: memoryDTO(memory, target)
  };
}

export function updateMemory(store, context, payload) {
  const target = resolveTarget(store, context, payload);
  const key = ALLOWED_KEYS.includes(payload.key) ? payload.key : null;
  if (!key) throw codedError('MEMORY_KEY_INVALID');
  const value = String(payload.value || '').trim().slice(0, 120);
  if (!value) throw codedError('MEMORY_VALUE_REQUIRED');
  store.userMemories = store.userMemories || {};
  store.memoryEvents = Array.isArray(store.memoryEvents) ? store.memoryEvents : [];
  const memory = store.userMemories[target.userId] || {
    userId: target.userId,
    profile: {},
    items: [],
    version: 1,
    updatedAt: new Date().toISOString()
  };
  assertMemoryVersion(memory, payload.version);
  const beforeValue = memory.profile?.[key];
  memory.profile = { ...(memory.profile || {}), [key]: value };
  memory.items = [{
    id: `memory_${crypto.randomUUID()}`,
    key,
    value,
    source: 'manual_update',
    sessionId: payload.sessionId || null,
    createdAt: new Date().toISOString()
  }, ...(memory.items || [])].slice(0, memoryLimit(store));
  memory.version = Number(memory.version || 1) + 1;
  memory.updatedAt = new Date().toISOString();
  store.userMemories[target.userId] = memory;
  appendMemoryEvent(store, context, target, beforeValue === undefined ? 'created' : 'updated', {
    key,
    beforeValue,
    afterValue: value,
    sessionId: payload.sessionId
  });
  return { ok: true, memory };
}

export function deleteMemory(store, context, payload) {
  const target = resolveTarget(store, context, payload);
  const self = target.userId === context.actorUserId;
  if (!self && payload.confirmationText !== '确认删除记忆') {
    throw codedError('MEMORY_DELETE_CONFIRMATION_REQUIRED');
  }
  const key = ALLOWED_KEYS.includes(payload.key) ? payload.key : null;
  if (!key) throw codedError('MEMORY_KEY_INVALID');
  const memory = store.userMemories?.[target.userId];
  const beforeValue = memory?.profile?.[key];
  if (beforeValue === undefined) return { ok: true, deleted: false };
  assertMemoryVersion(memory, payload.version);
  delete memory.profile[key];
  memory.items = (memory.items || []).filter((item) => item.key !== key);
  memory.version = Number(memory.version || 1) + 1;
  memory.updatedAt = new Date().toISOString();
  appendMemoryEvent(store, context, target, 'deleted', {
    key,
    beforeValue,
    afterValue: undefined,
    sessionId: payload.sessionId
  });
  return { ok: true, deleted: true, memory };
}

function resolveTarget(store, context, payload) {
  if (!context) throw codedError('UNAUTHORIZED');
  const actor = (store.users || []).find((item) => item.id === context.actorUserId);
  const userId = String(payload.userId || context.actorUserId);
  const targetUser = (store.users || []).find((item) => item.id === userId);
  const enterpriseId = targetUser?.enterpriseId || payload.enterpriseId || actor?.enterpriseId;
  const self = userId === context.actorUserId;
  if (!targetUser
    || targetUser.organizationId !== context.organizationId
    || !enterpriseId
    || !canAccessEnterprise(store, context, enterpriseId)
    || (!self && !hasPermission(context, PERMISSIONS.MEMORY_MANAGE))) {
    appendAuthorizationAudit(store, {
      context,
      enterpriseId: enterpriseId || null,
      action: 'authorization:denied',
      resourceType: 'memory',
      resourceId: userId,
      details: { reason: 'MEMORY_NOT_FOUND' }
    });
    throw codedError('MEMORY_NOT_FOUND');
  }
  return { userId, enterpriseId };
}

function listOrganizationMemories(store, context, payload) {
  if (!context || !hasPermission(context, PERMISSIONS.MEMORY_MANAGE)
    || !(context.roles || []).some((role) => ['organization_admin', 'organization_owner'].includes(role))) {
    appendAuthorizationAudit(store, {
      context,
      enterpriseId: null,
      action: 'authorization:denied',
      resourceType: 'memory',
      resourceId: context?.organizationId || null,
      details: { reason: 'MEMORY_GOVERNANCE_ROLE_REQUIRED' }
    });
    throw codedError('MEMORY_GOVERNANCE_ROLE_REQUIRED');
  }
  const query = String(payload.query || '').trim().toLocaleLowerCase('zh-CN');
  const page = boundedInteger(payload.page, 1, 100000, 1);
  const pageSize = boundedInteger(payload.pageSize, 1, 50, 20);
  const enterpriseById = new Map((store.enterprises || [])
    .filter((item) => item.organizationId === context.organizationId && !item.deletedAt)
    .map((item) => [item.id, item]));
  const rows = (store.users || [])
    .filter((user) => user.organizationId === context.organizationId
      && user.enterpriseId
      && enterpriseById.has(user.enterpriseId)
      && user.status !== 'deleted')
    .map((user) => {
      const enterprise = enterpriseById.get(user.enterpriseId);
      const memory = memoryFor(store, user.id);
      return {
        userId: user.id,
        displayName: maskIdentity(user.displayName || user.username || user.id),
        enterpriseId: enterprise.id,
        enterpriseName: enterprise.name,
        status: user.status || 'active',
        memory: memoryDTO(memory, { userId: user.id, enterpriseId: enterprise.id })
      };
    })
    .filter((item) => !query
      || `${item.displayName} ${item.enterpriseName}`.toLocaleLowerCase('zh-CN').includes(query))
    .sort((left, right) => left.enterpriseName.localeCompare(right.enterpriseName, 'zh-CN'));
  const offset = (page - 1) * pageSize;
  return {
    ok: true,
    items: rows.slice(offset, offset + pageSize),
    total: rows.length,
    page,
    pageSize
  };
}

function memoryFor(store, userId) {
  const memory = store.userMemories?.[userId] || {
    userId,
    profile: {},
    items: [],
    version: 1,
    updatedAt: null
  };
  memory.version = Number(memory.version || 1);
  return memory;
}

function memoryDTO(memory, target) {
  return {
    userId: target.userId,
    enterpriseId: target.enterpriseId,
    profile: Object.fromEntries(ALLOWED_KEYS
      .filter((key) => memory.profile?.[key] !== undefined)
      .map((key) => [key, sanitizeMemoryValue(memory.profile[key])])),
    items: (memory.items || []).slice(0, 20).map((item) => ({
      id: item.id,
      key: item.key,
      value: sanitizeMemoryValue(item.value),
      source: item.source,
      createdAt: item.createdAt
    })),
    version: Number(memory.version || 1),
    updatedAt: memory.updatedAt || null
  };
}

function sanitizeMemoryValue(value) {
  return String(value || '')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[已脱敏邮箱]')
    .replace(/(?<!\d)1\d{10}(?!\d)/g, (phone) => `${phone.slice(0, 3)}****${phone.slice(-4)}`)
    .replace(/\b\d{15,18}[0-9Xx]\b/g, '[已脱敏证件号]')
    .slice(0, 120);
}

function maskIdentity(value) {
  return sanitizeMemoryValue(value).slice(0, 80);
}

function assertMemoryVersion(memory, supplied) {
  if (supplied === undefined || supplied === null || supplied === '') return;
  if (Number(supplied) !== Number(memory.version || 1)) throw codedError('MEMORY_VERSION_CONFLICT');
}

function boundedInteger(value, minimum, maximum, fallback) {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw codedError('MEMORY_PAGINATION_INVALID');
  }
  return parsed;
}

function appendMemoryEvent(store, context, target, action, {
  key,
  beforeValue,
  afterValue,
  sessionId
}) {
  const event = {
    id: `memory_event_${crypto.randomUUID()}`,
    organizationId: context.organizationId,
    enterpriseId: target.enterpriseId,
    userId: target.userId,
    actorUserId: context.actorUserId,
    action,
    memoryKey: key,
    beforeValue: beforeValue === undefined ? null : '[redacted]',
    afterValue: afterValue === undefined ? null : '[redacted]',
    sessionId: sessionId || null,
    createdAt: new Date().toISOString()
  };
  store.memoryEvents.unshift(event);
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: target.enterpriseId,
    action: `memory:${action}`,
    resourceType: 'memory',
    resourceId: target.userId,
    details: {
      memoryKey: key,
      beforePresent: beforeValue !== undefined,
      afterPresent: afterValue !== undefined
    }
  });
}

function memoryLimit(store) {
  return Math.max(1, Math.min(50, Number(store.settings?.memoryConfig?.maxUserMemoryItems || 20)));
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
