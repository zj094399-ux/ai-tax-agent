import crypto from 'node:crypto';
import { appendAuthorizationAudit, canAccessEnterprise } from '../security/access-context.js';

const MATERIAL_STATUSES = new Set([
  'missing',
  'received',
  'pending_verification',
  'rejected',
  'archived',
  'not_required'
]);
const CONTRACT_STATUSES = new Set(['draft', 'active', 'expired', 'terminated']);
const RECEIVABLE_STATUSES = new Set(['pending', 'partial', 'paid', 'overdue', 'void']);
const SERVICE_CADENCES = new Set(['monthly', 'quarterly', 'annual', 'ad_hoc']);
const SERVICE_PLAN_STATUSES = new Set(['draft', 'collecting_materials', 'ready', 'processing', 'completed', 'archived']);
const CUSTOMER_LIFECYCLE_STAGES = new Set([
  'acceptance_assessment',
  'accepted',
  'profile_ready',
  'handover_pending',
  'service_ready',
  'service_active',
  'paused',
  'terminated',
  'archived'
]);
const CUSTOMER_LIFECYCLE_TRANSITIONS = Object.freeze({
  acceptance_assessment: new Set(['accepted', 'terminated']),
  accepted: new Set(['profile_ready', 'terminated']),
  profile_ready: new Set(['handover_pending', 'terminated']),
  handover_pending: new Set(['service_ready', 'terminated']),
  service_ready: new Set(['service_active', 'handover_pending', 'terminated']),
  service_active: new Set(['paused', 'terminated']),
  paused: new Set(['service_active', 'terminated']),
  terminated: new Set(['archived']),
  archived: new Set()
});
const HANDOVER_ITEM_STATUSES = new Set(['pending', 'received', 'verified', 'rejected', 'not_required']);
const EXCEPTION_ACTIONS = new Set(['create', 'assign', 'wait', 'resolve', 'review', 'close', 'reopen']);
const EXCEPTION_STATUSES = new Set([
  'open',
  'assigned',
  'waiting_customer',
  'waiting_manual',
  'resolved',
  'reviewed',
  'closed'
]);

export function assignEnterpriseServiceOwner(store, context, input = {}) {
  assertOrganizationAdmin(context);
  const enterprise = findEnterprise(store, context, input.enterpriseId);
  assertVersion(enterprise, input.version);
  const responsibleUser = findServiceUser(store, context, input.responsibleUserId, 'SERVICE_OWNER_NOT_FOUND');
  const collaboratorUserIds = uniqueStrings(input.collaboratorUserIds || []);
  const collaborators = collaboratorUserIds.map((userId) => findServiceUser(
    store,
    context,
    userId,
    'SERVICE_COLLABORATOR_NOT_FOUND'
  ));
  if (collaborators.some((user) => user.id === responsibleUser.id)) {
    throw codedError('SERVICE_OWNER_CANNOT_BE_COLLABORATOR');
  }
  const effectiveAt = isoTime(input.effectiveAt, 'ASSIGNMENT_EFFECTIVE_AT');
  const reason = requiredText(input.reason, 'ASSIGNMENT_REASON', 300);
  normalizeEnterpriseOperationProfile(enterprise);
  const event = {
    id: newId('enterprise_assignment_event'),
    organizationId: context.organizationId,
    enterpriseId: enterprise.id,
    previousResponsibleUserId: enterprise.responsibleUserId || null,
    nextResponsibleUserId: responsibleUser.id,
    previousCollaboratorUserIds: [...enterprise.collaboratorUserIds],
    nextCollaboratorUserIds: collaborators.map((user) => user.id),
    actorUserId: context.actorUserId,
    reason,
    effectiveAt,
    createdAt: now()
  };
  updateAssignmentAccess(store, context, enterprise.id, event);
  enterprise.responsibleUserId = responsibleUser.id;
  enterprise.collaboratorUserIds = event.nextCollaboratorUserIds;
  enterprise.assignmentEffectiveAt = effectiveAt;
  enterprise.assignmentHistory = [...enterprise.assignmentHistory, event];
  enterprise.operationVersion += 1;
  enterprise.updatedAt = now();
  appendAudit(store, context, enterprise, 'org:enterprise_owner_assigned', {
    previousResponsibleUserId: event.previousResponsibleUserId,
    nextResponsibleUserId: event.nextResponsibleUserId,
    collaboratorUserIds: event.nextCollaboratorUserIds,
    reason,
    effectiveAt
  });
  return { ok: true, enterprise, assignmentEvent: event };
}

