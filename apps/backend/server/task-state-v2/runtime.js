import {
  createTaskStateV2,
  transitionTaskStateV2
} from '../../../../packages/api-contract/src/task-state-v2.js';

const CAPABILITY_BY_TASK_TYPE = Object.freeze({
  consultation: 'customer_service',
  material: 'material_management',
  bookkeeping: 'bookkeeping_preparation',
  invoice: 'invoice_processing',
  tax: 'filing_preparation',
  tax_filing: 'filing_preparation',
  invoice_verification: 'review_center',
  risk: 'risk_monitoring',
  customer_success: 'service_coordination',
  collection: 'fee_management'
});

const BUSINESS_STAGE_BY_CAPABILITY = Object.freeze({
  customer_service: 'period_plan',
  material_management: 'material_collection',
  bookkeeping_preparation: 'material_collection',
  invoice_processing: 'material_verification',
  filing_preparation: 'period_plan',
  review_center: 'independent_review',
  risk_monitoring: 'period_plan',
  service_coordination: 'period_plan',
  fee_management: 'period_plan'
});

export function initializeWhitelistedTaskStateV2(task, {
  store,
  capabilityId = capabilityForTask(task),
  lifecycleType = 'periodic_service',
  businessStage = BUSINESS_STAGE_BY_CAPABILITY[capabilityId] || 'period_plan'
} = {}) {
  if (!isCapabilityWhitelisted(store, capabilityId, task?.organizationId)) return task;
  task.stateModelVersion = 'v2';
  task.stateProjectionStatus = 'v2_active';
  task.stateV2 = createTaskStateV2({
    lifecycleType,
    businessStage,
    mainStatus: 'created'
  });
  return task;
}

export function applyTaskStateV2Transition(store, task, context, {
  eventType,
  patch,
  reason,
  requestId,
  evidenceRefs,
  now
} = {}) {
  if (!isTaskStateV2(task)) return null;
  const result = transitionTaskStateV2(task.stateV2, {
    eventType,
    actor: humanActor(context),
    patch,
    reason,
    requestId: requestId || context?.requestId || '',
    evidenceRefs,
    now
  });
  task.stateV2 = result.state;
  task.stateModelVersion = 'v2';
  task.stateProjectionStatus = 'v2_active';
  appendStateEvent(store, task, context, result.event);
  return result;
}

export function applySystemTaskStateV2Transition(store, task, context, {
  eventType,
  patch,
  reason,
  requestId,
  evidenceRefs,
  now
} = {}) {
  if (!isTaskStateV2(task)) return null;
  const result = transitionTaskStateV2(task.stateV2, {
    eventType,
    actor: {
      actorType: 'system',
      userId: cleanText(context?.actorUserId || context?.actorId || 'task_os_system', 120),
      role: cleanText(context?.role || 'system', 120)
    },
    patch,
    reason,
    requestId: requestId || context?.requestId || '',
    evidenceRefs,
    now
  });
  task.stateV2 = result.state;
  task.stateModelVersion = 'v2';
  task.stateProjectionStatus = 'v2_active';
  appendStateEvent(store, task, {
    ...context,
    actorUserId: context?.actorUserId || context?.actorId || 'task_os_system'
  }, result.event);
  return result;
}

