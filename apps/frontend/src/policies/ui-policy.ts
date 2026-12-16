import type { AuditRecord, Task, UserRole } from '@/types';
import { roleToProjection } from './action-policy';
import { getNavigationItems } from './navigation-policy';

export type Space = 'customer' | 'internal' | 'platform';

export type RoleProjection =
  | 'customer'
  | 'operator'
  | 'reviewer'
  | 'org_admin'
  | 'platform_admin';

export type DisplayMode = 'focus' | 'inspect' | 'audit';

export type FieldVisibility = {
  summary: boolean;
  flow: boolean;
  work: boolean;
  evidence: boolean;
  timeline: boolean;
  internalReview: boolean;
  aiTrace: boolean;
  auditSensitiveFields: boolean;
};

export type UiPolicyContext = {
  space: Space;
  projection: RoleProjection;
  displayMode: DisplayMode;
};

const fieldVisibilityByProjection: Record<RoleProjection, FieldVisibility> = {
  customer: {
    summary: true,
    flow: true,
    work: false,
    evidence: true,
    timeline: false,
    internalReview: false,
    aiTrace: false,
    auditSensitiveFields: false
  },
  operator: {
    summary: true,
    flow: true,
    work: true,
    evidence: true,
    timeline: true,
    internalReview: true,
    aiTrace: true,
    auditSensitiveFields: false
  },
  reviewer: {
    summary: true,
    flow: true,
    work: true,
    evidence: true,
    timeline: true,
    internalReview: true,
    aiTrace: true,
    auditSensitiveFields: true
  },
  org_admin: {
    summary: true,
    flow: true,
    work: false,
    evidence: false,
    timeline: true,
    internalReview: false,
    aiTrace: false,
    auditSensitiveFields: false
  },
  platform_admin: {
    summary: true,
    flow: true,
    work: false,
    evidence: false,
    timeline: true,
    internalReview: false,
    aiTrace: false,
    auditSensitiveFields: true
  }
};

export function buildUiPolicyContext(input: {
  space: Space;
  role?: UserRole;
  projection?: RoleProjection;
  displayMode?: DisplayMode;
}): UiPolicyContext {
  return {
    space: input.space,
    projection: input.projection ?? (input.role ? roleToProjection(input.role) : projectionForSpace(input.space)),
    displayMode: input.displayMode ?? 'focus'
  };
}

export function projectionForSpace(space: Space): RoleProjection {
  const map: Record<Space, RoleProjection> = {
    customer: 'customer',
    internal: 'operator',
    platform: 'platform_admin'
  };

  return map[space];
}

export function getFieldVisibility(context: UiPolicyContext): FieldVisibility {
  const base = fieldVisibilityByProjection[context.projection];
  if (context.displayMode === 'focus') {
    return {
      ...base,
      timeline: base.timeline && context.projection !== 'operator',
      aiTrace: false
    };
  }
  if (context.displayMode === 'audit') {
    return {
      ...base,
      flow: true,
      timeline: base.timeline,
      auditSensitiveFields: base.auditSensitiveFields
    };
  }
  return base;
}

export function redactAuditRecord(record: AuditRecord, context: UiPolicyContext): AuditRecord {
  if (getFieldVisibility(context).auditSensitiveFields) return record;
  return {
    ...record,
    actorUserId: undefined,
    requestId: 'redacted',
    failureReason: record.failureReason ? '已脱敏' : undefined,
    modelLabel: undefined
  };
}

export function filterCustomerTaskSnapshot(task: Task): Task {
  return {
    ...task,
    aiRun: {
      ...task.aiRun,
      modelLabel: '人工确认流程',
      steps: [],
      outputs: task.aiRun.outputs.filter((output) => output.requiresHumanReview)
    },
    review: {
      ...task.review,
      reviewerUserId: undefined,
      comment: undefined,
      startedAt: undefined,
      completedAt: undefined
    },
    timeline: task.timeline.filter((event) => ['created', 'queued', 'completed', 'archived', 'risk', 'rejected'].includes(event.status))
  };
}

export function getUiNavigation(context: UiPolicyContext) {
  return getNavigationItems(context.projection);
}

export function isTenantScopedTo<T extends { tenantId: string }>(item: T | undefined, tenantId: string): boolean {
  return Boolean(item && item.tenantId === tenantId);
}

export function filterByTenantScope<T extends { tenantId: string }>(items: T[], tenantId: string): T[] {
  return items.filter((item) => item.tenantId === tenantId);
}

export function filterByTenantOrGlobalScope<T extends { tenantId?: string }>(items: T[], tenantId: string): T[] {
  return items.filter((item) => !item.tenantId || item.tenantId === tenantId);
}

export function countTenantsWithScopedItems<T extends { tenantId: string }>(
  tenants: Array<{ id: string }>,
  items: T[]
): number {
  return tenants.filter((tenant) => items.some((item) => item.tenantId === tenant.id)).length;
}