export function updateEnterpriseServiceProfile(store, context, input = {}) {
  assertOrganizationAdmin(context);
  const enterprise = findEnterprise(store, context, input.enterpriseId);
  assertVersion(enterprise, input.version);
  normalizeEnterpriseOperationProfile(enterprise);
  const servicePeriod = normalizeServicePeriod(input.servicePeriod);
  const materialChecklist = normalizeMaterialChecklist(input.materialChecklist || []);
  const dueAt = input.dueAt ? isoTime(input.dueAt, 'SERVICE_DUE_AT') : null;
  const serviceCadence = input.serviceCadence === undefined
    ? enterprise.serviceCadence
    : normalizeServiceCadence(input.serviceCadence);
  const planStatus = input.planStatus === undefined
    ? enterprise.planStatus
    : normalizeServicePlanStatus(input.planStatus);
  const filingRequired = input.filingRequired === undefined
    ? enterprise.filingRequired
    : Boolean(input.filingRequired);
  const before = {
    servicePeriod: enterprise.servicePeriod,
    materialChecklist: enterprise.materialChecklist,
    dueAt: enterprise.dueAt,
    serviceCadence: enterprise.serviceCadence,
    planStatus: enterprise.planStatus,
    filingRequired: enterprise.filingRequired
  };
  enterprise.servicePeriod = servicePeriod;
  enterprise.materialChecklist = materialChecklist;
  enterprise.dueAt = dueAt;
  enterprise.serviceCadence = serviceCadence;
  enterprise.planStatus = planStatus;
  enterprise.filingRequired = filingRequired;
  enterprise.operationVersion += 1;
  enterprise.updatedAt = now();
  appendAudit(store, context, enterprise, 'org:enterprise_service_profile_updated', {
    before,
    after: { servicePeriod, materialChecklist, dueAt, serviceCadence, planStatus, filingRequired }
  });
  return { ok: true, enterprise };
}

export function transitionEnterpriseCustomerLifecycle(store, context, input = {}) {
  assertOrganizationAdmin(context);
  const enterprise = findEnterprise(store, context, input.enterpriseId);
  assertVersion(enterprise, input.version);
  normalizeEnterpriseOperationProfile(enterprise);
  const current = enterprise.customerLifecycle;
  const nextStage = enumSetText(input.nextStage, CUSTOMER_LIFECYCLE_STAGES, 'CUSTOMER_LIFECYCLE_STAGE');
  if (!CUSTOMER_LIFECYCLE_TRANSITIONS[current.stage]?.has(nextStage)) {
    throw codedError('CUSTOMER_LIFECYCLE_TRANSITION_INVALID');
  }
  const reason = requiredText(input.reason, 'CUSTOMER_LIFECYCLE_REASON', 300);
  const handoverChecklist = input.handoverChecklist === undefined
    ? current.handoverChecklist
    : normalizeHandoverChecklist(input.handoverChecklist);
  const confirmations = {
    contractConfirmed: Boolean(input.contractConfirmed ?? current.confirmations.contractConfirmed),
    feeConfirmed: Boolean(input.feeConfirmed ?? current.confirmations.feeConfirmed),
    taxProfileConfirmed: Boolean(input.taxProfileConfirmed ?? current.confirmations.taxProfileConfirmed),
    authorizationConfirmed: Boolean(input.authorizationConfirmed ?? current.confirmations.authorizationConfirmed),
    responsibleUserConfirmed: Boolean(input.responsibleUserConfirmed ?? current.confirmations.responsibleUserConfirmed)
  };
  if (nextStage === 'service_ready' || nextStage === 'service_active') {
    assertCustomerReadyForService(enterprise, handoverChecklist, confirmations);
  }
  const event = {
    id: newId('customer_lifecycle_event'),
    fromStage: current.stage,
    toStage: nextStage,
    actorUserId: context.actorUserId,
    reason,
    createdAt: now()
  };
  enterprise.customerLifecycle = {
    stage: nextStage,
    riskLevel: enumText(input.riskLevel ?? current.riskLevel, ['low', 'medium', 'high'], 'CUSTOMER_RISK_LEVEL'),
    riskReason: text(input.riskReason ?? current.riskReason, 300),
    confirmations,
    handoverChecklist,
    history: [...current.history, event],
    updatedAt: event.createdAt
  };
  enterprise.operationVersion += 1;
  enterprise.updatedAt = event.createdAt;
  appendAudit(store, context, enterprise, 'org:customer_lifecycle_transitioned', {
    fromStage: event.fromStage,
    toStage: event.toStage,
    reason,
    confirmationKeys: Object.entries(confirmations).filter(([, value]) => value).map(([key]) => key),
    handoverItemCount: handoverChecklist.length
  });
  return { ok: true, enterprise, lifecycleEvent: event };
}