export function applyTaskActionStateV2(store, task, context, payload, action) {
  if (!isTaskStateV2(task)) return null;
  const actor = humanOwner(context);
  const evidence = [...task.stateV2.evidence];
  const currentOwner = task.stateV2.owner || actor;
  const common = {
    reason: cleanText(payload.reason || payload.comment || `task_action:${action}`, 500),
    requestId: context?.requestId || '',
    now: payload.now
  };

  if (action === 'assign') {
    return applyTaskStateV2Transition(store, task, context, {
      ...common,
      eventType: task.stateV2.owner ? 'reassigned' : 'assigned',
      patch: {
        mainStatus: task.stateV2.mainStatus === 'created' ? 'assigned' : task.stateV2.mainStatus,
        owner: actor
      }
    });
  }
  if (action === 'execute') {
    return applyTaskStateV2Transition(store, task, context, {
      ...common,
      eventType: 'updated',
      patch: {
        mainStatus: 'processing',
        owner: currentOwner,
        executionMode: 'human_operation'
      }
    });
  }
  if (action === 'draft') {
    return applyTaskStateV2Transition(store, task, context, {
      ...common,
      eventType: 'updated',
      patch: {
        mainStatus: 'processing',
        owner: currentOwner,
        waitingReason: payload.waitingReason || null
      }
    });
  }
  if (action === 'prepare_materials') {
    if (!task.stateV2.owner) {
      applyTaskActionStateV2(store, task, context, payload, 'assign');
    }
    return applyTaskStateV2Transition(store, task, context, {
      ...common,
      eventType: 'updated',
      patch: {
        mainStatus: 'processing',
        businessStage: 'material_collection',
        owner: task.stateV2.owner,
        waitingReason: null,
        executionMode: 'ai_preparation'
      }
    });
  }
  if (action === 'review') {
    const materialEvidence = requiredEvidence(payload.materialVerificationEvidenceId, 'material_verification');
    return applyTaskStateV2Transition(store, task, context, {
      ...common,
      eventType: 'updated',
      evidenceRefs: [materialEvidence],
      patch: {
        mainStatus: 'reviewing',
        businessStage: 'independent_review',
        waitingReason: 'waiting_review',
        reviewStatus: 'pending',
        owner: currentOwner,
        review: {
          submittedBy: currentOwner,
          reviewedBy: null,
          reviewedAt: null,
          comment: ''
        },
        evidence: mergeEvidence(evidence, [materialEvidence])
      }
    });
  }
  if (action === 'authorize') {
    const reviewEvidence = requiredEvidence(payload.reviewEvidenceId, 'review_record');
    const authorizationEvidence = requiredEvidence(
      payload.authorizationEvidenceId,
      'authorization_record'
    );
    const validUntil = requiredTimestamp(payload.authorizationValidUntil, 'TASK_STATE_AUTHORIZATION_EXPIRY_REQUIRED');
    return applyTaskStateV2Transition(store, task, context, {
      ...common,
      eventType: 'authorized',
      evidenceRefs: [reviewEvidence, authorizationEvidence],
      patch: {
        mainStatus: 'processing',
        businessStage: 'authorization',
        waitingReason: null,
        reviewStatus: 'approved',
        authorizationStatus: 'approved',
        owner: currentOwner,
        review: {
          submittedBy: task.stateV2.review?.submittedBy || currentOwner,
          reviewedBy: actor,
          reviewedAt: payload.now || new Date().toISOString(),
          comment: cleanText(payload.comment || '', 500)
        },
        authorization: {
          authorizedBy: actor,
          authorizedAt: payload.now || new Date().toISOString(),
          validUntil,
          scope: Array.isArray(payload.authorizationScope) ? payload.authorizationScope : [capabilityForTask(task)]
        },
        evidence: mergeEvidence(evidence, [reviewEvidence, authorizationEvidence])
      }
    });
  }
  if (action === 'submit') {
    if (task.stateV2.reviewStatus !== 'approved') {
      throw codedError('TASK_STATE_REVIEW_REQUIRED');
    }
    const executionMode = payload.executionMode || 'provider_sandbox';
    return applyTaskStateV2Transition(store, task, context, {
      ...common,
      eventType: 'updated',
      patch: {
        mainStatus: 'processing',
        businessStage: 'external_result',
        waitingReason: 'waiting_external_result',
        executionMode,
        owner: currentOwner,
        execution: {
          executedBy: actor,
          receiptReviewedBy: null,
          providerId: cleanText(payload.providerId || '', 120),
          providerValidated: payload.providerValidated === true,
          accountingServiceWriteId: ''
        }
      }
    });
  }
  if (action === 'complete') {
    if (task.stateV2.reviewStatus !== 'approved') {
      throw codedError('TASK_STATE_REVIEW_REQUIRED');
    }
    if (isHighRiskCapability(capabilityForTask(task))
      && task.stateV2.authorizationStatus !== 'approved') {
      throw codedError('TASK_STATE_AUTHORIZATION_REQUIRED');
    }
    return applyTaskStateV2Transition(store, task, context, {
      ...common,
      eventType: 'updated',
      patch: {
        mainStatus: 'processing',
        waitingReason: 'waiting_manual_operation',
        executionMode: 'manual_external',
        owner: currentOwner
      }
    });
  }
  if (action === 'archive') {
    return applyTaskStateV2Transition(store, task, context, {
      ...common,
      eventType: 'updated',
      patch: { mainStatus: 'archived', waitingReason: null }
    });
  }
  throw codedError('TASK_STATE_V2_ACTION_UNSUPPORTED');
}

