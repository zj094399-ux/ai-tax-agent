import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { PostgresAttachmentService } from './attachments/postgres-service.js';
import { transitionRootTaskCredit } from './billing/credits.js';

test('postgres attachment service persists file metadata, bookkeeping and orchestration in one repository call', async () => {
  const calls = [];
  const service = createService({
    async persistOrchestration(before, after, options) {
      calls.push({ before, after, options });
    }
  });

  const result = await service.upload('token', { sessionId: 'conversation_a', name: 'receipt.jpg', mimeType: 'image/jpeg', contentBase64: 'ignored' });

  assert.equal(result.attachment.id, 'attachment_a');
  assert.equal(result.attachment.ocrStatus, 'succeeded');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.attachment.id, 'attachment_a');
  assert.equal(calls[0].after.bookkeepingDocuments.length, 1);
  assert.equal(calls[0].after.sessions[0].messages.at(-1).attachment.id, 'attachment_a');
  assert.equal('storageKey' in calls[0].after.sessions[0].messages.at(-1).attachment, false);
  assert.equal('etag' in calls[0].after.sessions[0].messages.at(-1).attachment, false);
  const uploadAudit = calls[0].after.auditLogs.find(
    (item) => item.action === 'attachment:uploaded'
  );
  assert.equal(uploadAudit.resourceId, 'attachment_a');
  assert.equal(uploadAudit.organizationId, 'org_a');
  assert.equal(uploadAudit.enterpriseId, 'ent_a');
  assert.equal(uploadAudit.actorUserId, 'customer_a');
  assert.equal(uploadAudit.details.purpose, 'customer_material');
  assert.equal(uploadAudit.details.taskId, 'task_a');
  assert.equal(calls[0].options.attachment.taskId, 'task_a');
});

test('postgres attachment service durably reserves root credit before orchestration and OCR provider work', async () => {
  const store = billableAttachmentStore();
  const order = [];
  const repository = {
    async loadConsultationStore() { return structuredClone(store); },
    async persistPreOrchestrationCreditReservation(before, after) {
      order.push('credit_reserved');
      assert.equal((before.tenantCreditReservations || []).length, 0);
      assert.equal(after.tenantCreditReservations.length, 1);
      assert.equal(after.tenantCreditReservations[0].status, 'reserved');
      assert.equal(after.taxTasks.length, 0);
      assert.equal(after.externalProviderCostRecords.length, 0);
    },
    async persistOrchestration(before, after) {
      order.push('final_persist');
      assert.equal(before.tenantCreditReservations.length, 1);
      assert.equal(before.tenantCreditReservations[0].status, 'reserved');
      assert.equal(after.tenantCreditReservations[0].status, 'consumed');
      assert.equal(after.taxTasks.length, 1);
      assert.equal(after.externalProviderCostRecords.length, 1);
    }
  };
  const service = createService(repository, {
    async orchestrate(currentStore, context, _message, _fallback, options) {
      order.push('provider_orchestration');
      assert.equal(order[0], 'credit_reserved');
      assert.equal(options.preparedRoot.credit.reservation.status, 'reserved');
      const task = {
        id: options.preparedRoot.rootTaskId,
        organizationId: context.organizationId,
        enterpriseId: context.enterpriseId
      };
      currentStore.taxTasks.push(task);
      currentStore.externalProviderCostRecords.push({
        id: `${task.id}_deepseek_cost`,
        organizationId: context.organizationId,
        enterpriseId: context.enterpriseId,
        taskId: task.id,
        provider: 'local-fake-deepseek',
        capability: 'intent_classification',
        outcome: 'success',
        units: 1,
        costMicros: 7,
        createdBy: context.actorUserId,
        createdAt: options.preparedRoot.taskCreatedAt
      });
      transitionRootTaskCredit(currentStore, context, {
        rootTaskId: task.id,
        toStatus: 'consumed',
        linkedTaskId: task.id,
        reason: 'attachment_task_created',
        now: options.preparedRoot.taskCreatedAt
      });
      return { ok: true, intent: 'bookkeeping', response: 'accepted', task };
    },
    processBookkeeping(currentStore) {
      order.push('ocr_provider');
      assert.equal(order[0], 'credit_reserved');
      const document = { id: 'document_a', organizationId: 'org_a', enterpriseId: 'ent_a' };
      currentStore.bookkeepingDocuments.push(document);
      return { document, ocrResult: { status: 'succeeded' }, voucherDraft: { id: 'voucher_a' } };
    }
  });

  await service.upload('token', {
    sessionId: 'conversation_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'ignored'
  });

  assert.deepEqual(order, [
    'credit_reserved',
    'provider_orchestration',
    'ocr_provider',
    'final_persist'
  ]);
});