export function actOnEnterpriseServiceException(store, context, input = {}) {
  assertOrganizationServiceStaff(context);
  const enterprise = findEnterprise(store, context, input.enterpriseId);
  assertVersion(enterprise, input.version);
  normalizeEnterpriseOperationProfile(enterprise);
  const action = enumSetText(input.action, EXCEPTION_ACTIONS, 'SERVICE_EXCEPTION_ACTION');
  const reason = requiredText(input.reason, 'SERVICE_EXCEPTION_REASON', 500);
  const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs || []);
  const exceptions = [...enterprise.serviceExceptions];
  let exception;
  if (action === 'create') {
    requireServiceExceptionEvidence(action, evidenceRefs);
    exception = {
      id: newId('service_exception'),
      sourceType: enumText(input.sourceType, ['customer', 'material', 'task', 'accounting', 'filing', 'external'], 'SERVICE_EXCEPTION_SOURCE_TYPE'),
      sourceId: requiredText(input.sourceId, 'SERVICE_EXCEPTION_SOURCE_ID', 120),
      title: requiredText(input.title, 'SERVICE_EXCEPTION_TITLE', 160),
      severity: enumText(input.severity, ['low', 'medium', 'high', 'critical'], 'SERVICE_EXCEPTION_SEVERITY'),
      status: 'open',
      responsibleUserId: null,
      evidenceRefs,
      reviewRequired: ['high', 'critical'].includes(input.severity),
      history: []
    };
    exceptions.push(exception);
  } else {
    const id = requiredText(input.exceptionId, 'SERVICE_EXCEPTION_ID', 120);
    exception = exceptions.find((item) => item.id === id);
    if (!exception) throw codedError('SERVICE_EXCEPTION_NOT_FOUND');
    assertServiceExceptionAction(exception, action, context);
    requireServiceExceptionEvidence(action, evidenceRefs);
  }
  applyServiceExceptionAction(store, context, exception, action, { ...input, evidenceRefs });
  const event = {
    id: newId('service_exception_event'),
    action,
    status: exception.status,
    actorUserId: context.actorUserId,
    reason,
    evidenceRefs,
    createdAt: now()
  };
  exception.history = [...exception.history, event];
  exception.updatedAt = event.createdAt;
  enterprise.serviceExceptions = exceptions;
  enterprise.operationVersion += 1;
  enterprise.updatedAt = event.createdAt;
  appendAudit(store, context, enterprise, 'org:service_exception_actioned', {
    exceptionId: exception.id,
    action,
    status: exception.status,
    severity: exception.severity,
    reason,
    evidenceCount: event.evidenceRefs.length
  });
  return { ok: true, enterprise, exception, exceptionEvent: event };
}

export function updateEnterpriseBillingFacts(store, context, input = {}) {
  assertOrganizationAdmin(context);
  const enterprise = findEnterprise(store, context, input.enterpriseId);
  assertVersion(enterprise, input.version);
  normalizeEnterpriseOperationProfile(enterprise);

  const nextContract = input.serviceContract === undefined
    ? enterprise.serviceContract
    : normalizeServiceContract(input.serviceContract);
  const nextReceivable = input.receivable === undefined
    ? enterprise.receivable
    : normalizeReceivable(input.receivable);
  const nextPayments = [...enterprise.payments];
  let duplicate = false;
  if (input.payment !== undefined) {
    const payment = normalizePayment(input.payment);
    if (!nextReceivable || payment.receivableId !== nextReceivable.receivableId) {
      throw codedError('PAYMENT_RECEIVABLE_NOT_FOUND');
    }
    const existing = nextPayments.find((item) => item.paymentId === payment.paymentId);
    if (existing) duplicate = true;
    else nextPayments.push(payment);
  }
  const settledReceivable = nextReceivable
    ? settleReceivable(nextReceivable, nextPayments)
    : null;
  const before = {
    serviceContract: enterprise.serviceContract,
    receivable: enterprise.receivable,
    paymentCount: enterprise.payments.length
  };
  enterprise.serviceContract = nextContract;
  enterprise.receivable = settledReceivable;
  enterprise.payments = nextPayments;
  enterprise.payment = nextPayments.at(-1) || null;
  enterprise.operationVersion += 1;
  enterprise.updatedAt = now();
  appendAudit(store, context, enterprise, 'org:enterprise_billing_updated', {
    before,
    after: {
      serviceContractId: nextContract?.contractId || null,
      receivableId: settledReceivable?.receivableId || null,
      receivableStatus: settledReceivable?.status || null,
      paymentCount: nextPayments.length
    }
  });
  return { ok: true, duplicate, enterprise };
}