export function isTaskStateV2(task) {
  return task?.stateModelVersion === 'v2'
    && task?.stateV2?.schemaVersion === '2026-07-20.task-state.v2'
    && task?.stateProjectionStatus !== 'manual_verification_required';
}

export function assertTaskStateV2Ready(task) {
  if (task?.stateModelVersion !== 'v2') return;
  if (!isTaskStateV2(task)) {
    throw codedError('TASK_STATE_V2_MANUAL_VERIFICATION_REQUIRED');
  }
}

export function capabilityForTask(task = {}) {
  if (task.businessCapabilityId) return task.businessCapabilityId;
  if (task.type === 'tax' && /做账|记账|凭证|流水/.test(`${task.title || ''} ${task.summary || ''}`)) {
    return 'bookkeeping_preparation';
  }
  return CAPABILITY_BY_TASK_TYPE[task.type] || 'service_coordination';
}

export function humanOwner(context = {}) {
  const roles = Array.isArray(context.roles) ? context.roles : [];
  return {
    actorType: 'human',
    userId: requiredText(context.actorUserId || context.actorId, 'TASK_STATE_CONTEXT_ACTOR_REQUIRED', 120),
    role: cleanText(roles[0] || context.role || 'finance_operator', 120) || 'finance_operator',
    organizationId: cleanText(context.organizationId || '', 120)
  };
}

function humanActor(context = {}) {
  const owner = humanOwner(context);
  return {
    actorType: 'human',
    userId: owner.userId,
    role: owner.role
  };
}

function isCapabilityWhitelisted(store, capabilityId, organizationId) {
  const configured = store?.settings?.taskStateV2CapabilityWhitelist
    ?? process.env.TASK_STATE_V2_CAPABILITY_WHITELIST
    ?? '';
  const values = Array.isArray(configured)
    ? configured
    : String(configured).split(',');
  const organizationValues = (
    store?.settings?.taskStateV2OrganizationCapabilityWhitelist?.[organizationId]
    || []
  );
  return new Set([
    ...values,
    ...(Array.isArray(organizationValues) ? organizationValues : [])
  ].map((item) => String(item || '').trim()).filter(Boolean)).has(capabilityId);
}

function isHighRiskCapability(capabilityId) {
  return new Set([
    'bookkeeping_preparation',
    'invoice_processing',
    'filing_preparation',
    'review_center',
    'risk_monitoring'
  ]).has(capabilityId);
}

function appendStateEvent(store, task, context, event) {
  store.taxTaskEvents = Array.isArray(store.taxTaskEvents) ? store.taxTaskEvents : [];
  store.taxTaskEvents.unshift({
    id: event.eventId,
    taxTaskId: task.id,
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    actorUserId: context.actorUserId || context.actorId,
    action: 'updated',
    before: event.before,
    after: {
      taskStateV2Event: event,
      taskStateV2: event.after
    },
    createdAt: event.createdAt
  });
}

function requiredEvidence(resourceId, resourceType) {
  return {
    resourceType,
    resourceId: requiredText(resourceId, `TASK_STATE_${resourceType.toUpperCase()}_REQUIRED`, 180),
    version: 1
  };
}

function mergeEvidence(current, additions) {
  const merged = new Map(current.map((item) => [`${item.resourceType}:${item.resourceId}:${item.version}`, item]));
  for (const item of additions) merged.set(`${item.resourceType}:${item.resourceId}:${item.version}`, item);
  return [...merged.values()];
}

function requiredTimestamp(value, code) {
  const text = requiredText(value, code, 80);
  if (!Number.isFinite(Date.parse(text))) throw codedError(`${code}_INVALID`);
  return text;
}

function cleanText(value, maxLength) {
  return String(value || '').trim().slice(0, maxLength);
}

function requiredText(value, code, maxLength) {
  const text = cleanText(value, maxLength);
  if (!text) throw codedError(code);
  return text;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
