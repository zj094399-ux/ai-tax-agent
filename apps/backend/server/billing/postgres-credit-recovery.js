import { transitionRootTaskCredit } from './credits.js';

export function replayedRootCreditError(preparedRoot) {
  return preparedRoot?.credit?.reservation?.status === 'unknown'
    ? { code: 'T81_UNKNOWN_MANUAL_REVIEW_REQUIRED', httpStatus: 409 }
    : { code: 'T81_ROOT_TASK_IN_PROGRESS', httpStatus: 409 };
}

export async function persistUnknownRootCredit({
  repository,
  persistedBaseline,
  attemptedStore,
  context,
  preparedRoot,
  reason
}) {
  if (!preparedRoot?.credit?.billingApplied) return null;
  if (typeof repository?.persistPreOrchestrationCreditReservation !== 'function') {
    throw coded('T81_PRE_RESERVATION_PERSISTENCE_REQUIRED', 503);
  }
  const recoveryStore = structuredClone(persistedBaseline);
  const reservation = (recoveryStore.tenantCreditReservations || []).find(
    (item) => item.id === preparedRoot.credit.reservation?.id
  );
  if (!reservation) throw coded('T81_CREDIT_RESERVATION_NOT_FOUND', 409);
  if (reservation.status !== 'reserved') {
    throw coded('T81_CREDIT_RECOVERY_BASELINE_INVALID', 409);
  }
  const attemptedTasks = (attemptedStore?.taxTasks || []).filter(
    (item) => item.id === preparedRoot.rootTaskId
  );
  const task = attemptedTasks.find((item) => (
    item.organizationId === reservation.organizationId
    && item.enterpriseId === reservation.enterpriseId
  )) || null;
  const attemptedCosts = (attemptedStore?.externalProviderCostRecords || []).filter(
    (item) => item.taskId === preparedRoot.rootTaskId
  );
  const taskCosts = attemptedCosts.filter((item) => (
    item.organizationId === reservation.organizationId
    && item.enterpriseId === reservation.enterpriseId
  ));
  if ((!task && (attemptedTasks.length > 0 || attemptedCosts.length > 0))
    || taskCosts.length !== attemptedCosts.length) {
    throw coded('T81_CREDIT_RECOVERY_SCOPE_INVALID', 409);
  }
  if (task) {
    if (typeof repository?.persistOrchestration !== 'function') {
      throw coded('T81_CREDIT_RECOVERY_PERSISTENCE_REQUIRED', 503);
    }
    recoveryStore.taxTasks = mergeById(
      recoveryStore.taxTasks,
      [minimalRecoveryTask(task)]
    );
    const taskEvents = (attemptedStore?.taxTaskEvents || [])
      .filter((item) => (
        item.taxTaskId === task.id
        && item.organizationId === task.organizationId
        && item.enterpriseId === task.enterpriseId
      ))
      .map((item) => minimalRecoveryTaskEvent(item, task));
    recoveryStore.taxTaskEvents = mergeById(recoveryStore.taxTaskEvents, taskEvents);
    recoveryStore.externalProviderCostRecords = mergeById(
      recoveryStore.externalProviderCostRecords,
      taskCosts.map(minimalProviderCost)
    );
    transitionRootTaskCredit(recoveryStore, context, {
      rootTaskId: preparedRoot.rootTaskId,
      linkedTaskId: task.id,
      toStatus: 'unknown',
      reason
    });
    await repository.persistOrchestration(persistedBaseline, recoveryStore);
    return recoveryStore;
  }
  transitionRootTaskCredit(recoveryStore, context, {
    rootTaskId: preparedRoot.rootTaskId,
    toStatus: 'unknown',
    reason
  });
  await repository.persistPreOrchestrationCreditReservation(
    persistedBaseline,
    recoveryStore
  );
  return recoveryStore;
}

function mergeById(current = [], additions = []) {
  const merged = new Map((current || []).map((item) => [item.id, structuredClone(item)]));
  for (const item of additions) merged.set(item.id, structuredClone(item));
  return [...merged.values()];
}

function minimalRecoveryTask(task) {
  const recovered = {
    id: task.id,
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    type: task.type,
    title: task.title,
    summary: '任务创建后的最终持久化失败，等待人工核对。',
    status: task.status,
    statusLabel: task.statusLabel || '',
    source: task.source,
    sourceMessage: '',
    createdBy: task.createdBy,
    reviewedBy: task.reviewedBy || null,
    reviewedAt: task.reviewedAt || null,
    idempotencyKey: task.idempotencyKey,
    version: task.version || 1,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt
  };
  for (const key of [
    'stateModelVersion',
    'stateV2',
    'stateProjectionStatus',
    'configurationSnapshot',
    't80Execution'
  ]) {
    if (task[key] !== undefined) recovered[key] = structuredClone(task[key]);
  }
  return recovered;
}

function minimalRecoveryTaskEvent(event, task) {
  return {
    id: event.id,
    taxTaskId: task.id,
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    actorUserId: event.actorUserId,
    action: event.action,
    before: null,
    after: { status: String(event.after?.status || task.status || '') },
    createdAt: event.createdAt
  };
}

function minimalProviderCost(cost) {
  return {
    id: cost.id,
    organizationId: cost.organizationId,
    enterpriseId: cost.enterpriseId,
    taskId: cost.taskId,
    provider: cost.provider,
    capability: cost.capability,
    outcome: cost.outcome,
    units: cost.units || 0,
    costMicros: cost.costMicros || 0,
    fallbackResult: cost.fallbackResult || '',
    createdBy: cost.createdBy,
    createdAt: cost.createdAt
  };
}

function coded(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