export function buildOrganizationOperationsSnapshot(store, context) {
  assertOrganizationAdmin(context);
  const users = (store.users || []).filter((user) => {
    return user.organizationId === context.organizationId
      && user.status !== 'disabled'
      && !user.roles?.includes('system_admin')
      && !user.roles?.includes('enterprise_user');
  });
  const userById = new Map(users.map((user) => [user.id, user]));
  const enterprises = (store.enterprises || []).filter((enterprise) => {
    return enterprise.organizationId === context.organizationId
      && canAccessEnterprise(store, context, enterprise.id);
  });
  const customers = enterprises.map((enterprise) => {
    normalizeEnterpriseOperationProfile(enterprise);
    const tasks = (store.taxTasks || []).filter((task) => task.organizationId === context.organizationId
      && task.enterpriseId === enterprise.id);
    const openTasks = tasks.filter((task) => !['done', 'completed_with_evidence', 'cancelled'].includes(task.status));
    const cases = (store.businessCases || []).filter((item) => item.organizationId === context.organizationId
      && item.enterpriseId === enterprise.id)
      .sort(sortUpdatedDesc);
    const risks = (store.businessAlerts || []).filter((item) => item.organizationId === context.organizationId
      && item.enterpriseId === enterprise.id
      && !['resolved', 'closed'].includes(item.status));
    const materialSummary = summarizeMaterials(enterprise.materialChecklist);
    const missingMaterials = enterprise.materialChecklist.filter((item) => ['missing', 'rejected'].includes(item.status));
    const currentCase = cases[0] || null;
    return {
      enterpriseId: enterprise.id,
      name: enterprise.name,
      status: enterprise.status,
      responsibleUserId: enterprise.responsibleUserId,
      responsibleUserName: userById.get(enterprise.responsibleUserId)?.name || null,
      collaboratorUserIds: [...enterprise.collaboratorUserIds],
      collaboratorNames: enterprise.collaboratorUserIds.map((id) => userById.get(id)?.name || id),
      assignmentEffectiveAt: enterprise.assignmentEffectiveAt,
      operationVersion: enterprise.operationVersion,
      servicePeriod: enterprise.servicePeriod,
      materialChecklist: enterprise.materialChecklist,
      materialSummary,
      serviceCadence: enterprise.serviceCadence,
      planStatus: enterprise.planStatus,
      filingRequired: enterprise.filingRequired,
      customerLifecycle: enterprise.customerLifecycle,
      serviceExceptions: enterprise.serviceExceptions,
      dueAt: enterprise.dueAt,
      currentStage: currentCase?.status || (openTasks[0]?.status ?? 'no_active_case'),
      blockedBy: missingMaterials.map((item) => item.label),
      nextAction: text(currentCase?.payload?.nextAction, 160)
        || (missingMaterials[0] ? `补充${missingMaterials[0].label}` : '查看服务进度'),
      openTaskCount: openTasks.length,
      overdueTaskCount: enterprise.dueAt && new Date(enterprise.dueAt).getTime() < Date.now() && openTasks.length > 0 ? openTasks.length : 0,
      riskCount: risks.length,
      serviceContract: enterprise.serviceContract,
      receivable: enterprise.receivable,
      payments: enterprise.payments,
      payment: enterprise.payment,
      assignmentHistory: enterprise.assignmentHistory
    };
  });
  const customerByOwner = new Map();
  for (const customer of customers) {
    if (!customer.responsibleUserId) continue;
    const rows = customerByOwner.get(customer.responsibleUserId) || [];
    rows.push(customer);
    customerByOwner.set(customer.responsibleUserId, rows);
  }
  const team = users.map((user) => {
    const assigned = customerByOwner.get(user.id) || [];
    return {
      userId: user.id,
      name: user.name,
      positionLabel: user.positionLabel || user.roleLabel || '',
      assignedCustomerCount: assigned.length,
      openTaskCount: assigned.reduce((total, customer) => total + customer.openTaskCount, 0),
      overdueTaskCount: assigned.reduce((total, customer) => total + customer.overdueTaskCount, 0),
      riskCount: assigned.reduce((total, customer) => total + customer.riskCount, 0),
      assignedEnterpriseIds: assigned.map((customer) => customer.enterpriseId)
    };
  });
  const allowedEnterpriseIds = new Set(customers.map((customer) => customer.enterpriseId));
  const approvals = [
    ...(store.approvals || []).map((item) => ({ ...item, approvalSource: 'business_approval' })),
    ...(store.approvalRequests || []).map((item) => ({ ...item, approvalSource: 'execution_control' }))
  ].filter((item) => item.organizationId === context.organizationId
    && allowedEnterpriseIds.has(item.enterpriseId));
  const riskCustomerIds = customers.filter((item) => item.riskCount > 0).map((item) => item.enterpriseId);
  const overdueCustomerIds = customers.filter((item) => item.overdueTaskCount > 0).map((item) => item.enterpriseId);
  const unassignedCustomerIds = customers.filter((item) => !item.responsibleUserId).map((item) => item.enterpriseId);
  return {
    ok: true,
    generatedAt: now(),
    organizationId: context.organizationId,
    customers,
    team,
    approvals,
    metrics: {
      serviceCustomerCount: customers.filter((item) => item.status === 'active').length,
      pendingTaskCount: customers.reduce((total, item) => total + item.openTaskCount, 0),
      riskCustomerCount: riskCustomerIds.length,
      overdueCustomerCount: overdueCustomerIds.length,
      unassignedCustomerCount: unassignedCustomerIds.length,
      pendingApprovalCount: approvals.filter((item) => ['pending', 'pending_review'].includes(item.status || item.currentState)).length,
      trace: {
        customerIds: customers.map((item) => item.enterpriseId),
        riskCustomerIds,
        overdueCustomerIds,
        unassignedCustomerIds,
        approvalIds: approvals.map((item) => item.id || item.approvalRequestId)
      }
    }
  };
}

