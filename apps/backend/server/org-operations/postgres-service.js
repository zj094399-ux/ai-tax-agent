import { buildTrustedAccessContext, hasPermission, PERMISSIONS } from '../security/access-context.js';
import { buildAgentEvaluationMetrics } from '../agent-evaluation/service.js';
import {
  actOnEnterpriseServiceException,
  assignEnterpriseServiceOwner,
  transitionEnterpriseCustomerLifecycle,
  updateEnterpriseBillingFacts,
  updateEnterpriseServiceProfile
} from './service.js';

export class PostgresOrgOperationsService {
  constructor(repository, authService) {
    this.repository = repository;
    this.authService = authService;
  }

  async assignOwner(token, input) {
    return this.mutate(token, input, assignEnterpriseServiceOwner);
  }

  async updateService(token, input) {
    return this.mutate(token, input, updateEnterpriseServiceProfile);
  }

  async updateBilling(token, input) {
    return this.mutate(token, input, updateEnterpriseBillingFacts);
  }

  async transitionLifecycle(token, input) {
    return this.mutate(token, input, transitionEnterpriseCustomerLifecycle);
  }

  async actOnException(token, input) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw codedError('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    const store = await this.repository.loadEnterpriseMutationStore(actor.organizationId, input.enterpriseId);
    const context = buildTrustedAccessContext(store, actor, authenticated.session.id);
    if (!context || !hasPermission(context, PERMISSIONS.EXECUTION_MANAGE)) throw codedError('PERMISSION_DENIED', 403);
    const previousAccessUserIds = store.userEnterpriseAccess.map((row) => row.userId);
    const expectedVersion = Number(input.version);
    let result;
    try {
      result = actOnEnterpriseServiceException(store, context, input);
    } catch (error) {
      if (error.code === 'ORG_OPERATION_VERSION_CONFLICT' || error.message === 'ORG_OPERATION_VERSION_CONFLICT') {
        throw codedError('STORE_VERSION_CONFLICT', 409);
      }
      throw error;
    }
    await this.repository.persistEnterpriseMutation({
      organizationId: context.organizationId,
      enterprise: result.enterprise,
      expectedVersion,
      accessRows: store.userEnterpriseAccess,
      previousAccessUserIds,
      auditRows: store.auditLogs
    });
    return result;
  }

  async agentMetrics(token) {
    const actor = await this.requireAdmin(token);
    const runs = await this.repository.loadAgentEvaluations(actor.organizationId);
    return buildAgentEvaluationMetrics({ agentRunEvaluations: runs, efficiencyEvents: [] }, {
      organizationId: actor.organizationId,
      roles: actor.roles || [],
      permissions: actor.permissions || [],
      allowedEnterpriseIds: [...new Set(runs.map((run) => run.enterpriseId).filter(Boolean))]
    });
  }