test('postgres attachment service never invokes orchestration or OCR after durable reservation conflict', async () => {
  const store = billableAttachmentStore();
  let orchestrationCalls = 0;
  let ocrCalls = 0;
  let finalPersistCalls = 0;
  let deletedAttachments = 0;
  const service = createService({
    async loadConsultationStore() { return structuredClone(store); },
    async persistPreOrchestrationCreditReservation(_before, after) {
      assert.equal(after.tenantCreditReservations.length, 1);
      assert.equal(after.tenantCreditReservations[0].status, 'reserved');
      assert.equal(after.taxTasks.length, 0);
      assert.equal(after.externalProviderCostRecords.length, 0);
      const error = new Error('STORE_VERSION_CONFLICT');
      error.code = 'STORE_VERSION_CONFLICT';
      error.httpStatus = 409;
      throw error;
    },
    async persistOrchestration() { finalPersistCalls += 1; }
  }, {
    async orchestrate() {
      orchestrationCalls += 1;
      return { ok: true, intent: 'bookkeeping', task: { id: 'must_not_exist' } };
    },
    processBookkeeping() {
      ocrCalls += 1;
      return {};
    },
    async deleteFile() { deletedAttachments += 1; }
  });

  await assert.rejects(
    service.upload('token', {
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error.code === 'STORE_VERSION_CONFLICT'
  );

  assert.equal(orchestrationCalls, 0);
  assert.equal(ocrCalls, 0);
  assert.equal(finalPersistCalls, 0);
  assert.equal(deletedAttachments, 1);
});

test('postgres attachment service marks a durably reserved root unknown after final persistence failure and cleans retry objects without providers', async () => {
  const initialStore = billableAttachmentStore();
  let persistedStore = null;
  let providerCalls = 0;
  let creditWrites = 0;
  let deletedAttachments = 0;
  let orchestrationWrites = 0;
  const repository = {
    async loadConsultationStore() {
      return structuredClone(persistedStore || initialStore);
    },
    async persistPreOrchestrationCreditReservation(before, after) {
      creditWrites += 1;
      if (creditWrites === 1) {
        assert.equal((before.tenantCreditReservations || []).length, 0);
        assert.equal(after.tenantCreditReservations[0].status, 'reserved');
      } else {
        assert.equal(before.tenantCreditReservations[0].status, 'reserved');
        assert.equal(after.tenantCreditReservations[0].status, 'unknown');
        assert.equal(after.tenantCreditLedger.at(-1).action, 'unknown');
        assert.equal(after.auditLogs.at(-1).action, 't81.credits.unknown');
      }
      persistedStore = structuredClone(after);
    },
    async persistOrchestration(before, after) {
      orchestrationWrites += 1;
      if (orchestrationWrites === 1) {
        const error = new Error('STORE_VERSION_CONFLICT');
        error.code = 'STORE_VERSION_CONFLICT';
        error.httpStatus = 409;
        throw error;
      }
      assert.equal(before.tenantCreditReservations[0].status, 'reserved');
      assert.equal(after.tenantCreditReservations[0].status, 'unknown');
      persistedStore = structuredClone(after);
    }
  };
  const service = createService(repository, {
    async orchestrate(store, context, _message, _fallback, options) {
      providerCalls += 1;
      const task = {
        id: options.preparedRoot.rootTaskId,
        organizationId: context.organizationId,
        enterpriseId: context.enterpriseId,
        type: 'bookkeeping',
        title: '恢复用虚构附件任务',
        summary: '等待人工核对',
        status: 'created',
        statusLabel: '已登记',
        source: 'local_test',
        sourceMessage: '不得进入恢复事务的客户原文',
        createdBy: context.actorUserId,
        idempotencyKey: options.preparedRoot.idempotencyKey,
        version: 1,
        createdAt: options.preparedRoot.taskCreatedAt,
        updatedAt: options.preparedRoot.taskCreatedAt
      };
      store.taxTaskEvents = Array.isArray(store.taxTaskEvents) ? store.taxTaskEvents : [];
      store.taxTasks.push(task);
      store.taxTaskEvents.push({
        id: `${task.id}_created`, taxTaskId: task.id,
        organizationId: task.organizationId, enterpriseId: task.enterpriseId,
        actorUserId: context.actorUserId, action: 'created', before: null,
        after: { status: 'created' }, createdAt: task.createdAt
      });
      store.externalProviderCostRecords.push({
        id: `${task.id}_deepseek_cost`, organizationId: task.organizationId,
        enterpriseId: task.enterpriseId, taskId: task.id, provider: 'local-fake-deepseek',
        capability: 'intent_classification', outcome: 'succeeded', units: 1,
        costMicros: 7, fallbackResult: '', createdBy: context.actorUserId,
        createdAt: task.createdAt
      });
      transitionRootTaskCredit(store, context, {
        rootTaskId: task.id,
        toStatus: 'consumed',
        linkedTaskId: task.id,
        reason: 'attachment_task_created',
        now: options.preparedRoot.taskCreatedAt
      });
      return { ok: true, intent: 'bookkeeping', task };
    },
    processBookkeeping(store, context, bookkeepingInput) {
      providerCalls += 1;
      store.externalProviderCostRecords.push({
        id: `${bookkeepingInput.taskId}_ocr_cost`, organizationId: context.organizationId,
        enterpriseId: context.enterpriseId, taskId: bookkeepingInput.taskId,
        provider: 'local-fake-ocr', capability: 'ocr', outcome: 'succeeded', units: 1,
        costMicros: 11, fallbackResult: '', createdBy: context.actorUserId,
        createdAt: new Date().toISOString()
      });
      return { ocrResult: { status: 'succeeded' }, voucherDraft: null };
    },
    async deleteFile() { deletedAttachments += 1; }
  });
  const input = {
    sessionId: 'conversation_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'ignored'
  };

  await assert.rejects(
    service.upload('token', input),
    (error) => error.code === 'STORE_VERSION_CONFLICT'
  );
  assert.equal(creditWrites, 1);
  assert.equal(orchestrationWrites, 2);
  assert.equal(persistedStore.tenantCreditReservations[0].status, 'unknown');
  assert.equal(persistedStore.tenantCreditReservations[0].linkedTaskId, persistedStore.taxTasks[0].id);
  assert.equal(persistedStore.taxTasks[0].sourceMessage, '');
  assert.equal(persistedStore.taxTaskEvents.length, 1);
  assert.equal(persistedStore.externalProviderCostRecords.length, 2);
  assert.equal(providerCalls, 2);
  assert.equal(deletedAttachments, 1);

  const manuallyResolved = structuredClone(persistedStore);
  transitionRootTaskCredit(manuallyResolved, {
    organizationId: 'platform_org', actorUserId: 'platform_admin', roles: ['system_admin']
  }, {
    organizationId: 'org_a', rootTaskId: persistedStore.tenantCreditReservations[0].rootTaskId,
    toStatus: 'consumed', linkedTaskId: persistedStore.taxTasks[0].id,
    manualResolution: true, reason: '人工核对确认供应商已完成'
  });
  assert.equal(manuallyResolved.tenantCreditReservations[0].status, 'consumed');

  await assert.rejects(
    service.upload('token', input),
    (error) => error.code === 'T81_UNKNOWN_MANUAL_REVIEW_REQUIRED' && error.httpStatus === 409
  );
  assert.equal(providerCalls, 2);
  assert.equal(creditWrites, 1);
  assert.equal(deletedAttachments, 2);
});

test('postgres attachment service with one credit lets only one concurrent upload reach providers', async () => {
  const initial = billableAttachmentStore();
  let persistedCreditState = null;
  let providerCalls = 0;
  let ocrCalls = 0;
  let finalPersistCalls = 0;
  let loadCalls = 0;
  let releaseLoads;
  const loadsReady = new Promise((resolve) => { releaseLoads = resolve; });
  const repository = {
    async loadConsultationStore() {
      loadCalls += 1;
      if (loadCalls === 2) releaseLoads();
      await loadsReady;
      return structuredClone(initial);
    },
    async persistPreOrchestrationCreditReservation(_before, after) {
      if (persistedCreditState) {
        const error = new Error('STORE_VERSION_CONFLICT');
        error.code = 'STORE_VERSION_CONFLICT';
        error.httpStatus = 409;
        throw error;
      }
      persistedCreditState = structuredClone(after);
    },
    async persistOrchestration(_before, after) {
      finalPersistCalls += 1;
      persistedCreditState = structuredClone(after);
    }
  };
  const buildService = () => createService(repository, {
    async orchestrate(currentStore, context, _message, _fallback, options) {
      providerCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      const task = {
        id: options.preparedRoot.rootTaskId,
        organizationId: context.organizationId,
        enterpriseId: context.enterpriseId
      };
      currentStore.taxTasks.push(task);
      currentStore.externalProviderCostRecords.push({
        id: `${task.id}_deepseek_cost`,
        organizationId: context.organizationId,
        enterpriseId: context.enterpriseId,
        taskId: task.id,
        provider: 'local-fake-deepseek',
        capability: 'intent_classification',
        outcome: 'success',
        units: 1,
        costMicros: 7,
        createdBy: context.actorUserId,
        createdAt: options.preparedRoot.taskCreatedAt
      });
      transitionRootTaskCredit(currentStore, context, {
        rootTaskId: task.id,
        toStatus: 'consumed',
        linkedTaskId: task.id,
        reason: 'attachment_task_created',
        now: options.preparedRoot.taskCreatedAt
      });
      return { ok: true, intent: 'bookkeeping', response: 'accepted', task };
    },
    processBookkeeping(currentStore) {
      ocrCalls += 1;
      currentStore.externalProviderCostRecords.push({
        id: `${currentStore.taxTasks[0].id}_ocr_cost`,
        organizationId: 'org_a',
        enterpriseId: 'ent_a',
        taskId: currentStore.taxTasks[0].id,
        provider: 'local-fake-ocr',
        capability: 'ocr',
        outcome: 'success',
        units: 1,
        costMicros: 11,
        createdBy: 'customer_a',
        createdAt: new Date().toISOString()
      });
      const document = { id: 'document_a', organizationId: 'org_a', enterpriseId: 'ent_a' };
      currentStore.bookkeepingDocuments.push(document);
      return { document, ocrResult: { status: 'succeeded' }, voucherDraft: { id: 'voucher_a' } };
    }
  });
  const input = {
    sessionId: 'conversation_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'ignored'
  };

  const settled = await Promise.allSettled([
    buildService().upload('token-a', input),
    buildService().upload('token-b', input)
  ]);

  assert.equal(settled.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal(
    settled.some((item) => item.status === 'rejected' && item.reason?.code === 'STORE_VERSION_CONFLICT'),
    true
  );
  assert.equal(providerCalls, 1);
  assert.equal(ocrCalls, 1);
  assert.equal(finalPersistCalls, 1);
  assert.equal(persistedCreditState.taxTasks.length, 1);
  assert.equal(persistedCreditState.tenantCreditReservations[0].status, 'consumed');
  assert.equal(persistedCreditState.externalProviderCostRecords.length, 2);
});

test('postgres attachment service preserves task and provider cost facts when OCR fails after orchestration', async () => {
  const store = billableAttachmentStore();
  let persistedAfterFailure = null;
  let deletedAttachments = 0;
  const ocrError = new Error('LOCAL_FAKE_OCR_TIMEOUT');
  ocrError.code = 'OCR_PROVIDER_TIMEOUT';
  const service = createService({
    async loadConsultationStore() { return structuredClone(store); },
    async persistPreOrchestrationCreditReservation() {},
    async persistOrchestration(before, after, options) {
      persistedAfterFailure = { before, after, options };
    }
  }, {
    async orchestrate(currentStore, context, _message, _fallback, options) {
      const task = {
        id: options.preparedRoot.rootTaskId,
        organizationId: context.organizationId,
        enterpriseId: context.enterpriseId
      };
      currentStore.taxTasks.push(task);
      currentStore.externalProviderCostRecords.push({
        id: `${task.id}_deepseek_cost`,
        organizationId: context.organizationId,
        enterpriseId: context.enterpriseId,
        taskId: task.id,
        provider: 'local-fake-deepseek',
        capability: 'intent_classification',
        outcome: 'success',
        units: 1,
        costMicros: 7,
        createdBy: context.actorUserId,
        createdAt: options.preparedRoot.taskCreatedAt
      });
      transitionRootTaskCredit(currentStore, context, {
        rootTaskId: task.id,
        toStatus: 'consumed',
        linkedTaskId: task.id,
        reason: 'attachment_task_created',
        now: options.preparedRoot.taskCreatedAt
      });
      return { ok: true, intent: 'bookkeeping', response: 'accepted', task };
    },
    processBookkeeping() { throw ocrError; },
    async deleteFile() { deletedAttachments += 1; }
  });

  await assert.rejects(
    service.upload('token', {
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error === ocrError
  );

  assert.equal(deletedAttachments, 1);
  assert.ok(persistedAfterFailure);
  assert.equal(persistedAfterFailure.options, undefined);
  assert.equal(persistedAfterFailure.before.tenantCreditReservations[0].status, 'reserved');
  assert.equal(persistedAfterFailure.after.tenantCreditReservations[0].status, 'consumed');
  assert.equal(persistedAfterFailure.after.taxTasks.length, 1);
  assert.equal(persistedAfterFailure.after.externalProviderCostRecords.length, 1);
});

test('postgres attachment service supplies persisted bytes to OCR without exposing them in metadata', async () => {
  let bookkeepingOptions;
  const service = createService({
    async persistOrchestration() {}
  }, {
    async readFile(attachment) {
      assert.equal(attachment.storageKey, 'org_a/ent_a/attachment_a.jpg');
      return { buffer: Buffer.from('persisted-ocr-source') };
    },
    processBookkeeping(currentStore, context, payload, options) {
      bookkeepingOptions = options;
      const document = { id: 'document_a', organizationId: 'org_a', enterpriseId: 'ent_a' };
      currentStore.bookkeepingDocuments.push(document);
      return { document, ocrResult: { status: 'needs_review' }, voucherDraft: { id: 'voucher_a' } };
    }
  });

  await service.upload('token', {
    sessionId: 'conversation_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'ignored'
  });

  assert.equal(typeof bookkeepingOptions.attachmentContentResolver, 'function');
  const stored = await bookkeepingOptions.attachmentContentResolver({
    storageKey: 'org_a/ent_a/attachment_a.jpg'
  });
  assert.equal(stored.buffer.toString(), 'persisted-ocr-source');
});

test('postgres attachment service deletes the file when the database transaction fails', async () => {
  let deleted = null;
  const service = createService({
    async persistOrchestration() { throw new Error('db failed'); }
  }, {
    async deleteFile(attachment) { deleted = attachment; }
  });

  await assert.rejects(() => service.upload('token', { sessionId: 'conversation_a', name: 'receipt.jpg', mimeType: 'image/jpeg', contentBase64: 'ignored' }), /db failed/);
  assert.equal(deleted.id, 'attachment_a');
});

test('object storage outage returns a stable 503 and persists a redacted manual handoff audit', async () => {
  const recorded = [];
  const secret = 'fictional-provider-secret-token-1234567890';
  const storageError = new Error(`COS timeout ${secret}`);
  storageError.code = 'OBJECT_STORAGE_PROVIDER_TIMEOUT';
  const service = createService({
    async persistOrchestration(before, after) {
      recorded.push({ before, after });
    }
  }, {
    deriveAttachmentId() { return 'attachment_storage_failure'; },
    async saveFile() { throw storageError; }
  });

  await assert.rejects(
    () => service.upload('token', {
      requestId: 'request-storage-failure',
      traceId: 'trace-storage-failure',
      idempotencyKey: 'customer-upload:conversation_a:storage-failure',
      sessionId: 'conversation_a',
      name: '客户敏感资料.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => {
      assert.equal(error.code, 'ATTACHMENT_STORAGE_UNAVAILABLE');
      assert.equal(error.httpStatus, 503);
      assert.equal(error.manualHandoffRequired, true);
      assert.equal(error.manualHandoffRecorded, true);
      assert.match(error.ticketId, /^ticket_attachment_storage_/);
      return true;
    }
  );

  assert.equal(recorded.length, 1);
  const ticket = recorded[0].after.tickets.find((item) => item.id.startsWith('ticket_attachment_storage_'));
  assert.equal(ticket.status, 'open');
  assert.equal(ticket.statusLabel, '待财税人员接管');
  assert.equal(ticket.responsibleRole, 'finance_operator');
  const audit = recorded[0].after.auditLogs.find(
    (item) => item.action === 'attachment_storage:manual_handoff_required'
  );
  assert.equal(audit.organizationId, 'org_a');
  assert.equal(audit.enterpriseId, 'ent_a');
  assert.equal(audit.actorUserId, 'customer_a');
  assert.equal(audit.sessionId, 'conversation_a');
  assert.equal(audit.requestId, 'request-storage-failure');
  assert.equal(audit.resourceId, 'attachment_storage_failure');
  assert.equal(audit.result, 'failed');
  assert.equal(audit.details.traceId, 'trace-storage-failure');
  assert.equal(audit.details.taskId, null);
  assert.equal(audit.details.providerErrorCode, 'OBJECT_STORAGE_PROVIDER_TIMEOUT');
  assert.equal(audit.details.manualHandoff.finalStatus, 'pending_manual');
  const serialized = JSON.stringify(recorded[0].after);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('客户敏感资料.jpg'), false);
});

test('storage outage never claims a handoff record when audit persistence also fails', async () => {
  const storageError = new Error('provider unavailable');
  storageError.code = 'OBJECT_STORAGE_PROVIDER_REQUEST_FAILED';
  const service = createService({
    async persistOrchestration() {
      throw new Error('audit database unavailable');
    }
  }, {
    deriveAttachmentId() { return 'attachment_unrecorded_failure'; },
    async saveFile() { throw storageError; }
  });

  await assert.rejects(
    () => service.upload('token', {
      requestId: 'request-unrecorded-failure',
      traceId: 'trace-unrecorded-failure',
      idempotencyKey: 'customer-upload:conversation_a:unrecorded-failure',
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error.code === 'ATTACHMENT_STORAGE_UNAVAILABLE'
      && error.httpStatus === 503
      && error.manualHandoffRequired === true
      && error.manualHandoffRecorded === false
      && error.ticketId === null
  );
});

test('security scan outage returns 503 and persists only a redacted manual handoff', async () => {
  const recorded = [];
  let bookkeepingCalls = 0;
  let orchestrationCalls = 0;
  const secret = 'fictional-scanner-secret-from-upstream-body';
  const scanError = new Error(`scanner timeout ${secret}`);
  scanError.code = 'ATTACHMENT_SECURITY_SCAN_PROVIDER_TIMEOUT';
  const service = createService({
    async persistOrchestration(before, after) {
      recorded.push({ before, after });
    }
  }, {
    deriveAttachmentId() { return 'attachment_scan_timeout'; },
    async saveFile() { throw scanError; },
    async processBookkeeping() {
      bookkeepingCalls += 1;
      return {};
    },
    async orchestrate() {
      orchestrationCalls += 1;
      return {};
    }
  });

  await assert.rejects(
    () => service.upload('token', {
      requestId: 'request-scan-timeout',
      traceId: 'trace-scan-timeout',
      idempotencyKey: 'customer-upload:conversation_a:scan-timeout',
      sessionId: 'conversation_a',
      name: '客户身份证资料.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error.code === 'ATTACHMENT_SECURITY_CHECK_UNAVAILABLE'
      && error.httpStatus === 503
      && error.manualHandoffRequired === true
      && error.manualHandoffRecorded === true
      && /^ticket_attachment_scan_/.test(error.ticketId)
  );

  const ticket = recorded[0].after.tickets.find(
    (item) => item.source === 'attachment_security_scan_failure'
  );
  assert.equal(ticket.typeLabel, '附件安全复核');
  assert.equal(ticket.status, 'open');
  const audit = recorded[0].after.auditLogs.find(
    (item) => item.action === 'attachment_security_scan:manual_handoff_required'
  );
  assert.equal(audit.result, 'failed');
  assert.equal(audit.details.providerErrorCode, 'ATTACHMENT_SECURITY_SCAN_PROVIDER_TIMEOUT');
  assert.equal(audit.details.manualHandoff.finalStatus, 'pending_manual');
  const serialized = JSON.stringify(recorded[0].after);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('客户身份证资料.jpg'), false);
  assert.equal(bookkeepingCalls, 0);
  assert.equal(orchestrationCalls, 0);
});

test('malicious attachment is rejected with urgent manual review and no success response', async () => {
  let persisted = null;
  const scanError = new Error('provider raw malware signature must not be exposed');
  scanError.code = 'ATTACHMENT_SECURITY_SCAN_MALICIOUS';
  const service = createService({
    async persistOrchestration(before, after) {
      persisted = { before, after };
    }
  }, {
    deriveAttachmentId() { return 'attachment_scan_malicious'; },
    async saveFile() { throw scanError; }
  });

  await assert.rejects(
    () => service.upload('token', {
      requestId: 'request-scan-malicious',
      idempotencyKey: 'customer-upload:conversation_a:scan-malicious',
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error.code === 'ATTACHMENT_SECURITY_CHECK_REJECTED'
      && error.httpStatus === 422
      && error.manualHandoffRecorded === true
  );

  const ticket = persisted.after.tickets.find(
    (item) => item.source === 'attachment_security_scan_failure'
  );
  assert.equal(ticket.priority, 'urgent');
  assert.equal(ticket.statusLabel, '待财税人员接管');
  assert.equal(
    JSON.stringify(persisted.after).includes('provider raw malware signature'),
    false
  );
});

test('successful attachment audit records bounded scan evidence without file contents', async () => {
  let persisted = null;
  const sha256 = 'a'.repeat(64);
  const service = createService({
    async persistOrchestration(before, after) {
      persisted = { before, after };
    }
  }, {
    async saveFile() {
      return {
        id: 'attachment_scanned',
        name: '客户资料.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        contentSha256: sha256,
        storageKey: 'org_a/ent_a/attachment_scanned.jpg',
        storageVersionId: 'cos-version-1',
        ocrStatus: 'reserved',
        securityScan: {
          provider: 'fixture_scanner',
          verdict: 'clean',
          contentSha256: sha256,
          scannedBytes: 12,
          engineVersion: 'fixture-1.0',
          signatureVersion: 'signatures-20260729',
          ruleVersion: 'attachment-v1',
          attemptCount: 1,
          scannedAt: '2026-07-29T00:00:00.000Z'
        },
        createdAt: 'after'
      };
    }
  });

  const result = await service.upload('token', {
    sessionId: 'conversation_a',
    name: '客户资料.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'must-not-enter-audit'
  });

  assert.equal(result.ok, true);
  const audit = persisted.after.auditLogs.find(
    (item) => item.action === 'attachment:uploaded'
  );
  assert.equal(audit.details.securityScan.verdict, 'clean');
  assert.equal(audit.details.securityScan.contentSha256, sha256);
  assert.equal(audit.details.securityScan.engineVersion, 'fixture-1.0');
  assert.equal(audit.details.storageVersionId, 'cos-version-1');
  assert.equal(JSON.stringify(audit).includes('must-not-enter-audit'), false);
  assert.equal(JSON.stringify(audit).includes('客户资料.jpg'), false);
});

test('object storage read outage records a scoped handoff and never exposes the provider error', async () => {
  const attachment = {
    id: 'attachment_download_failure',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    conversationId: 'conversation_a',
    uploadedBy: 'customer_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    size: 12,
    contentSha256: 'hash',
    storageKey: 'org_a/ent_a/attachment_download_failure.jpg',
    processingStatus: 'processed'
  };
  let persisted = null;
  const service = createService({
    async persistOrchestration(before, after) { persisted = { before, after }; }
  }, {
    attachmentRepository: {
      async findAuthorized() { return attachment; }
    },
    downloadAuthorizer: {
      verify() { return { attachmentId: attachment.id }; }
    },
    async readFile() {
      const error = new Error('upstream body included a secret');
      error.code = 'OBJECT_STORAGE_PROVIDER_REQUEST_FAILED';
      throw error;
    }
  });

  await assert.rejects(
    () => service.download('token', 'grant', {
      requestId: 'request-download-failure',
      traceId: 'trace-download-failure'
    }),
    (error) => error.code === 'ATTACHMENT_STORAGE_UNAVAILABLE'
      && error.httpStatus === 503
      && error.manualHandoffRecorded === true
  );

  const audit = persisted.after.auditLogs.find(
    (item) => item.action === 'attachment_storage:manual_handoff_required'
  );
  assert.equal(audit.resourceId, attachment.id);
  assert.equal(audit.details.operation, 'download');
  assert.equal(audit.details.traceId, 'trace-download-failure');
  assert.equal(JSON.stringify(persisted.after).includes('upstream body included a secret'), false);
});

test('postgres attachment service loads only the authorized conversation store', async () => {
  let scopedLoads = 0;
  const service = createService({
    async loadConsultationStore() {
      scopedLoads += 1;
      return scopedStore();
    },
    async persistOrchestration() {},
  }, {
    bootstrapRepository: {
      async load() { throw new Error('aggregate bootstrap must not be used'); }
    }
  });

  const result = await service.upload('token', {
    sessionId: 'conversation_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'ignored'
  });

  assert.equal(result.ok, true);
  assert.equal(scopedLoads, 1);
});

test('postgres attachment service persists a newly created first session', async () => {
  let persisted = null;
  const base = scopedStore();
  base.sessions = [];
  const service = createService({
    async loadConsultationStore() { return { ...structuredClone(base), organizations: [], enterprises: [], users: [], userEnterpriseAccess: [] }; },
    async persistOrchestration(before, after) { persisted = { before, after }; },
  }, {
    bootstrapRepository: { async load() { return structuredClone(base); } },
    ensureSession(store) {
      const session = { id: 'conversation_new', organizationId: 'org_a', tenantId: 'org_a', enterpriseId: 'ent_a', customerUserId: 'customer_a', messages: [], createdAt: 'before', updatedAt: 'before' };
      store.sessions.push(session);
      return session;
    }
  });

  const result = await service.upload('token', {
    name: 'receipt.jpg', mimeType: 'image/jpeg', contentBase64: 'ignored'
  });

  assert.equal(result.sessionId, 'conversation_new');
  assert.equal(persisted.before.sessions.length, 0);
  assert.equal(persisted.after.sessions.length, 1);
});

test('pending invoice supplement upload stays on the invoice and does not create bookkeeping work', async () => {
  const base = scopedStore();
  base.invoices.push({
    id: 'invoice_a',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    sessionId: 'conversation_a',
    status: 'supplement_required',
    version: 4
  });
  let bookkeepingCalls = 0;
  let orchestrationCalls = 0;
  let persisted = null;
  const service = createService({
    async loadConsultationStore() { return structuredClone(base); },
    async persistOrchestration(before, after, options) {
      persisted = { before, after, options };
    }
  }, {
    processBookkeeping() {
      bookkeepingCalls += 1;
      throw new Error('bookkeeping must not run');
    },
    async orchestrate() {
      orchestrationCalls += 1;
      throw new Error('new orchestration must not run');
    }
  });

  const result = await service.upload('token', {
    sessionId: 'conversation_a',
    name: '销项发票清单.pdf',
    mimeType: 'application/pdf',
    contentBase64: 'ignored'
  });

  assert.equal(result.intent, 'invoice');
  assert.equal(result.bookkeeping, null);
  assert.equal(bookkeepingCalls, 0);
  assert.equal(orchestrationCalls, 0);
  assert.equal(persisted.after.invoices[0].status, 'supplement_required');
  assert.equal(persisted.after.bookkeepingDocuments.length, 0);
  assert.equal(persisted.after.voucherDrafts.length, 0);
  const uploaded = persisted.after.sessions[0].messages.find((message) => message.attachment?.id === 'attachment_a');
  assert.equal(uploaded.content, '补充开票资料：receipt.jpg');
  assert.equal(uploaded.attachment.invoiceId, 'invoice_a');
  assert.equal(uploaded.attachment.reviewStatus, 'pending');
  assert.equal(uploaded.attachment.reviewVersion, 1);
  assert.match(result.response, /等待财税人员人工核对/);
});

test('postgres attachment service persists a rejected attachment replacement as a new pending review', async () => {
  const base = scopedStore();
  base.invoices.push({
    id: 'invoice_replacement',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    sessionId: 'conversation_a',
    status: 'supplement_required',
    supplementCycle: 1,
    supplementRequestedAt: '2026-07-18T00:00:00.000Z',
    supplementAttachmentReviews: {
      attachment_original: {
        attachmentId: 'attachment_original',
        status: 'rejected',
        reason: '缺少发票号码',
        reviewedBy: 'service_a',
        reviewedAt: '2026-07-18T00:02:00.000Z',
        version: 2
      }
    },
    version: 4
  });
  base.sessions[0].messages.push({
    id: 'message_original',
    role: 'user',
    content: '补充开票资料：不完整清单.pdf',
    createdAt: '2026-07-18T00:01:00.000Z',
    attachment: {
      id: 'attachment_original',
      name: '不完整清单.pdf',
      invoiceId: 'invoice_replacement',
      supplementCycle: 1,
      reviewStatus: 'pending',
      reviewVersion: 1
    }
  });
  let persisted = null;
  const service = createService({
    async loadConsultationStore() { return structuredClone(base); },
    async persistOrchestration(before, after, options) {
      persisted = { before, after, options };
    }
  });

  const result = await service.upload('token', {
    sessionId: 'conversation_a',
    replacesAttachmentId: 'attachment_original',
    name: '完整清单.pdf',
    mimeType: 'application/pdf',
    contentBase64: 'ignored'
  });

  const uploaded = persisted.after.sessions[0].messages
    .find((message) => message.attachment?.id === 'attachment_a');
  assert.equal(uploaded.attachment.replacesAttachmentId, 'attachment_original');
  assert.equal(uploaded.attachment.reviewStatus, 'pending');
  assert.equal(persisted.after.invoices[0].version, 5);
  assert.equal(result.attachment.replacesAttachmentId, 'attachment_original');
  assert.match(result.response, /替代资料已收到/);
});

test('invoice supplement routing never crosses the trusted organization and enterprise scope', async () => {
  const base = scopedStore();
  base.invoices.push({
    id: 'invoice_other',
    organizationId: 'org_other',
    enterpriseId: 'ent_other',
    sessionId: 'conversation_a',
    status: 'supplement_required',
    version: 2
  });
  let bookkeepingCalls = 0;
  const service = createService({
    async loadConsultationStore() { return structuredClone(base); },
    async persistOrchestration() {}
  }, {
    processBookkeeping(currentStore) {
      bookkeepingCalls += 1;
      const document = { id: 'document_scoped', organizationId: 'org_a', enterpriseId: 'ent_a' };
      currentStore.bookkeepingDocuments.push(document);
      return { document, ocrResult: { status: 'succeeded' }, voucherDraft: { id: 'voucher_scoped' } };
    }
  });

  const result = await service.upload('token', {
    sessionId: 'conversation_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'ignored'
  });

  assert.equal(bookkeepingCalls, 1);
  assert.equal(result.intent, 'bookkeeping');
});

test('limited production rejects real upload before file or database access', async () => {
  const calls = { load: 0, save: 0, persist: 0 };
  const service = createService({
    async loadConsultationStore() { calls.load += 1; return scopedStore(); },
    async persistOrchestration() { calls.persist += 1; }
  }, {
    environment: {
      PRODUCTION_CAPACITY_PROFILE: 'limited_2vcpu',
      REAL_ATTACHMENT_UPLOAD_ENABLED: 'false'
    },
    async saveFile() { calls.save += 1; return {}; }
  });

  await assert.rejects(
    () => service.upload('token', { sessionId: 'conversation_a', name: 'receipt.jpg' }),
    (error) => error.code === 'ATTACHMENT_STORAGE_NOT_ENABLED' && error.httpStatus === 503
  );
  assert.deepEqual(calls, { load: 0, save: 0, persist: 0 });
});

test('finance operator can upload an execution receipt only for an accessible active task', async () => {
  const base = scopedStore();
  base.users.push({
    id: 'operator_a',
    organizationId: 'org_a',
    tenantId: 'org_a',
    role: 'service',
    roles: ['finance_operator'],
    permissions: ['conversation.read', 'conversation.write', 'execution.manage'],
    status: 'active'
  });
  base.userEnterpriseAccess.push({
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    userId: 'operator_a'
  });
  base.taxTasks.push({
    id: 'task_receipt_a',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    status: 'manual_executing',
    idempotencyKey: 'chat:conversation_a:manual-execution'
  });
  let persisted = null;
  let orchestrationCalls = 0;
  const service = createService({
    async loadConsultationStore() { return structuredClone(base); },
    async persistOrchestration(before, after, options) {
      persisted = { before, after, options };
    }
  }, {
    actor: base.users.at(-1),
    async orchestrate() {
      orchestrationCalls += 1;
      throw new Error('execution receipt must not create a new AI task');
    }
  });

  const result = await service.upload('token', {
    purpose: 'execution_receipt',
    taskId: 'task_receipt_a',
    idempotencyKey: 'receipt:task_receipt_a:1:file',
    sessionId: 'conversation_a',
    name: 'tax-receipt.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'ignored'
  });

  assert.equal(result.ok, true);
  assert.equal(result.intent, 'execution_receipt');
  assert.equal(result.taskId, 'task_receipt_a');
  assert.equal(orchestrationCalls, 0);
  assert.equal(persisted.options.attachment.purpose, 'execution_receipt');
  assert.equal(persisted.options.attachment.taskId, 'task_receipt_a');
  const uploadAudit = persisted.after.auditLogs.find(
    (item) => item.action === 'attachment:uploaded'
  );
  assert.equal(uploadAudit.resourceId, 'attachment_a');
  assert.equal(uploadAudit.details.purpose, 'execution_receipt');
  assert.equal(uploadAudit.details.taskId, 'task_receipt_a');
});

test('T80 owner can upload an execution receipt for an approved processing task without legacy task prefixes', async () => {
  const base = scopedStore();
  const actor = {
    id: 'operator_t80',
    organizationId: 'org_a',
    tenantId: 'org_a',
    role: 'service',
    roles: ['accounting_operator'],
    permissions: ['conversation.read', 'execution.manage'],
    status: 'active'
  };
  base.users.push(actor);
  base.userEnterpriseAccess.push({
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    userId: actor.id
  });
  const task = t80ReceiptTask({ ownerUserId: actor.id });
  const mutationStore = {
    ...structuredClone(base),
    taxTasks: [task]
  };
  const calls = [];
  let persisted = null;
  const service = createService({
    async loadConsultationStore() {
      return { ...structuredClone(base), taxTasks: [] };
    },
    async loadMutationStore(context, taskId) {
      calls.push({ context, taskId });
      return structuredClone(mutationStore);
    },
    async persistOrchestration(before, after, options) {
      persisted = { before, after, options };
    }
  }, { actor });

  const result = await service.upload('token', {
    purpose: 'execution_receipt',
    taskId: task.id,
    idempotencyKey: 't80-attachment-upload:task_t80_receipt:file',
    sessionId: 'conversation_a',
    name: 't80-receipt.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'ignored'
  });

  assert.equal(result.ok, true);
  assert.equal(result.taskId, task.id);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].taskId, task.id);
  assert.equal(calls[0].context.organizationId, 'org_a');
  assert.equal(persisted.options.attachment.taskId, task.id);
  assert.notEqual(persisted.options.attachment.conversationId, 'conversation_a');
  const isolatedSession = persisted.after.sessions.find(
    (item) => item.currentIntent === 'execution_receipt'
  );
  assert.ok(isolatedSession);
  assert.equal(isolatedSession.customerUserId, actor.id);
  assert.equal(persisted.options.attachment.conversationId, isolatedSession.id);
  assert.equal(
    persisted.after.sessions.find((item) => item.id === 'conversation_a')?.customerUserId,
    'customer_a'
  );
  assert.equal(
    persisted.after.auditLogs.some((item) => item.action === 'attachment:uploaded'
      && item.details.purpose === 'execution_receipt'
      && item.details.taskId === task.id),
    true
  );
});

test('T80 receipt without a chat session derives an isolated evidence session from the scoped task enterprise', async () => {
  const base = scopedStore();
  const actor = {
    id: 'operator_t80_multi_enterprise',
    organizationId: 'org_a',
    tenantId: 'org_a',
    enterpriseId: 'ent_a',
    role: 'service',
    roles: ['accounting_operator'],
    permissions: ['conversation.read', 'standard_workflow.transition'],
    status: 'active'
  };
  base.enterprises.push({ id: 'ent_b', organizationId: 'org_a', status: 'active' });
  base.sessions.push({
    id: 'conversation_customer_ent_b',
    organizationId: 'org_a',
    tenantId: 'org_a',
    enterpriseId: 'ent_b',
    customerUserId: 'customer_ent_b',
    messages: [],
    createdAt: 'before',
    updatedAt: 'before'
  });
  base.users.push(actor);
  base.userEnterpriseAccess.push({
    organizationId: 'org_a',
    enterpriseId: 'ent_b',
    userId: actor.id
  });
  const task = t80ReceiptTask({ ownerUserId: actor.id });
  task.enterpriseId = 'ent_b';
  task.t80Execution.enterpriseId = 'ent_b';
  const mutationStore = {
    ...structuredClone(base),
    enterprises: base.enterprises.filter((item) => item.id === 'ent_b'),
    userEnterpriseAccess: base.userEnterpriseAccess.filter(
      (item) => item.userId === actor.id && item.enterpriseId === 'ent_b'
    ),
    sessions: base.sessions.filter((item) => item.enterpriseId === 'ent_b'),
    taxTasks: [task]
  };
  let consultationLoads = 0;
  let mutationLoads = 0;
  let persisted = null;
  const service = createService({
    async loadConsultationStore() {
      consultationLoads += 1;
      return structuredClone(base);
    },
    async loadMutationStore(context, taskId) {
      mutationLoads += 1;
      assert.equal(context.organizationId, 'org_a');
      assert.equal(taskId, task.id);
      return structuredClone(mutationStore);
    },
    async persistOrchestration(before, after, options) {
      persisted = { before, after, options };
    }
  }, { actor });

  const result = await service.upload('token', {
    purpose: 'execution_receipt',
    taskId: task.id,
    idempotencyKey: 't80-no-session:task_t80_receipt:file',
    name: 't80-receipt.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'ignored'
  });

  assert.equal(result.ok, true);
  assert.equal(result.taskId, task.id);
  assert.equal(consultationLoads, 0);
  assert.equal(mutationLoads, 1);
  assert.equal(persisted.before.sessions.length, 1);
  assert.equal(persisted.after.sessions.length, 2);
  const customerSession = persisted.after.sessions.find(
    (item) => item.id === 'conversation_customer_ent_b'
  );
  assert.equal(customerSession.customerUserId, 'customer_ent_b');
  const isolatedSession = persisted.after.sessions.find(
    (item) => item.id !== 'conversation_customer_ent_b'
  );
  assert.equal(isolatedSession.enterpriseId, 'ent_b');
  assert.equal(isolatedSession.customerUserId, actor.id);
  const sessionDigest = crypto.createHash('sha256').update(JSON.stringify({
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    taskId: task.id
  })).digest('hex').slice(0, 40);
  assert.equal(
    isolatedSession.id,
    `session_t80_receipt_${sessionDigest}`
  );
  assert.equal(persisted.options.attachment.enterpriseId, 'ent_b');
  assert.equal(persisted.options.attachment.conversationId, isolatedSession.id);
});

test('client service and accounting owners can upload T80 receipts with standard workflow transition only', async () => {
  for (const [role, workflowId] of [
    ['client_service', 'customer_acceptance_handover'],
    ['accounting_operator', 'bookkeeping_review_posting']
  ]) {
    const base = scopedStore();
    const actor = {
      id: `operator_${role}`,
      organizationId: 'org_a',
      tenantId: 'org_a',
      role: 'service',
      roles: [role],
      permissions: ['conversation.read', 'standard_workflow.transition'],
      status: 'active'
    };
    base.users.push(actor);
    base.userEnterpriseAccess.push({ organizationId: 'org_a', enterpriseId: 'ent_a', userId: actor.id });
    const task = t80ReceiptTask({ ownerUserId: actor.id, ownerRole: role, workflowId });
    let saveCalls = 0;
    const service = createService({
      async loadConsultationStore() { return { ...structuredClone(base), taxTasks: [] }; },
      async loadMutationStore() { return { ...structuredClone(base), taxTasks: [task] }; },
      async persistOrchestration() {}
    }, {
      actor,
      async saveFile() {
        saveCalls += 1;
        return {
          id: `attachment_${role}`,
          name: 'receipt.jpg',
          mimeType: 'image/jpeg',
          size: 12,
          contentSha256: 'hash',
          storageKey: `org_a/ent_a/${role}/receipt.jpg`,
          processingStatus: 'processed',
          createdAt: 'after'
        };
      }
    });

    const result = await service.upload('token', {
      purpose: 'execution_receipt',
      taskId: task.id,
      idempotencyKey: `t80-standard-transition:${role}`,
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    });

    assert.equal(result.ok, true, role);
    assert.equal(result.taskId, task.id, role);
    assert.equal(saveCalls, 1, role);
  }
});

test('standard workflow transition alone cannot upload a legacy execution receipt', async () => {
  const base = scopedStore();
  const actor = {
    id: 'operator_standard_only',
    organizationId: 'org_a',
    tenantId: 'org_a',
    role: 'service',
    roles: ['accounting_operator'],
    permissions: ['conversation.read', 'standard_workflow.transition'],
    status: 'active'
  };
  base.users.push(actor);
  base.userEnterpriseAccess.push({ organizationId: 'org_a', enterpriseId: 'ent_a', userId: actor.id });
  base.taxTasks.push({
    id: 'task_legacy_receipt',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    status: 'manual_executing',
    idempotencyKey: 'chat:conversation_a:legacy-receipt'
  });
  let saveCalls = 0;
  const service = createService({
    async loadConsultationStore() { return structuredClone(base); },
    async persistOrchestration() {}
  }, {
    actor,
    async saveFile() { saveCalls += 1; return {}; }
  });

  await assert.rejects(
    () => service.upload('token', {
      purpose: 'execution_receipt',
      taskId: 'task_legacy_receipt',
      idempotencyKey: 'legacy-standard-only',
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error.code === 'PERMISSION_DENIED' && error.httpStatus === 403
  );
  assert.equal(saveCalls, 0);
});

test('T80 execution receipt upload fails closed unless review, owner and unbound receipt gates all hold', async () => {
  const actor = {
    id: 'operator_t80',
    organizationId: 'org_a',
    tenantId: 'org_a',
    role: 'service',
    roles: ['accounting_operator'],
    permissions: ['conversation.read', 'execution.manage'],
    status: 'active'
  };
  for (const [name, mutateTask] of [
    ['review pending', (task) => { task.t80Execution.state.reviewStatus = 'pending'; }],
    ['wrong owner', (task) => { task.t80Execution.state.owner.userId = 'another_operator'; }],
    ['receipt already bound', (task) => { task.t80Execution.state.receiptId = 'existing_receipt'; }],
    ['not processing', (task) => { task.t80Execution.state.mainStatus = 'reviewing'; }],
    ['accounting write missing', (task) => {
      task.t80Execution.state.accountingServiceWriteId = null;
      task.t80Execution.state.execution.accountingServiceWriteId = '';
    }],
    ['external authorization missing', (task) => {
      task.t80Execution.workflowId = 'invoice_application_review';
      task.t80Execution.state.accountingServiceWriteId = null;
      task.t80Execution.state.execution = null;
      task.t80Execution.state.authorizationStatus = 'pending';
      task.t80Execution.state.authorization = null;
      task.t80Execution.state.externalAuthorizationId = null;
    }],
    ['external authorization expired', (task) => {
      task.t80Execution.workflowId = 'filing_authorization_receipt';
      task.t80Execution.state.accountingServiceWriteId = null;
      task.t80Execution.state.execution = null;
      task.t80Execution.state.authorizationStatus = 'approved';
      task.t80Execution.state.authorization = { validUntil: '2020-01-01T00:00:00.000Z' };
      task.t80Execution.state.externalAuthorizationId = 'expired_authorization';
    }],
    ['receipt not required', (task) => { task.t80Execution.workflowId = 'monthly_risk_summary'; }]
  ]) {
    const base = scopedStore();
    base.users.push(actor);
    base.userEnterpriseAccess.push({ organizationId: 'org_a', enterpriseId: 'ent_a', userId: actor.id });
    const task = t80ReceiptTask({ ownerUserId: actor.id });
    mutateTask(task);
    let saveCalls = 0;
    const service = createService({
      async loadConsultationStore() { return { ...structuredClone(base), taxTasks: [] }; },
      async loadMutationStore() { return { ...structuredClone(base), taxTasks: [task] }; },
      async persistOrchestration() {}
    }, {
      actor,
      async saveFile() { saveCalls += 1; return {}; }
    });

    await assert.rejects(
      () => service.upload('token', {
        purpose: 'execution_receipt',
        taskId: task.id,
        idempotencyKey: `t80-invalid:${name}`,
        sessionId: 'conversation_a',
        name: 'receipt.jpg',
        mimeType: 'image/jpeg',
        contentBase64: 'ignored'
      }),
      (error) => error.code === 'ATTACHMENT_TASK_STATE_INVALID'
        && error.httpStatus === 409,
      name
    );
    assert.equal(saveCalls, 0, name);
  }
});

test('customer cannot label an upload as an execution receipt', async () => {
  let saveCalls = 0;
  let loadCalls = 0;
  const service = createService({
    async loadConsultationStore() { loadCalls += 1; return scopedStore(); },
    async persistOrchestration() {}
  }, {
    async saveFile() {
      saveCalls += 1;
      return {};
    }
  });

  await assert.rejects(
    () => service.upload('token', {
      purpose: 'execution_receipt',
      taskId: 'task_a',
      idempotencyKey: 'receipt:task_a:1:file',
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error.code === 'PERMISSION_DENIED' && error.httpStatus === 403
  );
  assert.equal(loadCalls, 0);
  assert.equal(saveCalls, 0);
});

test('execution receipt rejects a task outside the active receipt states', async () => {
  const base = scopedStore();
  const actor = {
    id: 'operator_a',
    organizationId: 'org_a',
    tenantId: 'org_a',
    role: 'service',
    roles: ['finance_operator'],
    permissions: ['conversation.read', 'conversation.write', 'execution.manage'],
    status: 'active'
  };
  base.users.push(actor);
  base.userEnterpriseAccess.push({ organizationId: 'org_a', enterpriseId: 'ent_a', userId: actor.id });
  base.taxTasks.push({
    id: 'task_completed',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    status: 'completed_with_evidence',
    idempotencyKey: 'chat:conversation_a:completed'
  });
  const service = createService({
    async loadConsultationStore() { return structuredClone(base); },
    async persistOrchestration() {}
  }, { actor });

  await assert.rejects(
    () => service.upload('token', {
      purpose: 'execution_receipt',
      taskId: 'task_completed',
      idempotencyKey: 'receipt:task_completed:1:file',
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error.code === 'ATTACHMENT_TASK_STATE_INVALID' && error.httpStatus === 409
  );
});

test('idempotent upload replay returns the existing attachment without rewriting storage or orchestration', async () => {
  let saveCalls = 0;
  let persistCalls = 0;
  const service = createService({
    async persistOrchestration() { persistCalls += 1; }
  }, {
    attachmentRepository: {
      async findAuthorized() {
        return {
          id: 'attachment_replayed',
          organizationId: 'org_a',
          enterpriseId: 'ent_a',
          conversationId: 'conversation_a',
          uploadedBy: 'customer_a',
          name: 'receipt.jpg',
          mimeType: 'image/jpeg',
          size: 12,
          contentSha256: 'expected-content-sha',
          processingStatus: 'processed',
          createdAt: 'before'
        };
      }
    },
    inspectFile() {
      return {
        name: 'receipt.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        contentSha256: 'expected-content-sha'
      };
    },
    deriveAttachmentId() { return 'attachment_replayed'; },
    async saveFile() {
      saveCalls += 1;
      return {};
    }
  });

  const result = await service.upload('token', {
    idempotencyKey: 'customer-upload:conversation_a:file_a',
    sessionId: 'conversation_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'ignored'
  });

  assert.equal(result.replayed, true);
  assert.equal(result.attachment.id, 'attachment_replayed');
  assert.equal(saveCalls, 0);
  assert.equal(persistCalls, 0);
});

test('real upload never replays a historical attachment without matching clean scan evidence', async () => {
  let saveCalls = 0;
  let persisted = null;
  const service = createService({
    async persistOrchestration(before, after) {
      persisted = { before, after };
    }
  }, {
    environment: { REAL_ATTACHMENT_UPLOAD_ENABLED: 'true' },
    attachmentRepository: {
      async findAuthorized() {
        return {
          id: 'attachment_unscanned_replay',
          organizationId: 'org_a',
          enterpriseId: 'ent_a',
          conversationId: 'conversation_a',
          uploadedBy: 'customer_a',
          name: 'receipt.jpg',
          mimeType: 'image/jpeg',
          size: 12,
          contentSha256: 'expected-content-sha',
          processingStatus: 'processed',
          createdAt: 'before'
        };
      }
    },
    inspectFile() {
      return {
        name: 'receipt.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        contentSha256: 'expected-content-sha'
      };
    },
    deriveAttachmentId() { return 'attachment_unscanned_replay'; },
    async saveFile() {
      saveCalls += 1;
      return {};
    }
  });

  await assert.rejects(
    () => service.upload('token', {
      requestId: 'request-unscanned-replay',
      idempotencyKey: 'customer-upload:conversation_a:unscanned-replay',
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error.code === 'ATTACHMENT_SECURITY_CHECK_UNAVAILABLE'
      && error.httpStatus === 503
      && error.manualHandoffRecorded === true
  );

  assert.equal(saveCalls, 0);
  assert.equal(
    persisted.after.auditLogs.some(
      (item) => item.action === 'attachment_security_scan:manual_handoff_required'
        && item.details.providerErrorCode === 'ATTACHMENT_SECURITY_SCAN_EVIDENCE_MISSING'
    ),
    true
  );
});

test('idempotency key reuse with different file content fails without touching storage', async () => {
  let saveCalls = 0;
  const service = createService({
    async persistOrchestration() {}
  }, {
    attachmentRepository: {
      async findAuthorized() {
        return {
          id: 'attachment_replayed',
          organizationId: 'org_a',
          enterpriseId: 'ent_a',
          conversationId: 'conversation_a',
          uploadedBy: 'customer_a',
          name: 'receipt.jpg',
          mimeType: 'image/jpeg',
          size: 12,
          contentSha256: 'old-content-sha'
        };
      }
    },
    inspectFile() {
      return {
        name: 'receipt.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        contentSha256: 'new-content-sha'
      };
    },
    deriveAttachmentId() { return 'attachment_replayed'; },
    async saveFile() {
      saveCalls += 1;
      return {};
    }
  });

  await assert.rejects(
    () => service.upload('token', {
      idempotencyKey: 'customer-upload:conversation_a:file_a',
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error.code === 'ATTACHMENT_IDEMPOTENCY_CONFLICT' && error.httpStatus === 409
  );
  assert.equal(saveCalls, 0);
});

test('execution receipt idempotency cannot be replayed onto a different task', async () => {
  const base = scopedStore();
  const actor = {
    id: 'operator_a',
    organizationId: 'org_a',
    tenantId: 'org_a',
    role: 'service',
    roles: ['finance_operator'],
    permissions: ['conversation.read', 'conversation.write', 'execution.manage'],
    status: 'active'
  };
  base.users.push(actor);
  base.userEnterpriseAccess.push({
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    userId: actor.id
  });
  base.taxTasks.push({
    id: 'task_receipt_new',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    status: 'manual_executing',
    idempotencyKey: 'chat:conversation_a:new-receipt'
  });
  let saveCalls = 0;
  const service = createService({
    async loadConsultationStore() { return structuredClone(base); },
    async persistOrchestration() {}
  }, {
    actor,
    attachmentRepository: {
      async findAuthorized() {
        return {
          id: 'attachment_receipt_replayed',
          organizationId: 'org_a',
          enterpriseId: 'ent_a',
          conversationId: 'conversation_a',
          uploadedBy: 'operator_a',
          name: 'receipt.jpg',
          mimeType: 'image/jpeg',
          size: 12,
          contentSha256: 'expected-content-sha',
          purpose: 'execution_receipt',
          taskId: 'task_receipt_old'
        };
      }
    },
    inspectFile() {
      return {
        name: 'receipt.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        contentSha256: 'expected-content-sha'
      };
    },
    deriveAttachmentId() { return 'attachment_receipt_replayed'; },
    async saveFile() {
      saveCalls += 1;
      return {};
    }
  });

  await assert.rejects(
    () => service.upload('token', {
      purpose: 'execution_receipt',
      taskId: 'task_receipt_new',
      idempotencyKey: 'receipt:shared-idempotency-key',
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error.code === 'ATTACHMENT_IDEMPOTENCY_CONFLICT' && error.httpStatus === 409
  );
  assert.equal(saveCalls, 0);
});

test('concurrent idempotent upload replays the winner and deletes only the losing object version', async () => {
  let authorizedReads = 0;
  const deleted = [];
  const existing = {
    id: 'attachment_concurrent',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    conversationId: 'conversation_a',
    uploadedBy: 'customer_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    size: 12,
    contentSha256: 'expected-content-sha',
    storageKey: 'org_a/ent_a/expected-content/attachment_concurrent.jpg',
    storageVersionId: 'winner-version',
    processingStatus: 'processed',
    createdAt: 'winner-commit'
  };
  const service = createService({
    async persistOrchestration() {
      const conflict = new Error('duplicate attachment');
      conflict.code = '23505';
      throw conflict;
    }
  }, {
    attachmentRepository: {
      async findAuthorized() {
        authorizedReads += 1;
        return authorizedReads === 1 ? null : existing;
      }
    },
    inspectFile() {
      return {
        name: 'receipt.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        contentSha256: 'expected-content-sha'
      };
    },
    deriveAttachmentId() { return 'attachment_concurrent'; },
    async saveFile() {
      return {
        ...existing,
        storageVersionId: 'loser-version'
      };
    },
    async deleteFile(attachment) {
      deleted.push(attachment);
    }
  });

  const result = await service.upload('token', {
    idempotencyKey: 'customer-upload:conversation_a:concurrent',
    sessionId: 'conversation_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'ignored'
  });

  assert.equal(result.replayed, true);
  assert.equal(result.attachment.id, 'attachment_concurrent');
  assert.equal(authorizedReads, 2);
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0].storageVersionId, 'loser-version');
  assert.equal(existing.storageVersionId, 'winner-version');
});

test('concurrent execution receipts for different tasks delete only the rejected object version', async () => {
  const base = scopedStore();
  const actor = {
    id: 'operator_a',
    organizationId: 'org_a',
    tenantId: 'org_a',
    role: 'service',
    roles: ['finance_operator'],
    permissions: ['conversation.read', 'conversation.write', 'execution.manage'],
    status: 'active'
  };
  base.users.push(actor);
  base.userEnterpriseAccess.push({
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    userId: actor.id
  });
  base.taxTasks.push({
    id: 'task_receipt_new',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    status: 'manual_executing',
    idempotencyKey: 'chat:conversation_a:new-receipt'
  });
  let authorizedReads = 0;
  const deleted = [];
  const storageKey = 'org_a/ent_a/expected-content/attachment_shared_receipt.jpg';
  const service = createService({
    async loadConsultationStore() { return structuredClone(base); },
    async persistOrchestration() {
      const conflict = new Error('duplicate attachment');
      conflict.code = '23505';
      throw conflict;
    }
  }, {
    actor,
    attachmentRepository: {
      async findAuthorized() {
        authorizedReads += 1;
        if (authorizedReads === 1) return null;
        return {
          id: 'attachment_shared_receipt',
          organizationId: 'org_a',
          enterpriseId: 'ent_a',
          conversationId: 'conversation_a',
          uploadedBy: 'operator_a',
          name: 'receipt.jpg',
          mimeType: 'image/jpeg',
          size: 12,
          contentSha256: 'expected-content-sha',
          storageKey,
          storageVersionId: 'winner-version',
          purpose: 'execution_receipt',
          taskId: 'task_receipt_old'
        };
      }
    },
    inspectFile() {
      return {
        name: 'receipt.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        contentSha256: 'expected-content-sha'
      };
    },
    deriveAttachmentId() { return 'attachment_shared_receipt'; },
    async saveFile() {
      return {
        id: 'attachment_shared_receipt',
        name: 'receipt.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        contentSha256: 'expected-content-sha',
        storageKey,
        storageVersionId: 'loser-version',
        createdAt: 'after'
      };
    },
    async deleteFile(attachment) {
      deleted.push(attachment);
    }
  });

  await assert.rejects(
    () => service.upload('token', {
      purpose: 'execution_receipt',
      taskId: 'task_receipt_new',
      idempotencyKey: 'receipt:shared-concurrent-key',
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error.code === 'ATTACHMENT_IDEMPOTENCY_CONFLICT' && error.httpStatus === 409
  );
  assert.equal(authorizedReads, 2);
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0].storageVersionId, 'loser-version');
});

test('ambiguous post-commit failure rechecks the deterministic attachment before cleanup', async () => {
  let authorizedReads = 0;
  let deleteCalls = 0;
  const existing = {
    id: 'attachment_ambiguous_commit',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    conversationId: 'conversation_a',
    uploadedBy: 'customer_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    size: 12,
    contentSha256: 'expected-content-sha',
    processingStatus: 'processed',
    createdAt: 'winner-commit'
  };
  const service = createService({
    async persistOrchestration() {
      throw new Error('connection lost after commit');
    }
  }, {
    attachmentRepository: {
      async findAuthorized() {
        authorizedReads += 1;
        return authorizedReads === 1 ? null : existing;
      }
    },
    inspectFile() {
      return {
        name: 'receipt.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        contentSha256: 'expected-content-sha'
      };
    },
    deriveAttachmentId() { return 'attachment_ambiguous_commit'; },
    async saveFile() {
      return {
        ...existing,
        storageKey: 'org_a/ent_a/expected-content/attachment_ambiguous_commit.jpg'
      };
    },
    async deleteFile() {
      deleteCalls += 1;
    }
  });

  const result = await service.upload('token', {
    idempotencyKey: 'customer-upload:conversation_a:ambiguous-commit',
    sessionId: 'conversation_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'ignored'
  });

  assert.equal(result.replayed, true);
  assert.equal(result.attachment.id, 'attachment_ambiguous_commit');
  assert.equal(authorizedReads, 2);
  assert.equal(deleteCalls, 0);
});

test('post-commit reconciliation does not depend on the uploader retaining interactive access', async () => {
  let deleteCalls = 0;
  let authorizedReads = 0;
  let commitCandidateReads = 0;
  const existing = {
    id: 'attachment_access_revoked',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    conversationId: 'conversation_a',
    uploadedBy: 'customer_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    size: 12,
    contentSha256: 'expected-content-sha',
    storageKey: 'org_a/ent_a/expected-content/attachment_access_revoked.jpg',
    purpose: 'customer_material',
    taskId: 'task_a',
    processingStatus: 'processed',
    createdAt: 'winner-commit'
  };
  const service = createService({
    async persistOrchestration() {
      throw new Error('connection lost after commit');
    }
  }, {
    attachmentRepository: {
      async findAuthorized() {
        authorizedReads += 1;
        return null;
      },
      async findCommitCandidate(context) {
        commitCandidateReads += 1;
        assert.deepEqual(context, {
          organizationId: 'org_a',
          enterpriseId: 'ent_a',
          conversationId: 'conversation_a',
          uploadedBy: 'customer_a',
          attachmentId: 'attachment_access_revoked'
        });
        return existing;
      }
    },
    inspectFile() {
      return {
        name: 'receipt.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        contentSha256: 'expected-content-sha'
      };
    },
    deriveAttachmentId() { return existing.id; },
    async saveFile() { return existing; },
    async deleteFile() {
      deleteCalls += 1;
    }
  });

  const result = await service.upload('token', {
    idempotencyKey: 'customer-upload:conversation_a:access-revoked',
    sessionId: 'conversation_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    contentBase64: 'ignored'
  });

  assert.equal(result.replayed, true);
  assert.equal(authorizedReads, 1);
  assert.equal(commitCandidateReads, 1);
  assert.equal(deleteCalls, 0);
});

test('ambiguous commit with an unavailable database recheck retains the object for manual verification', async () => {
  let authorizedReads = 0;
  let persistCalls = 0;
  let deleteCalls = 0;
  let recorded = null;
  const service = createService({
    async persistOrchestration(before, after) {
      persistCalls += 1;
      if (persistCalls === 1) throw new Error('connection lost after commit');
      recorded = { before, after };
    }
  }, {
    attachmentRepository: {
      async findAuthorized() {
        authorizedReads += 1;
        if (authorizedReads === 1) return null;
        throw new Error('database recheck unavailable');
      }
    },
    deriveAttachmentId() { return 'attachment_commit_unknown'; },
    async saveFile() {
      return {
        id: 'attachment_commit_unknown',
        name: 'receipt.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        contentSha256: 'hash',
        storageKey: 'org_a/ent_a/hash/attachment_commit_unknown.jpg',
        createdAt: 'after'
      };
    },
    async deleteFile() {
      deleteCalls += 1;
    }
  });

  await assert.rejects(
    () => service.upload('token', {
      requestId: 'request-commit-unknown',
      traceId: 'trace-commit-unknown',
      idempotencyKey: 'customer-upload:commit-unknown',
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error.code === 'ATTACHMENT_STORAGE_UNAVAILABLE'
      && error.manualHandoffRecorded === true
  );
  assert.equal(deleteCalls, 0);
  assert.equal(persistCalls, 2);
  const audit = recorded.after.auditLogs.find(
    (item) => item.action === 'attachment_storage:manual_handoff_required'
  );
  assert.equal(audit.details.operation, 'rollback_delete');
  assert.equal(audit.details.providerErrorCode, 'ATTACHMENT_COMMIT_STATUS_UNKNOWN');
});

test('failed rollback deletion becomes an auditable manual cleanup handoff', async () => {
  let persistCalls = 0;
  let recorded = null;
  const cleanupError = new Error('do not persist this provider detail');
  cleanupError.code = 'OBJECT_STORAGE_PROVIDER_REQUEST_FAILED';
  const service = createService({
    async persistOrchestration(before, after) {
      persistCalls += 1;
      if (persistCalls === 1) throw new Error('database transaction failed');
      recorded = { before, after };
    }
  }, {
    deriveAttachmentId() { return 'attachment_cleanup_failure'; },
    async deleteFile() { throw cleanupError; }
  });

  await assert.rejects(
    () => service.upload('token', {
      requestId: 'request-cleanup-failure',
      traceId: 'trace-cleanup-failure',
      idempotencyKey: 'customer-upload:conversation_a:cleanup-failure',
      sessionId: 'conversation_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'ignored'
    }),
    (error) => error.code === 'ATTACHMENT_STORAGE_UNAVAILABLE'
      && error.httpStatus === 503
      && error.manualHandoffRecorded === true
  );

  assert.equal(persistCalls, 2);
  const audit = recorded.after.auditLogs.find(
    (item) => item.action === 'attachment_storage:manual_handoff_required'
  );
  assert.equal(audit.resourceId, 'attachment_a');
  assert.equal(audit.details.operation, 'rollback_delete');
  assert.equal(audit.details.traceId, 'trace-cleanup-failure');
  assert.equal(
    JSON.stringify(recorded.after).includes('do not persist this provider detail'),
    false
  );
});

test('download grant is bound to the authenticated user session and rechecks attachment scope', async () => {
  const attachment = {
    id: 'attachment_a',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    conversationId: 'conversation_a',
    uploadedBy: 'customer_a',
    name: 'receipt.jpg',
    mimeType: 'image/jpeg',
    size: 12,
    contentSha256: 'a'.repeat(64),
    storageKey: 'org_a/ent_a/attachment_a.jpg',
    processingStatus: 'processed',
    securityScan: {
      provider: 'clamav',
      verdict: 'clean',
      contentSha256: 'a'.repeat(64),
      scannedBytes: 12,
      engineVersion: '1.4.3',
      signatureVersion: '20260729',
      attemptCount: 1,
      scannedAt: new Date().toISOString()
    }
  };
  const authorizedQueries = [];
  const accessAudits = [];
  const service = createService({
    async persistOrchestration() {}
  }, {
    environment: {
      NODE_ENV: 'production',
      ATTACHMENT_STORAGE_PROVIDER: 'cos'
    },
    attachmentRepository: {
      async findAuthorized(context) {
        authorizedQueries.push(context);
        return attachment;
      },
      async appendAudit(audit) {
        accessAudits.push(audit);
      }
    },
    downloadAuthorizer: {
      issue(input) {
        assert.equal(input.actorUserId, 'customer_a');
        assert.equal(input.authSessionId, 'auth_a');
        return { token: 'grant_a', expiresAt: '2026-07-29T00:05:00.000Z' };
      },
      verify(token, binding) {
        assert.equal(token, 'grant_a');
        assert.equal(binding.actorUserId, 'customer_a');
        assert.equal(binding.authSessionId, 'auth_a');
        return { attachmentId: 'attachment_a' };
      }
    },
    async readFile(input) {
      assert.equal(input.storageKey, attachment.storageKey);
      return { buffer: Buffer.from('file-content') };
    }
  });

  const grant = await service.authorizeDownload('token', 'attachment_a');
  assert.equal(grant.downloadUrl, '/api/chat/attachments/attachment_a/content');
  assert.equal(grant.downloadGrant, 'grant_a');
  const result = await service.download('token', 'grant_a');
  assert.equal(result.buffer.toString(), 'file-content');
  assert.equal(result.attachment.name, 'receipt.jpg');
  assert.equal(authorizedQueries.length, 2);
  assert.deepEqual(
    accessAudits.map((item) => item.action),
    ['attachment:download_authorized', 'attachment:content_downloaded']
  );
  assert.equal(accessAudits[1].actorUserId, 'customer_a');
  assert.equal(accessAudits[1].resourceId, attachment.id);
  assert.equal(accessAudits[1].details.conversationId, attachment.conversationId);
  await assert.rejects(
    () => service.download('token', 'grant_a', { attachmentId: 'attachment_other' }),
    (error) => error.code === 'ATTACHMENT_DOWNLOAD_GRANT_SCOPE_INVALID'
      && error.httpStatus === 403
  );
  assert.equal(authorizedQueries.length, 2);
});

test('execution receipt download fails closed when the access audit cannot persist', async () => {
  const attachment = {
    id: 'attachment_receipt_audit',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    conversationId: 'session_t80_receipt_a',
    uploadedBy: 'operator_a',
    name: 'receipt.pdf',
    mimeType: 'application/pdf',
    size: 12,
    contentSha256: 'a'.repeat(64),
    storageKey: 'org_a/ent_a/attachment_receipt_audit.pdf',
    processingStatus: 'processed',
    purpose: 'execution_receipt',
    taskId: 'task_t80_a'
  };
  const service = createService({ async persistOrchestration() {} }, {
    attachmentRepository: {
      async findAuthorized() { return attachment; }
    },
    downloadAuthorizer: {
      issue() { return { token: 'grant', expiresAt: new Date().toISOString() }; }
    }
  });

  await assert.rejects(
    () => service.authorizeDownload('token', attachment.id),
    (error) => error.code === 'ATTACHMENT_AUDIT_UNAVAILABLE'
      && error.httpStatus === 503
  );
});

test('execution receipt download wraps access audit persistence errors without exposing provider details', async () => {
  const attachment = {
    id: 'attachment_receipt_audit_failure',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    conversationId: 'session_t80_receipt_a',
    uploadedBy: 'operator_a',
    name: 'receipt.pdf',
    mimeType: 'application/pdf',
    size: 12,
    contentSha256: 'a'.repeat(64),
    storageKey: 'org_a/ent_a/attachment_receipt_audit_failure.pdf',
    processingStatus: 'processed',
    purpose: 'execution_receipt',
    taskId: 'task_t80_a'
  };
  const providerSecret = 'database.internal.example:5432/private-audit';
  const providerError = new Error(`connection reset by peer at ${providerSecret}`);
  providerError.code = 'ECONNRESET';
  const service = createService({ async persistOrchestration() {} }, {
    attachmentRepository: {
      async findAuthorized() { return attachment; },
      async appendAudit() { throw providerError; }
    },
    downloadAuthorizer: {
      issue() { return { token: 'grant', expiresAt: new Date().toISOString() }; }
    }
  });

  await assert.rejects(
    () => service.authorizeDownload('token', attachment.id),
    (error) => {
      assert.equal(error.code, 'ATTACHMENT_AUDIT_UNAVAILABLE');
      assert.equal(error.httpStatus, 503);
      assert.equal(error.message, 'ATTACHMENT_AUDIT_UNAVAILABLE');
      assert.equal(error.cause, providerError);
      assert.equal(Object.keys(error).includes('cause'), false);
      assert.equal(JSON.stringify(error).includes(providerSecret), false);
      assert.equal(JSON.stringify(error).includes('ECONNRESET'), false);
      return true;
    }
  );
});

test('production download quarantines unscanned or incompletely processed attachments', async () => {
  for (const attachment of [
    {
      id: 'attachment_unscanned',
      organizationId: 'org_a',
      enterpriseId: 'ent_a',
      conversationId: 'conversation_a',
      uploadedBy: 'customer_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      size: 12,
      contentSha256: 'a'.repeat(64),
      storageKey: 'org_a/ent_a/attachment_unscanned.jpg',
      processingStatus: 'processed'
    },
    {
      id: 'attachment_processing',
      organizationId: 'org_a',
      enterpriseId: 'ent_a',
      conversationId: 'conversation_a',
      uploadedBy: 'customer_a',
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      size: 12,
      contentSha256: 'b'.repeat(64),
      storageKey: 'org_a/ent_a/attachment_processing.jpg',
      processingStatus: 'processing'
    }
  ]) {
    let persisted = null;
    let grantCalls = 0;
    const service = createService({
      async persistOrchestration(before, after) {
        persisted = { before, after };
      }
    }, {
      environment: {
        NODE_ENV: 'production',
        ATTACHMENT_STORAGE_PROVIDER: 'cos'
      },
      attachmentRepository: {
        async findAuthorized() {
          return attachment;
        }
      },
      downloadAuthorizer: {
        issue() {
          grantCalls += 1;
          return { token: 'must-not-be-issued', expiresAt: 'never' };
        }
      }
    });

    await assert.rejects(
      () => service.authorizeDownload('token', attachment.id, {
        requestId: `request-${attachment.id}`,
        traceId: `trace-${attachment.id}`
      }),
      (error) => error.code === 'ATTACHMENT_SECURITY_CHECK_UNAVAILABLE'
        && error.httpStatus === 503
        && error.manualHandoffRecorded === true
    );
    assert.equal(grantCalls, 0);
    const audit = persisted.after.auditLogs.find(
      (item) => item.action === 'attachment_security_scan:manual_handoff_required'
    );
    assert.equal(audit.resourceId, attachment.id);
    assert.equal(audit.details.traceId, `trace-${attachment.id}`);
  }
});

test('postgres attachment route is intercepted before aggregate store loading', () => {
  const source = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const native = source.indexOf('handlePostgresAttachmentApi(req, res, url, body)');
  const aggregate = source.indexOf('const store = await readStore();', source.indexOf('const body = await readBody(req)'));
  assert.notEqual(native, -1);
  assert.equal(native < aggregate, true);
  const handler = source.slice(
    source.indexOf('async function handlePostgresAttachmentApi'),
    source.indexOf('async function getPostgresAttachmentService')
  );
  assert.match(handler, /ATTACHMENT_STORAGE_NOT_ENABLED/);
  assert.match(handler, /资料上传暂未开放，请联系财税人员人工提交。/);
  assert.match(handler, /ATTACHMENT_STORAGE_UNAVAILABLE/);
  assert.match(handler, /ATTACHMENT_SECURITY_CHECK_REJECTED/);
  assert.match(handler, /ATTACHMENT_SECURITY_CHECK_UNAVAILABLE/);
  assert.match(handler, /资料安全检查未完成，已转财税人员人工复核，请勿重复提交。/);
  assert.match(handler, /manualHandoffRecorded/);
  assert.match(handler, /已转财税人员人工处理/);
  assert.match(handler, /requestId: req\.headers\["x-request-id"\]/);
  assert.match(handler, /traceId: req\.headers\["x-trace-id"\]/);
  assert.match(handler, /download-authorization/);
  assert.match(handler, /service\.authorizeDownload/);
  assert.match(handler, /service\.download/);
  assert.match(handler, /x-attachment-download-grant/);
  assert.doesNotMatch(handler, /searchParams\.get\("grant"\)/);
  assert.match(handler, /requestId: req\.headers\["x-request-id"\]/);
  assert.match(handler, /traceId: req\.headers\["x-trace-id"\]/);
  assert.match(handler, /ATTACHMENT_STORAGE_UNAVAILABLE/);
  assert.match(handler, /附件服务暂不可用，已转财税人员人工处理，请勿重复提交。/);
  assert.match(handler, /附件服务暂不可用，请联系财税人员人工提交，请勿重复提交。/);
  assert.match(handler, /manualHandoffRecorded: handoffRecorded/);
  assert.match(handler, /content-disposition/);
  const factory = source.slice(
    source.indexOf('async function getPostgresAttachmentService'),
    source.indexOf('async function handlePostgresConsultationApi')
  );
  assert.match(factory, /ATTACHMENT_DOWNLOAD_SIGNING_KEY_REF/);
  assert.match(factory, /attachmentRepository/);
});

function createService(repository, overrides = {}) {
  const store = scopedStore();
  const actor = overrides.actor || { id: 'customer_a', organizationId: 'org_a', tenantId: 'org_a', enterpriseId: 'ent_a', role: 'customer', roles: ['enterprise_user'], permissions: ['conversation.read', 'conversation.write', 'bookkeeping.create', 'bookkeeping.ocr_run'], mustChangePassword: false };
  const {
    actor: _actor,
    ...serviceOverrides
  } = overrides;
  return new PostgresAttachmentService({
    bootstrapRepository: { async load() { return structuredClone(store); } },
    taskRepository: {
      async loadConsultationStore() { return structuredClone(store); },
      ...repository,
    },
    authService: { async authenticate() { return { actor, session: { id: 'auth_a', authenticationLevel: 'full' } }; } },
    inspectFile() {
      return {
        name: 'receipt.jpg',
        mimeType: 'image/jpeg',
        size: 12,
        contentSha256: 'hash'
      };
    },
    async saveFile() { return { id: 'attachment_a', name: 'receipt.jpg', mimeType: 'image/jpeg', size: 12, contentSha256: 'hash', storageKey: 'org_a/ent_a/attachment_a.jpg', ocrStatus: 'reserved', createdAt: 'after' }; },
    async deleteFile() {},
    processBookkeeping(currentStore) {
      const document = { id: 'document_a', organizationId: 'org_a', enterpriseId: 'ent_a' };
      currentStore.bookkeepingDocuments.push(document);
      return { document, ocrResult: { status: 'succeeded' }, voucherDraft: { id: 'voucher_a' } };
    },
    async orchestrate(currentStore) {
      currentStore.sessions[0].messages.push({ id: 'message_a', role: 'user', content: 'upload', createdAt: 'after' });
      return { ok: true, intent: 'bookkeeping', response: 'accepted', task: { id: 'task_a' } };
    },
    fallbackHandler() { return {}; },
    ensureSession(currentStore) { return currentStore.sessions[0]; },
    ...serviceOverrides
  });
}

function scopedStore() {
  return {
    organizations: [{ id: 'org_a', status: 'active' }],
    enterprises: [{ id: 'ent_a', organizationId: 'org_a', status: 'active' }],
    users: [{ id: 'customer_a', organizationId: 'org_a', tenantId: 'org_a', enterpriseId: 'ent_a', role: 'customer', roles: ['enterprise_user'], status: 'active' }],
    userEnterpriseAccess: [{ organizationId: 'org_a', enterpriseId: 'ent_a', userId: 'customer_a' }],
    sessions: [{ id: 'conversation_a', organizationId: 'org_a', tenantId: 'org_a', enterpriseId: 'ent_a', customerUserId: 'customer_a', messages: [], createdAt: 'before', updatedAt: 'before' }],
    taxTasks: [], taxTaskEvents: [], taskQueueJobs: [], businessObjects: [], businessObjectEvents: [],
    businessCases: [], businessCaseEvents: [], businessInsights: [], businessAlerts: [], efficiencyEvents: [],
    onboardingEvents: [], auditLogs: [], tickets: [], ticketEvents: [], invoices: [], toolCalls: [],
    qualityReports: [], pendingKnowledge: [], calculationAttempts: [], memoryEvents: [], userMemories: {},
    settings: {}, platformPlans: [], tenantPlanBindings: [],
    bookkeepingDocuments: [], bookkeepingOcrResults: [], voucherDrafts: [], voucherDraftEvents: [], chatAttachments: []
  };
}

function billableAttachmentStore() {
  const store = scopedStore();
  store.enterprises[0].onboardingStatus = 'CONFIRMED';
  store.platformPlans = [{
    id: 'plan_attachment_service_test',
    name: '本地虚构附件套餐',
    status: 'active',
    enabledAgentIds: ['bookkeeping-agent'],
    workflowIds: ['bookkeeping_review_posting'],
    knowledgeCollectionIds: ['platform-common-knowledge-v1'],
    cycleCredits: 1
  }];
  store.tenantPlanBindings = [{
    id: 'binding_attachment_service_test',
    organizationId: 'org_a',
    planId: 'plan_attachment_service_test',
    status: 'active',
    billingStatus: 'active',
    billingEffectiveAt: '2026-01-01T00:00:00.000Z',
    billingAnchorAt: '2026-01-01T00:00:00.000Z',
    billingTimeZone: 'Asia/Shanghai'
  }];
  store.tenantCreditPeriods = [];
  store.tenantCreditBatches = [{
    id: 'batch_attachment_service_test',
    organizationId: 'org_a',
    periodId: null,
    source: 'top_up',
    idempotencyKey: 'topup:attachment-service-test',
    grantedCredits: 1,
    remainingCredits: 1,
    reservedCredits: 0,
    effectiveAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-12-31T23:59:59.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }];
  store.tenantCreditUserLimits = [];
  store.tenantCreditReservations = [];
  store.tenantCreditLedger = [];
  store.externalProviderCostRecords = [];
  return store;
}

function t80ReceiptTask({
  ownerUserId,
  ownerRole = 'accounting_operator',
  workflowId = 'bookkeeping_review_posting'
}) {
  const externalAuthorizationRequired = [
    'invoice_application_review',
    'filing_authorization_receipt'
  ].includes(workflowId);
  const accountingServiceWriteRequired = workflowId === 'bookkeeping_review_posting';
  return {
    id: 'task_t80_receipt',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    status: 'pending',
    idempotencyKey: 't80:org_a:ent_a:bookkeeping:2026-08',
    t80Execution: {
      taxTaskId: 'task_t80_receipt',
      organizationId: 'org_a',
      enterpriseId: 'ent_a',
      workflowId,
      state: {
        mainStatus: 'processing',
        reviewStatus: 'approved',
        authorizationStatus: externalAuthorizationRequired ? 'approved' : 'not_required',
        authorization: externalAuthorizationRequired
          ? { validUntil: '2099-12-31T23:59:59.999Z' }
          : null,
        externalAuthorizationId: externalAuthorizationRequired
          ? `authorization_${workflowId}`
          : null,
        accountingServiceWriteId: accountingServiceWriteRequired
          ? 'accounting_write_t80_receipt'
          : null,
        execution: accountingServiceWriteRequired
          ? { accountingServiceWriteId: 'accounting_write_t80_receipt' }
          : null,
        owner: {
          actorType: 'human',
          userId: ownerUserId,
          role: ownerRole
        },
        receiptId: null
      }
    }
  };
}