function findEnterprise(store, context, enterpriseId) {
  const id = requiredText(enterpriseId, 'ENTERPRISE_ID', 100);
  const enterprise = (store.enterprises || []).find((item) => item.id === id);
  if (!enterprise || enterprise.organizationId !== context.organizationId
    || !canAccessEnterprise(store, context, enterprise.id)) {
    throw codedError('ENTERPRISE_NOT_FOUND');
  }
  normalizeEnterpriseOperationProfile(enterprise);
  return enterprise;
}

function findServiceUser(store, context, userId, errorCode) {
  const id = requiredText(userId, 'SERVICE_USER_ID', 100);
  const user = (store.users || []).find((item) => item.id === id);
  if (!user || user.organizationId !== context.organizationId || user.status === 'disabled'
    || user.roles?.includes('system_admin') || user.roles?.includes('enterprise_user')) {
    throw codedError(errorCode);
  }
  return user;
}

function updateAssignmentAccess(store, context, enterpriseId, event) {
  store.userEnterpriseAccess = Array.isArray(store.userEnterpriseAccess) ? store.userEnterpriseAccess : [];
  const nextUserIds = new Set([event.nextResponsibleUserId, ...event.nextCollaboratorUserIds]);
  if (event.previousResponsibleUserId && !nextUserIds.has(event.previousResponsibleUserId)) {
    const previousUser = (store.users || []).find((user) => user.id === event.previousResponsibleUserId);
    if (!previousUser?.roles?.includes('organization_admin')) {
      store.userEnterpriseAccess = store.userEnterpriseAccess.filter((access) => {
        return !(access.organizationId === context.organizationId
          && access.enterpriseId === enterpriseId
          && access.userId === event.previousResponsibleUserId);
      });
    }
  }
  for (const userId of nextUserIds) {
    const existing = store.userEnterpriseAccess.find((access) => {
      return access.organizationId === context.organizationId
        && access.enterpriseId === enterpriseId
        && access.userId === userId;
    });
    if (existing) {
      if (userId === event.nextResponsibleUserId && existing.accessLevel === 'read') existing.accessLevel = 'write';
      continue;
    }
    store.userEnterpriseAccess.push({
      id: newId('access'),
      organizationId: context.organizationId,
      userId,
      enterpriseId,
      accessLevel: userId === event.nextResponsibleUserId ? 'write' : 'read',
      createdAt: now(),
      createdBy: context.actorUserId
    });
  }
}

function normalizeEnterpriseOperationProfile(enterprise) {
  enterprise.responsibleUserId = enterprise.responsibleUserId || null;
  enterprise.collaboratorUserIds = uniqueStrings(enterprise.collaboratorUserIds || []);
  enterprise.assignmentEffectiveAt = enterprise.assignmentEffectiveAt || null;
  enterprise.assignmentHistory = Array.isArray(enterprise.assignmentHistory) ? enterprise.assignmentHistory : [];
  enterprise.servicePeriod = enterprise.servicePeriod || null;
  enterprise.materialChecklist = Array.isArray(enterprise.materialChecklist) ? enterprise.materialChecklist : [];
  enterprise.serviceCadence = SERVICE_CADENCES.has(enterprise.serviceCadence) ? enterprise.serviceCadence : 'monthly';
  enterprise.planStatus = SERVICE_PLAN_STATUSES.has(enterprise.planStatus) ? enterprise.planStatus : 'draft';
  enterprise.filingRequired = Boolean(enterprise.filingRequired);
  enterprise.customerLifecycle = normalizeStoredCustomerLifecycle(enterprise.customerLifecycle);
  enterprise.serviceExceptions = normalizeStoredServiceExceptions(enterprise.serviceExceptions);
  enterprise.dueAt = enterprise.dueAt || null;
  enterprise.serviceContract = enterprise.serviceContract || null;
  enterprise.receivable = enterprise.receivable || null;
  enterprise.payments = Array.isArray(enterprise.payments) ? enterprise.payments : [];
  enterprise.payment = enterprise.payment || enterprise.payments.at(-1) || null;
  enterprise.operationVersion = positiveInteger(enterprise.operationVersion || 1, 'ORG_OPERATION_VERSION');
}