  async overview(token, options = {}) {
    const actor = await this.requireAdmin(token);
    const data = await this.repository.loadOverview(actor.organizationId, options);
    const customers = data.customerRows.map(mapCustomer);
    const team = data.teamRows.map((row) => ({
      userId: row.user_id,
      name: row.display_name,
      positionLabel: row.role_label || '',
      assignedCustomerCount: Number(row.assigned_customer_count || 0),
      openTaskCount: Number(row.open_task_count || 0),
      overdueTaskCount: Number(row.overdue_task_count || 0),
      riskCount: Number(row.risk_count || 0),
      assignedEnterpriseIds: arrayValue(row.assigned_enterprise_ids)
    }));
    const metric = data.metricRow || {};
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      organizationId: actor.organizationId,
      customers,
      team,
      approvals: data.approvalRows.map(mapApproval),
      pagination: data.pagination,
      metrics: {
        serviceCustomerCount: Number(metric.service_customer_count || 0),
        pendingTaskCount: Number(metric.pending_task_count || 0),
        riskCustomerCount: Number(metric.risk_customer_count || 0),
        overdueCustomerCount: Number(metric.overdue_customer_count || 0),
        unassignedCustomerCount: Number(metric.unassigned_customer_count || 0),
        pendingApprovalCount: Number(metric.pending_approval_count || 0),
        trace: {
          customerIds: customers.map((item) => item.enterpriseId),
          riskCustomerIds: customers.filter((item) => item.riskCount > 0).map((item) => item.enterpriseId),
          overdueCustomerIds: customers.filter((item) => item.overdueTaskCount > 0).map((item) => item.enterpriseId),
          unassignedCustomerIds: customers.filter((item) => !item.responsibleUserId).map((item) => item.enterpriseId),
          approvalIds: data.approvalRows.map((item) => item.id)
        }
      }
    };
  }

  async mutate(token, input, operation) {
    const authenticated = await this.authService.authenticate(token);
    const actor = await this.requireAdmin(token, authenticated);
    const store = await this.repository.loadEnterpriseMutationStore(actor.organizationId, input.enterpriseId);
    const context = buildTrustedAccessContext(store, actor, authenticated.session.id);
    if (!context || !hasPermission(context, PERMISSIONS.USER_MANAGE)) throw codedError('PERMISSION_DENIED', 403);
    const previousAccessUserIds = store.userEnterpriseAccess.map((row) => row.userId);
    const expectedVersion = Number(input.version);
    let result;
    try {
      result = operation(store, context, input);
    } catch (error) {
      if (error.code === 'ORG_OPERATION_VERSION_CONFLICT' || error.message === 'ORG_OPERATION_VERSION_CONFLICT') {
        throw codedError('STORE_VERSION_CONFLICT', 409);
      }
      throw error;
    }
    await this.repository.persistEnterpriseMutation({
      organizationId: context.organizationId,
      enterprise: result.enterprise,
      expectedVersion,
      accessRows: store.userEnterpriseAccess,
      previousAccessUserIds,
      auditRows: store.auditLogs
    });
    return result;
  }

  async requireAdmin(token, existing = null) {
    const authenticated = existing || await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw codedError('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw codedError('PASSWORD_CHANGE_REQUIRED', 403);
    if (!actor.roles?.includes('organization_admin') || !hasPermission({ permissions: actor.permissions }, PERMISSIONS.USER_MANAGE)) {
      throw codedError('PERMISSION_DENIED', 403);
    }
    return actor;
  }
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}

function mapCustomer(row) {
  const metadata = parseObject(row.metadata);
  const materials = arrayValue(metadata.materialChecklist);
  const missing = materials.filter((item) => ['missing', 'rejected'].includes(item.status));
  const openTaskCount = Number(row.open_task_count || 0);
  const overdue = Boolean(metadata.dueAt && new Date(metadata.dueAt).getTime() < Date.now() && openTaskCount > 0);
  const casePayload = parseObject(row.current_case_payload);
  return {
    enterpriseId: row.id,
    name: row.name,
    status: row.status,
    responsibleUserId: metadata.responsibleUserId || null,
    responsibleUserName: row.responsible_user_name || null,
    collaboratorUserIds: arrayValue(metadata.collaboratorUserIds),
    collaboratorNames: arrayValue(metadata.collaboratorUserIds),
    assignmentEffectiveAt: metadata.assignmentEffectiveAt || null,
    operationVersion: Number(metadata.operationVersion || 1),
    servicePeriod: metadata.servicePeriod || null,
    materialChecklist: materials,
    serviceCadence: metadata.serviceCadence || 'monthly',
    planStatus: metadata.planStatus || 'draft',
    filingRequired: Boolean(metadata.filingRequired),
    customerLifecycle: metadata.customerLifecycle || null,
    serviceExceptions: arrayValue(metadata.serviceExceptions),
    materialSummary: {
      total: materials.length,
      received: materials.filter((item) => item.status === 'received').length,
      missing: materials.filter((item) => item.status === 'missing').length,
      rejected: materials.filter((item) => item.status === 'rejected').length
    },
    dueAt: metadata.dueAt || null,
    currentStage: row.current_stage || 'no_active_case',
    blockedBy: missing.map((item) => item.label),
    nextAction: String(casePayload.nextAction || (missing[0] ? `补充${missing[0].label}` : '查看服务进度')).slice(0, 160),
    openTaskCount,
    overdueTaskCount: overdue ? openTaskCount : 0,
    riskCount: Number(row.risk_count || 0),
    serviceContract: metadata.serviceContract || null,
    receivable: metadata.receivable || null,
    payments: arrayValue(metadata.payments),
    payment: metadata.payment || null,
    assignmentHistory: arrayValue(metadata.assignmentHistory)
  };
}

function mapApproval(row) {
  return {
    id: row.id,
    enterpriseId: row.enterprise_id,
    status: row.status,
    businessType: row.business_type,
    businessId: row.business_id,
    submittedBy: row.submitted_by,
    reviewedBy: row.reviewed_by,
    reviewComment: row.review_comment,
    version: Number(row.version || 1),
    createdAt: row.created_at,
    approvalSource: row.approval_source
  };
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function arrayValue(value) {
  return Array.isArray(value) ? value : [];
}