function normalizeServicePeriod(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw codedError('SERVICE_PERIOD_REQUIRED');
  const period = requiredText(value.period, 'SERVICE_PERIOD', 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw codedError('SERVICE_PERIOD_INVALID');
  const startAt = isoDate(value.startAt, 'SERVICE_PERIOD_START');
  const endAt = isoDate(value.endAt, 'SERVICE_PERIOD_END');
  if (startAt > endAt) throw codedError('SERVICE_PERIOD_RANGE_INVALID');
  return { period, startAt, endAt };
}

function normalizeMaterialChecklist(items) {
  if (!Array.isArray(items)) throw codedError('MATERIAL_CHECKLIST_INVALID');
  const seen = new Set();
  return items.map((item) => {
    const code = requiredText(item?.code, 'MATERIAL_CODE', 80);
    if (seen.has(code)) throw codedError('MATERIAL_CODE_DUPLICATE');
    seen.add(code);
    const status = requiredText(item?.status, 'MATERIAL_STATUS', 40);
    if (!MATERIAL_STATUSES.has(status)) throw codedError('MATERIAL_STATUS_INVALID');
    return {
      code,
      label: requiredText(item?.label, 'MATERIAL_LABEL', 120),
      status,
      dueAt: item?.dueAt ? isoTime(item.dueAt, 'MATERIAL_DUE_AT') : null,
      updatedAt: item?.updatedAt ? isoTime(item.updatedAt, 'MATERIAL_UPDATED_AT') : now()
    };
  });
}

function normalizeServiceCadence(value) {
  return enumSetText(value || 'monthly', SERVICE_CADENCES, 'SERVICE_CADENCE');
}

function normalizeServicePlanStatus(value) {
  return enumSetText(value || 'draft', SERVICE_PLAN_STATUSES, 'SERVICE_PLAN_STATUS');
}

function normalizeHandoverChecklist(items) {
  if (!Array.isArray(items)) throw codedError('HANDOVER_CHECKLIST_INVALID');
  const seen = new Set();
  return items.map((item) => {
    const code = requiredText(item?.code, 'HANDOVER_ITEM_CODE', 80);
    if (seen.has(code)) throw codedError('HANDOVER_ITEM_CODE_DUPLICATE');
    seen.add(code);
    return {
      code,
      label: requiredText(item?.label, 'HANDOVER_ITEM_LABEL', 120),
      status: enumSetText(item?.status, HANDOVER_ITEM_STATUSES, 'HANDOVER_ITEM_STATUS'),
      required: item?.required !== false,
      evidenceRefs: normalizeEvidenceRefs(item?.evidenceRefs || []),
      updatedAt: item?.updatedAt ? isoTime(item.updatedAt, 'HANDOVER_ITEM_UPDATED_AT') : now()
    };
  });
}

function normalizeEvidenceRefs(items) {
  if (!Array.isArray(items)) throw codedError('EVIDENCE_REFS_INVALID');
  return [...new Set(items.map((item) => requiredText(item, 'EVIDENCE_REF', 200)))].slice(0, 20);
}

function requireServiceExceptionEvidence(action, evidenceRefs) {
  if (['create', 'resolve', 'reopen'].includes(action) && evidenceRefs.length === 0) {
    throw codedError('SERVICE_EXCEPTION_EVIDENCE_REQUIRED');
  }
}

function normalizeStoredCustomerLifecycle(value) {
  const lifecycle = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const stage = CUSTOMER_LIFECYCLE_STAGES.has(lifecycle.stage) ? lifecycle.stage : 'acceptance_assessment';
  const confirmations = lifecycle.confirmations && typeof lifecycle.confirmations === 'object'
    ? lifecycle.confirmations
    : {};
  return {
    stage,
    riskLevel: ['low', 'medium', 'high'].includes(lifecycle.riskLevel) ? lifecycle.riskLevel : 'low',
    riskReason: text(lifecycle.riskReason, 300),
    confirmations: {
      contractConfirmed: Boolean(confirmations.contractConfirmed),
      feeConfirmed: Boolean(confirmations.feeConfirmed),
      taxProfileConfirmed: Boolean(confirmations.taxProfileConfirmed),
      authorizationConfirmed: Boolean(confirmations.authorizationConfirmed),
      responsibleUserConfirmed: Boolean(confirmations.responsibleUserConfirmed)
    },
    handoverChecklist: Array.isArray(lifecycle.handoverChecklist) ? lifecycle.handoverChecklist : [],
    history: Array.isArray(lifecycle.history) ? lifecycle.history : [],
    updatedAt: lifecycle.updatedAt || null
  };
}

function normalizeStoredServiceExceptions(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => item && typeof item === 'object' && EXCEPTION_STATUSES.has(item.status))
    .map((item) => ({
      ...item,
      evidenceRefs: Array.isArray(item.evidenceRefs) ? item.evidenceRefs : [],
      history: Array.isArray(item.history) ? item.history : []
    }));
}

function assertCustomerReadyForService(enterprise, handoverChecklist, confirmations) {
  if (!enterprise.responsibleUserId) throw codedError('CUSTOMER_SERVICE_OWNER_REQUIRED');
  if (Object.values(confirmations).some((value) => !value)) throw codedError('CUSTOMER_CONFIRMATIONS_INCOMPLETE');
  const incomplete = handoverChecklist.filter((item) => item.required && !['verified', 'not_required'].includes(item.status));
  if (incomplete.length) throw codedError('CUSTOMER_HANDOVER_INCOMPLETE');
}

function assertServiceExceptionAction(exception, action, context) {
  const allowed = {
    open: ['assign'],
    assigned: ['assign', 'wait', 'resolve'],
    waiting_customer: ['assign', 'resolve'],
    waiting_manual: ['assign', 'resolve'],
    resolved: ['review', 'close', 'reopen'],
    reviewed: ['close', 'reopen'],
    closed: ['reopen']
  };
  if (!allowed[exception.status]?.includes(action)) throw codedError('SERVICE_EXCEPTION_TRANSITION_INVALID');
  if (action === 'assign' && !context.roles?.includes('organization_admin')) {
    throw codedError('SERVICE_EXCEPTION_ASSIGN_ROLE_REQUIRED');
  }
  if (['wait', 'resolve'].includes(action)
    && exception.responsibleUserId !== context.actorUserId
    && !context.roles?.includes('organization_admin')) {
    throw codedError('SERVICE_EXCEPTION_OWNER_ACTION_REQUIRED');
  }
  if (action === 'review' && !context.roles?.some((role) => ['reviewer', 'organization_admin'].includes(role))) {
    throw codedError('SERVICE_EXCEPTION_REVIEW_ROLE_REQUIRED');
  }
  if (action === 'close' && exception.reviewRequired && exception.status !== 'reviewed') {
    throw codedError('SERVICE_EXCEPTION_REVIEW_REQUIRED');
  }
  if (['close', 'reopen'].includes(action)
    && !context.roles?.some((role) => ['reviewer', 'organization_admin'].includes(role))) {
    throw codedError('SERVICE_EXCEPTION_REVIEW_ROLE_REQUIRED');
  }
}

function applyServiceExceptionAction(store, context, exception, action, input) {
  if (action === 'create') return;
  if (action === 'assign') {
    const responsible = findServiceUser(store, context, input.responsibleUserId, 'SERVICE_EXCEPTION_OWNER_NOT_FOUND');
    exception.responsibleUserId = responsible.id;
    exception.status = 'assigned';
  } else if (action === 'wait') {
    exception.status = enumText(input.waitingFor, ['waiting_customer', 'waiting_manual'], 'SERVICE_EXCEPTION_WAITING_FOR');
  } else if (action === 'resolve') {
    if (!exception.responsibleUserId) throw codedError('SERVICE_EXCEPTION_OWNER_REQUIRED');
    exception.status = 'resolved';
  } else if (action === 'review') {
    exception.status = 'reviewed';
    exception.reviewedBy = context.actorUserId;
  } else if (action === 'close') {
    exception.status = 'closed';
    exception.closedBy = context.actorUserId;
  } else if (action === 'reopen') {
    exception.status = exception.responsibleUserId ? 'assigned' : 'open';
    exception.reopenedBy = context.actorUserId;
  }
  const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs || []);
  if (evidenceRefs.length) exception.evidenceRefs = [...new Set([...exception.evidenceRefs, ...evidenceRefs])].slice(0, 50);
}

function normalizeServiceContract(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw codedError('SERVICE_CONTRACT_INVALID');
  const status = requiredText(value.status, 'SERVICE_CONTRACT_STATUS', 30);
  if (!CONTRACT_STATUSES.has(status)) throw codedError('SERVICE_CONTRACT_STATUS_INVALID');
  return {
    contractId: requiredText(value.contractId, 'SERVICE_CONTRACT_ID', 100),
    startAt: isoDate(value.startAt, 'SERVICE_CONTRACT_START'),
    endAt: isoDate(value.endAt, 'SERVICE_CONTRACT_END'),
    billingCycle: enumText(value.billingCycle, ['monthly', 'quarterly', 'annual'], 'BILLING_CYCLE'),
    amountCents: nonNegativeInteger(value.amountCents, 'SERVICE_CONTRACT_AMOUNT_CENTS'),
    status,
    renewalDueAt: value.renewalDueAt ? isoDate(value.renewalDueAt, 'SERVICE_CONTRACT_RENEWAL_DUE') : null
  };
}

function normalizeReceivable(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw codedError('RECEIVABLE_INVALID');
  const status = requiredText(value.status, 'RECEIVABLE_STATUS', 30);
  if (!RECEIVABLE_STATUSES.has(status)) throw codedError('RECEIVABLE_STATUS_INVALID');
  return {
    receivableId: requiredText(value.receivableId, 'RECEIVABLE_ID', 100),
    period: requiredText(value.period, 'RECEIVABLE_PERIOD', 20),
    amountCents: nonNegativeInteger(value.amountCents, 'RECEIVABLE_AMOUNT_CENTS'),
    paidCents: nonNegativeInteger(value.paidCents || 0, 'RECEIVABLE_PAID_CENTS'),
    dueAt: isoDate(value.dueAt, 'RECEIVABLE_DUE_AT'),
    status
  };
}

function normalizePayment(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw codedError('PAYMENT_INVALID');
  return {
    paymentId: requiredText(value.paymentId, 'PAYMENT_ID', 100),
    receivableId: requiredText(value.receivableId, 'PAYMENT_RECEIVABLE_ID', 100),
    amountCents: nonNegativeInteger(value.amountCents, 'PAYMENT_AMOUNT_CENTS'),
    paidAt: isoTime(value.paidAt, 'PAYMENT_PAID_AT'),
    method: text(value.method, 60),
    reference: text(value.reference, 160)
  };
}

function settleReceivable(receivable, payments) {
  const paidCents = payments
    .filter((payment) => payment.receivableId === receivable.receivableId)
    .reduce((total, payment) => total + payment.amountCents, 0);
  if (paidCents > receivable.amountCents) throw codedError('PAYMENT_EXCEEDS_RECEIVABLE');
  const status = receivable.status === 'void'
    ? 'void'
    : paidCents >= receivable.amountCents
      ? 'paid'
      : paidCents > 0
        ? 'partial'
        : receivable.status;
  return { ...receivable, paidCents, status };
}

function summarizeMaterials(items) {
  return {
    total: items.length,
    received: items.filter((item) => item.status === 'received').length,
    missing: items.filter((item) => item.status === 'missing').length,
    rejected: items.filter((item) => item.status === 'rejected').length
  };
}

function appendAudit(store, context, enterprise, action, details) {
  appendAuthorizationAudit(store, {
    context,
    enterpriseId: enterprise.id,
    action,
    resourceType: 'enterprise_operation_profile',
    resourceId: enterprise.id,
    result: 'success',
    details
  });
}

function assertOrganizationAdmin(context) {
  if (!context || context.roles?.includes('system_admin') || !context.roles?.includes('organization_admin')) {
    throw codedError('ORG_OPERATIONS_ADMIN_REQUIRED');
  }
}

function assertOrganizationServiceStaff(context) {
  if (!context || context.roles?.includes('system_admin')
    || !context.roles?.some((role) => ['organization_admin', 'finance_operator', 'reviewer'].includes(role))) {
    throw codedError('ORG_OPERATIONS_STAFF_REQUIRED');
  }
}

function assertVersion(enterprise, version) {
  normalizeEnterpriseOperationProfile(enterprise);
  if (!Number.isInteger(Number(version)) || Number(version) !== enterprise.operationVersion) {
    throw codedError('ORG_OPERATION_VERSION_CONFLICT');
  }
}

function enumText(value, allowed, field) {
  const normalized = requiredText(value, field, 60);
  if (!allowed.includes(normalized)) throw codedError(`${field}_INVALID`);
  return normalized;
}

function enumSetText(value, allowed, field) {
  const normalized = requiredText(value, field, 60);
  if (!allowed.has(normalized)) throw codedError(`${field}_INVALID`);
  return normalized;
}

function uniqueStrings(values) {
  if (!Array.isArray(values)) throw codedError('COLLABORATOR_USER_IDS_INVALID');
  return [...new Set(values.map((value) => requiredText(value, 'COLLABORATOR_USER_ID', 100)))];
}

function positiveInteger(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw codedError(field);
  return number;
}

function nonNegativeInteger(value, field) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw codedError(field);
  return number;
}

function isoDate(value, field) {
  const normalized = requiredText(value, field, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized) || Number.isNaN(Date.parse(`${normalized}T00:00:00.000Z`))) {
    throw codedError(`${field}_INVALID`);
  }
  return normalized;
}

function isoTime(value, field) {
  const normalized = requiredText(value, field, 40);
  if (Number.isNaN(Date.parse(normalized))) throw codedError(`${field}_INVALID`);
  return new Date(normalized).toISOString();
}

function text(value, maxLength) {
  const normalized = String(value || '').trim();
  if (normalized.length > maxLength) throw codedError('FIELD_TOO_LONG');
  return normalized;
}

function requiredText(value, field, maxLength) {
  const normalized = text(value, maxLength);
  if (!normalized) throw codedError(`${field}_REQUIRED`);
  return normalized;
}

function sortUpdatedDesc(left, right) {
  return String(right.updatedAt || right.createdAt || '').localeCompare(String(left.updatedAt || left.createdAt || ''));
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function now() {
  return new Date().toISOString();
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
