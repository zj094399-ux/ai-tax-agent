import crypto from 'node:crypto';
import {
  orchestrateTaxAIMessage,
  prepareTaxAIMessageRoot
} from '../ai/tax-ai-orchestrator.js';
import { transitionRootTaskCredit } from '../billing/credits.js';
import {
  persistUnknownRootCredit,
  replayedRootCreditError
} from '../billing/postgres-credit-recovery.js';
import { processBookkeepingAttachment } from '../bookkeeping/workflow.js';
import { buildManualHandoffAuditDetails } from '../manual-handoff/audit.js';
import { buildTrustedAccessContext, hasPermission, PERMISSIONS } from '../security/access-context.js';
import {
  findPendingInvoiceSupplement,
  recordInvoiceSupplementAttachment,
  validateInvoiceSupplementReplacement
} from './business-context.js';
import {
  deleteChatAttachmentFile,
  deriveChatAttachmentId,
  inspectChatAttachmentPayload,
  publicChatAttachment,
  readChatAttachmentFile,
  saveChatAttachment
} from './chat-attachment-service.js';
import { isAttachmentSecurityScanRequired } from '../providers/attachment-security-scanner.js';
import { isT80ExecutionReceiptUploadReady } from '../t80/standard-configuration.js';

const EXECUTION_RECEIPT_STATUSES = new Set(['manual_executing', 'receipt_rejected']);
const CREDIT_COLLECTIONS = Object.freeze([
  'tenantCreditPeriods',
  'tenantCreditBatches',
  'tenantCreditUserLimits',
  'tenantCreditReservations',
  'tenantCreditLedger',
  'externalProviderCostRecords'
]);

export class PostgresAttachmentService {
  constructor({
    bootstrapRepository,
    taskRepository,
    authService,
    attachmentRepository = null,
    saveFile = saveChatAttachment,
    securityScanner = null,
    storageProvider = null,
    deleteFile = deleteChatAttachmentFile,
    readFile = readChatAttachmentFile,
    inspectFile = inspectChatAttachmentPayload,
    deriveAttachmentId = deriveChatAttachmentId,
    downloadAuthorizer = null,
    processBookkeeping = processBookkeepingAttachment,
    orchestrate = orchestrateTaxAIMessage,
    fallbackHandler,
    ensureSession,
    environment = process.env
  }) {
    this.bootstrapRepository = bootstrapRepository;
    this.taskRepository = taskRepository;
    this.authService = authService;
    this.attachmentRepository = attachmentRepository;
    this.saveFile = saveFile;
    this.securityScanner = securityScanner;
    this.storageProvider = storageProvider;
    this.deleteFile = deleteFile;
    this.readFile = readFile;
    this.inspectFile = inspectFile;
    this.deriveAttachmentId = deriveAttachmentId;
    this.downloadAuthorizer = downloadAuthorizer;
    this.processBookkeeping = processBookkeeping;
    this.orchestrate = orchestrate;
    this.fallbackHandler = fallbackHandler;
    this.ensureSession = ensureSession;
    this.environment = environment;
  }

  async upload(token, input = {}) {
    const authenticated = await this.authenticate(token);
    const actor = authenticated?.actor;
    const purpose = normalizePurpose(input.purpose);
    const executionReceipt = purpose === 'execution_receipt';
    if (executionReceipt) {
      if (!canUploadExecutionReceiptForAnyTask(actor)) {
        throw coded('PERMISSION_DENIED', 403);
      }
      if (!String(input.taskId || '').trim() || !String(input.idempotencyKey || '').trim()) {
        throw coded('ATTACHMENT_EXECUTION_CONTEXT_REQUIRED', 400);
      }
    } else {
      if (actor.role !== 'customer') throw coded('PERMISSION_DENIED', 403);
      if (!hasPermission({ permissions: actor.permissions || [] }, PERMISSIONS.CONVERSATION_WRITE)) {
        throw coded('PERMISSION_DENIED', 403);
      }
    }
    if (this.environment.PRODUCTION_CAPACITY_PROFILE === 'limited_2vcpu'
      && this.environment.REAL_ATTACHMENT_UPLOAD_ENABLED !== 'true') {
      throw coded('ATTACHMENT_STORAGE_NOT_ENABLED', 503);
    }

    let executionTask = null;
    let store = null;
    let session = null;
    if (executionReceipt
      && typeof this.taskRepository.loadMutationStore === 'function') {
      const mutationStore = await this.taskRepository.loadMutationStore(
        repositoryContext(actor),
        input.taskId
      );
      const mutationTask = (mutationStore.taxTasks || []).find((task) =>
        task.id === input.taskId
        && task.organizationId === (actor.organizationId || actor.tenantId));
      if (isT80ExecutionTask(mutationTask)) {
        store = mutationStore;
        executionTask = mutationTask;
      }
    }
    if (!store) {
      store = await this.taskRepository.loadConsultationStore(
        repositoryContext(actor),
        input.sessionId,
      );
      session = (store.sessions || []).find(
        (item) => !input.sessionId || item.id === input.sessionId
      );
      if (!session && !input.sessionId) {
        store = await this.bootstrapRepository.load(actor);
        session = (store.sessions || [])[0] || null;
      }
    }
    store.orchestrationActorId = actor.id;
    store.chatAttachments = Array.isArray(store.chatAttachments) ? store.chatAttachments : [];
    let before = structuredClone(store);
    if (executionTask) {
      session = createT80ExecutionReceiptSession(store, actor, executionTask);
    } else {
      session ||= !input.sessionId
        ? this.ensureSession(store, { ...input, actorId: actor.id })
        : null;
    }
    if (!session || (!executionReceipt && session.customerUserId !== actor.id)) throw coded('SESSION_NOT_FOUND', 404);
    const context = buildTrustedAccessContext(store, actor, authenticated.session.id);
    if (!context) throw coded('PERMISSION_DENIED', 403);
    context.sessionId = session.id;
    context.enterpriseId = session.enterpriseId;
    if (!context.allowedEnterpriseIds.includes(session.enterpriseId)) throw coded('PERMISSION_DENIED', 403);
    if (executionReceipt) {
      if (!executionTask) {
        const consultationTask = (store.taxTasks || []).find((task) =>
          task.id === input.taskId
          && task.organizationId === context.organizationId
          && task.enterpriseId === session.enterpriseId);
        if (isT80ExecutionTask(consultationTask)) {
          executionTask = consultationTask;
        } else if (consultationTask
          && String(consultationTask.idempotencyKey || '').startsWith(`chat:${session.id}:`)) {
          executionTask = consultationTask;
        } else if (typeof this.taskRepository.loadMutationStore === 'function') {
          const mutationStore = await this.taskRepository.loadMutationStore(
            repositoryContext(actor),
            input.taskId
          );
          const mutationTask = (mutationStore.taxTasks || []).find((task) =>
            task.id === input.taskId
            && task.organizationId === context.organizationId
            && task.enterpriseId === session.enterpriseId);
          if (isT80ExecutionTask(mutationTask)) executionTask = mutationTask;
        }
      }
      if (!executionTask) throw coded('ATTACHMENT_TASK_NOT_FOUND', 404);
      if (isT80ExecutionTask(executionTask)) {
        if (!canUploadT80ExecutionReceipt(actor)) {
          throw coded('PERMISSION_DENIED', 403);
        }
        if (!isT80ExecutionReceiptUploadReady(executionTask, actor.id)) {
          throw coded('ATTACHMENT_TASK_STATE_INVALID', 409);
        }
      } else {
        if (!hasPermission(
          { permissions: actor.permissions || [] },
          PERMISSIONS.EXECUTION_MANAGE
        )) {
          throw coded('PERMISSION_DENIED', 403);
        }
        if (!EXECUTION_RECEIPT_STATUSES.has(executionTask.status)) {
          throw coded('ATTACHMENT_TASK_STATE_INVALID', 409);
        }
      }
    }
    const deterministicId = this.deriveAttachmentId(context, { ...input, purpose });
    const inspected = deterministicId ? this.inspectFile(input) : null;
    if (deterministicId && this.attachmentRepository) {
      const existing = await this.attachmentRepository.findAuthorized({
        organizationId: context.organizationId,
        actorId: actor.id,
        roles: actor.roles || [],
        attachmentId: deterministicId
      });
      if (existing) {
        const matches = existing.organizationId === context.organizationId
          && existing.enterpriseId === session.enterpriseId
          && existing.conversationId === session.id
          && existing.uploadedBy === actor.id
          && existing.contentSha256 === inspected?.contentSha256
          && existing.mimeType === inspected?.mimeType
          && existing.size === inspected?.size
          && sameAttachmentRequestContext(existing, {
            purpose,
            taskId: executionTask?.id || null
          });
        if (!matches) throw coded('ATTACHMENT_IDEMPOTENCY_CONFLICT', 409);
        if (isAttachmentSecurityScanRequired({ env: this.environment })
          && !hasCleanSecurityScanEvidence(existing, inspected?.contentSha256)) {
          const handoff = await this.recordSecurityScanFailure({
            actor,
            before,
            store,
            session,
            resourceId: deterministicId,
            taskId: executionTask?.id || null,
            requestId: input.requestId,
            traceId: input.traceId,
            providerErrorCode: 'ATTACHMENT_SECURITY_SCAN_EVIDENCE_MISSING'
          });
          throw securityScanUnavailable(
            coded('ATTACHMENT_SECURITY_SCAN_EVIDENCE_MISSING'),
            handoff
          );
        }
        return replayResult(existing, {
          purpose,
          taskId: executionTask?.id || null
        });
      }
    }
    const pendingInvoice = findPendingInvoiceSupplement(store, context, session);
    if (!executionReceipt && pendingInvoice) {
      validateInvoiceSupplementReplacement(
        store,
        pendingInvoice,
        input.replacesAttachmentId
      );
    }

    let attachment = null;
    let preparedRoot = null;
    let preReservationPersisted = false;
    let finalPersistAttempted = false;
    try {
      attachment = await this.saveFile(context, {
        ...input,
        purpose,
        attachmentId: deterministicId || undefined
      }, {
        environment: this.environment,
        ...(this.storageProvider ? { storageProvider: this.storageProvider } : {}),
        ...(this.securityScanner ? { securityScanner: this.securityScanner } : {})
      });
      const attachmentFact = {
        ...attachment,
        organizationId: context.organizationId,
        enterpriseId: session.enterpriseId,
        conversationId: session.id,
        uploadedBy: actor.id,
        purpose,
        taskId: executionTask?.id || null,
        idempotencyKey: String(input.idempotencyKey || '').trim() || null,
        processingStatus: 'processed'
      };
      store.chatAttachments.unshift(attachmentFact);

      let bookkeeping = null;
      let result;
      if (executionReceipt) {
        result = {
          ok: true,
          intent: 'execution_receipt',
          response: '办理回执附件已保存，等待提交复核。',
          task: executionTask
        };
      } else if (pendingInvoice) {
        result = recordInvoiceSupplementAttachment(store, context, {
          session,
          invoice: pendingInvoice,
          attachment,
          replacesAttachmentId: input.replacesAttachmentId
        });
      } else {
        const message = `上传做账资料：${attachment.name}。请生成资料核对、OCR 识别和凭证草稿审核任务。`;
        const preparation = prepareTaxAIMessageRoot(store, context, message);
        preparedRoot = preparation?.preparedRoot || null;
        if (preparedRoot?.credit?.billingApplied) {
          if (preparedRoot.credit.replayed) {
            const replayError = replayedRootCreditError(preparedRoot);
            throw coded(replayError.code, replayError.httpStatus);
          }
          if (typeof this.taskRepository.persistPreOrchestrationCreditReservation !== 'function') {
            throw coded('T81_PRE_RESERVATION_PERSISTENCE_REQUIRED', 503);
          }
          await this.taskRepository.persistPreOrchestrationCreditReservation(before, store);
          preReservationPersisted = true;
          before = persistedCreditBaseline(before, store);
        }
        result = await this.orchestrate(
          store,
          context,
          message,
          () => this.fallbackHandler(store, {
            ...input,
            actorId: actor.id,
            sessionId: session.id,
            enterpriseId: session.enterpriseId,
            accessContext: context,
            message
          }),
          { preparedRoot }
        );
        const providerCostTaskId = result?.task?.id || result?.taskLink?.taskId || null;
        if (
          providerCostTaskId
          &&
          hasPermission(context, PERMISSIONS.BOOKKEEPING_CREATE) &&
          hasPermission(context, PERMISSIONS.BOOKKEEPING_OCR_RUN)
        ) {
          bookkeeping = await this.processBookkeeping(store, context, {
            ...input,
            sessionId: session.id,
            enterpriseId: session.enterpriseId,
            attachment,
            attachmentId: attachment.id,
            fileName: attachment.name,
            mimeType: attachment.mimeType,
            documentType: input.uploadType || input.documentType || 'receipt',
            taskId: providerCostTaskId
          }, {
            attachmentContentResolver: (storedAttachment) => this.readFile(storedAttachment, {
              storageProvider: this.storageProvider
            })
          });
          attachment.ocrStatus = bookkeeping.ocrResult?.status || attachment.ocrStatus;
          attachment.voucherDraftId = bookkeeping.voucherDraft?.id || null;
        }
      }
      const uploadedMessage = [...(session.messages || [])].reverse().find((item) => item.role === 'user');
      const messageAttachment = result?.attachment || attachment;
      const linkedTaskId = executionTask?.id
        || result?.task?.id
        || result?.taskLink?.taskId
        || null;
      attachmentFact.taskId = linkedTaskId;
      appendAttachmentUploadAudit(store, {
        actor,
        attachment: attachmentFact,
        session,
        purpose,
        taskId: linkedTaskId,
        requestId: input.requestId,
        traceId: input.traceId
      });
      const publicAttachment = publicChatAttachment({
        ...messageAttachment,
        purpose,
        taskId: linkedTaskId
      });
      if (!executionReceipt && uploadedMessage) uploadedMessage.attachment = publicAttachment;
      finalPersistAttempted = true;
      await this.taskRepository.persistOrchestration(before, store, { attachment: attachmentFact });
      return {
        ok: result.ok !== false,
        sessionId: session.id,
        response: result.response || '',
        intent: result.intent || result.centralIntent || null,
        taskId: result.task?.id || result.taskLink?.taskId || null,
        attachment: publicAttachment,
        bookkeeping: bookkeeping
          ? { documentId: bookkeeping.document?.id || null, voucherDraftId: bookkeeping.voucherDraft?.id || null }
          : null
      };
    } catch (error) {
      let failure = error;
      if (preReservationPersisted && finalPersistAttempted) {
        try {
          store = await persistUnknownRootCredit({
            repository: this.taskRepository,
            persistedBaseline: before,
            attemptedStore: store,
            context,
            preparedRoot,
            reason: 'postgres_attachment_final_persist_failed'
          });
        } catch (recoveryError) {
          attachCreditRecoveryFailure(failure, recoveryError);
        }
      }
      if (preReservationPersisted && !finalPersistAttempted) {
        const reservation = (store.tenantCreditReservations || []).find(
          (item) => item.id === preparedRoot?.credit?.reservation?.id
        );
        if (reservation?.status === 'reserved') {
          transitionRootTaskCredit(store, context, {
            rootTaskId: preparedRoot.rootTaskId,
            toStatus: 'released_safe',
            reason: 'postgres_attachment_orchestration_failed_before_task_creation'
          });
          try {
            await this.taskRepository.persistPreOrchestrationCreditReservation(before, store);
          } catch (persistError) {
            try {
              store = await persistUnknownRootCredit({
                repository: this.taskRepository,
                persistedBaseline: before,
                attemptedStore: store,
                context,
                preparedRoot,
                reason: 'postgres_attachment_release_persist_failed'
              });
            } catch (recoveryError) {
              attachCreditRecoveryFailure(persistError, recoveryError);
            }
            failure = persistError;
          }
        } else if (reservation) {
          try {
            await this.taskRepository.persistOrchestration(before, store);
          } catch (persistError) {
            try {
              store = await persistUnknownRootCredit({
                repository: this.taskRepository,
                persistedBaseline: before,
                attemptedStore: store,
                context,
                preparedRoot,
                reason: 'postgres_attachment_error_persist_failed'
              });
            } catch (recoveryError) {
              attachCreditRecoveryFailure(persistError, recoveryError);
            }
            failure = persistError;
          }
        }
      }
      if (!attachment && isSecurityScanFailure(failure)) {
        const handoff = await this.recordSecurityScanFailure({
          actor,
          before,
          store,
          session,
          resourceId: deterministicId || session.id,
          taskId: executionTask?.id || null,
          requestId: input.requestId,
          traceId: input.traceId,
          providerErrorCode: failure.code
        });
        throw securityScanUnavailable(failure, handoff);
      }
      if (attachment && deterministicId && this.attachmentRepository) {
        const concurrentLookup = await findConcurrentWinner(this.attachmentRepository, {
          organizationId: context.organizationId,
          enterpriseId: session.enterpriseId,
          conversationId: session.id,
          uploadedBy: actor.id,
          attachmentId: deterministicId
        });
        if (!concurrentLookup.succeeded) {
          const handoff = await this.recordStorageFailure({
            actor,
            sessionId: session.id,
            enterpriseId: session.enterpriseId,
            resourceId: attachment.id || deterministicId || session.id,
            taskId: executionTask?.id || null,
            requestId: input.requestId,
            traceId: input.traceId,
            operation: 'rollback_delete',
            providerErrorCode: 'ATTACHMENT_COMMIT_STATUS_UNKNOWN'
          });
          throw storageUnavailable(handoff);
        }
        const existing = concurrentLookup.attachment;
        if (existing && sameAttachmentIdentity(existing, {
          organizationId: context.organizationId,
          enterpriseId: session.enterpriseId,
          conversationId: session.id,
          uploadedBy: actor.id,
          contentSha256: inspected?.contentSha256,
          mimeType: inspected?.mimeType,
          size: inspected?.size,
          purpose,
          taskId: executionTask?.id || null,
          securityScan: attachment.securityScan || null
        })) {
          await this.cleanupSupersededObjectVersion({
            actor,
            attachment,
            existing,
            session,
            taskId: executionTask?.id || null,
            requestId: input.requestId,
            traceId: input.traceId
          });
          return replayResult(existing, {
            purpose,
            taskId: executionTask?.id || null
          });
        }
        if (existing && existing.storageKey
          && existing.storageKey === attachment.storageKey) {
          await this.cleanupSupersededObjectVersion({
            actor,
            attachment,
            existing,
            session,
            taskId: executionTask?.id || null,
            requestId: input.requestId,
            traceId: input.traceId
          });
          throw coded('ATTACHMENT_IDEMPOTENCY_CONFLICT', 409);
        }
      }
      if (!attachment && isStorageFailure(failure)) {
        const handoff = await this.recordStorageFailure({
          actor,
          before,
          store,
          session,
          resourceId: deterministicId || session.id,
          taskId: executionTask?.id || null,
          requestId: input.requestId,
          traceId: input.traceId,
          operation: 'upload',
          providerErrorCode: failure.code
        });
        throw storageUnavailable(handoff);
      }
      if (attachment) {
        try {
          await this.deleteFile(attachment, { storageProvider: this.storageProvider });
        } catch (cleanupError) {
          if (isStorageFailure(cleanupError)) {
            const handoff = await this.recordStorageFailure({
              actor,
              sessionId: session.id,
              enterpriseId: session.enterpriseId,
              resourceId: attachment.id || deterministicId || session.id,
              taskId: executionTask?.id || null,
              requestId: input.requestId,
              traceId: input.traceId,
              operation: 'rollback_delete',
              providerErrorCode: cleanupError.code
            });
            throw storageUnavailable(handoff);
          }
        }
      }
      if (isStorageFailure(failure)) {
        const handoff = await this.recordStorageFailure({
          actor,
          sessionId: session.id,
          enterpriseId: session.enterpriseId,
          resourceId: attachment?.id || deterministicId || session.id,
          taskId: executionTask?.id || null,
          requestId: input.requestId,
          traceId: input.traceId,
          operation: 'upload',
          providerErrorCode: failure.code
        });
        throw storageUnavailable(handoff);
      }
      throw failure;
    }
  }

  async authorizeDownload(token, attachmentId, requestContext = {}) {
    if (!this.attachmentRepository || !this.downloadAuthorizer) {
      throw coded('ATTACHMENT_DOWNLOAD_NOT_CONFIGURED', 503);
    }
    const authenticated = await this.authenticate(token);
    const actor = authenticated.actor;
    if (!hasPermission({ permissions: actor.permissions || [] }, PERMISSIONS.CONVERSATION_READ)) {
      throw coded('PERMISSION_DENIED', 403);
    }
    const attachment = await this.findAuthorizedAttachment(actor, attachmentId);
    if (!attachment) throw coded('ATTACHMENT_NOT_FOUND', 404);
    await this.ensureAttachmentReadyForDownload(actor, attachment, requestContext);
    const grant = this.downloadAuthorizer.issue({
      attachmentId: attachment.id,
      organizationId: actor.organizationId || actor.tenantId,
      actorUserId: actor.id,
      authSessionId: authenticated.session.id
    });
    await this.recordAttachmentAccessAudit({
      actor,
      authSessionId: authenticated.session.id,
      attachment,
      action: 'attachment:download_authorized',
      requestContext
    });
    return {
      ok: true,
      attachment: publicChatAttachment(attachment),
      expiresAt: grant.expiresAt,
      downloadUrl: `/api/chat/attachments/${encodeURIComponent(attachment.id)}/content`,
      downloadGrant: grant.token
    };
  }

  async download(token, grantToken, requestContext = {}) {
    if (!this.attachmentRepository || !this.downloadAuthorizer) {
      throw coded('ATTACHMENT_DOWNLOAD_NOT_CONFIGURED', 503);
    }
    const authenticated = await this.authenticate(token);
    const actor = authenticated.actor;
    if (!hasPermission({ permissions: actor.permissions || [] }, PERMISSIONS.CONVERSATION_READ)) {
      throw coded('PERMISSION_DENIED', 403);
    }
    const verified = this.downloadAuthorizer.verify(grantToken, {
      organizationId: actor.organizationId || actor.tenantId,
      actorUserId: actor.id,
      authSessionId: authenticated.session.id
    });
    if (requestContext.attachmentId
      && requestContext.attachmentId !== verified.attachmentId) {
      throw coded('ATTACHMENT_DOWNLOAD_GRANT_SCOPE_INVALID', 403);
    }
    const attachment = await this.findAuthorizedAttachment(actor, verified.attachmentId);
    if (!attachment) throw coded('ATTACHMENT_NOT_FOUND', 404);
    await this.ensureAttachmentReadyForDownload(actor, attachment, requestContext);
    let stored;
    try {
      stored = await this.readFile(attachment, { storageProvider: this.storageProvider });
    } catch (error) {
      if (!isStorageFailure(error)) throw error;
      const handoff = await this.recordStorageFailure({
        actor,
        sessionId: attachment.conversationId,
        enterpriseId: attachment.enterpriseId,
        resourceId: attachment.id,
        taskId: attachment.taskId || null,
        requestId: requestContext.requestId,
        traceId: requestContext.traceId,
        operation: 'download',
        providerErrorCode: error.code
      });
      throw storageUnavailable(handoff);
    }
    await this.recordAttachmentAccessAudit({
      actor,
      authSessionId: authenticated.session.id,
      attachment,
      action: 'attachment:content_downloaded',
      requestContext
    });
    return {
      attachment: publicChatAttachment(attachment),
      buffer: stored.buffer
    };
  }

  async recordAttachmentAccessAudit({
    actor,
    authSessionId,
    attachment,
    action,
    requestContext = {}
  }) {
    if (typeof this.attachmentRepository?.appendAudit !== 'function') {
      if (attachment.purpose === 'execution_receipt') {
        throw coded('ATTACHMENT_AUDIT_UNAVAILABLE', 503);
      }
      return;
    }
    const requestId = safeReference(requestContext.requestId, 120, '');
    const traceId = safeReference(requestContext.traceId, 120, requestId);
    try {
      await this.attachmentRepository.appendAudit({
        id: `audit_attachment_access_${crypto.randomUUID()}`,
        organizationId: actor.organizationId || actor.tenantId,
        enterpriseId: attachment.enterpriseId,
        actorUserId: actor.id,
        sessionId: authSessionId,
        action,
        resourceType: 'attachment',
        resourceId: attachment.id,
        result: 'success',
        requestId,
        details: {
          traceId,
          purpose: attachment.purpose || 'customer_material',
          taskId: attachment.taskId || null,
          conversationId: attachment.conversationId
        },
        createdAt: new Date().toISOString()
      });
    } catch (error) {
      const unavailable = coded('ATTACHMENT_AUDIT_UNAVAILABLE', 503);
      Object.defineProperty(unavailable, 'cause', {
        value: error,
        enumerable: false
      });
      throw unavailable;
    }
  }

  recordStorageFailure(input = {}) {
    return this.recordAttachmentFailure({
      ...input,
      failureKind: 'storage'
    });
  }

  recordSecurityScanFailure(input = {}) {
    return this.recordAttachmentFailure({
      ...input,
      operation: 'scan',
      failureKind: 'security_scan'
    });
  }

  async cleanupSupersededObjectVersion({
    actor,
    attachment,
    existing,
    session,
    taskId,
    requestId,
    traceId
  }) {
    const candidateVersionId = safeStorageVersionId(attachment?.storageVersionId);
    const committedVersionId = safeStorageVersionId(existing?.storageVersionId);
    if (!candidateVersionId || candidateVersionId === committedVersionId) return;
    try {
      await this.deleteFile({
        ...attachment,
        storageVersionId: candidateVersionId
      }, { storageProvider: this.storageProvider });
    } catch (error) {
      if (!isStorageFailure(error)) throw error;
      const handoff = await this.recordStorageFailure({
        actor,
        sessionId: session.id,
        enterpriseId: session.enterpriseId,
        resourceId: attachment?.id || existing?.id || session.id,
        taskId,
        requestId,
        traceId,
        operation: 'rollback_delete',
        providerErrorCode: error.code
      });
      throw storageUnavailable(handoff);
    }
  }

  async ensureAttachmentReadyForDownload(actor, attachment, requestContext = {}) {
    const processingReady = attachment?.processingStatus === 'processed';
    const securityScanRequired = isAttachmentSecurityScanRequired({
      env: this.environment
    });
    const securityScanReady = !securityScanRequired
      || hasCleanSecurityScanEvidence(attachment, attachment?.contentSha256);
    if (processingReady && securityScanReady) return;

    const providerErrorCode = processingReady
      ? 'ATTACHMENT_SECURITY_SCAN_EVIDENCE_MISSING'
      : 'ATTACHMENT_SECURITY_SCAN_PROCESSING_INCOMPLETE';
    const handoff = await this.recordSecurityScanFailure({
      actor,
      sessionId: attachment?.conversationId,
      enterpriseId: attachment?.enterpriseId,
      resourceId: attachment?.id,
      taskId: attachment?.taskId || null,
      requestId: requestContext.requestId,
      traceId: requestContext.traceId,
      providerErrorCode
    });
    throw securityScanUnavailable(coded(providerErrorCode), handoff);
  }

  async recordAttachmentFailure({
    actor,
    before = null,
    store = null,
    session = null,
    sessionId = '',
    enterpriseId = '',
    resourceId = '',
    taskId = null,
    requestId = '',
    traceId = '',
    operation = 'upload',
    providerErrorCode = '',
    failureKind = 'storage'
  }) {
    try {
      const securityScanFailure = failureKind === 'security_scan';
      const organizationId = actor.organizationId || actor.tenantId;
      const scopedSessionId = session?.id || String(sessionId || '');
      const currentStore = store || await this.taskRepository.loadConsultationStore(
        repositoryContext(actor),
        scopedSessionId
      );
      const currentSession = session || (currentStore.sessions || [])
        .find((item) => item.id === scopedSessionId);
      if (!currentSession || currentSession.organizationId !== organizationId) {
        return { recorded: false, ticketId: null };
      }
      const baselineStore = before || structuredClone(currentStore);
      const scopedEnterpriseId = currentSession.enterpriseId || enterpriseId;
      if (enterpriseId && scopedEnterpriseId !== enterpriseId) {
        return { recorded: false, ticketId: null };
      }
      const safeResourceId = safeReference(resourceId, 160, currentSession.id);
      const safeOperation = securityScanFailure
        ? 'scan'
        : ['upload', 'download', 'rollback_delete'].includes(operation)
          ? operation
          : 'upload';
      const safeRequestId = safeReference(requestId, 120, '');
      const safeTraceId = safeReference(traceId, 120, safeRequestId);
      const safeTaskId = safeReference(taskId, 160, '') || null;
      const safeProviderErrorCode = safeReference(
        providerErrorCode,
        120,
        securityScanFailure
          ? 'ATTACHMENT_SECURITY_SCAN_PROVIDER_REQUEST_FAILED'
          : 'OBJECT_STORAGE_PROVIDER_REQUEST_FAILED'
      );
      const source = securityScanFailure
        ? 'attachment_security_scan_failure'
        : 'attachment_storage_failure';
      const action = securityScanFailure
        ? 'attachment_security_scan:manual_handoff_required'
        : 'attachment_storage:manual_handoff_required';
      const ticketId = deterministicRecordId(
        securityScanFailure ? 'ticket_attachment_scan' : 'ticket_attachment_storage',
        [
        organizationId,
        scopedEnterpriseId,
        currentSession.id,
        safeResourceId,
        safeOperation
        ]
      );
      const timestamp = new Date().toISOString();
      currentStore.tickets = Array.isArray(currentStore.tickets) ? currentStore.tickets : [];
      currentStore.ticketEvents = Array.isArray(currentStore.ticketEvents)
        ? currentStore.ticketEvents
        : [];
      currentStore.auditLogs = Array.isArray(currentStore.auditLogs) ? currentStore.auditLogs : [];
      if (!currentStore.tickets.some((item) => item.id === ticketId)) {
        currentStore.tickets.unshift({
          id: ticketId,
          sessionId: currentSession.id,
          tenantId: organizationId,
          organizationId,
          enterpriseId: scopedEnterpriseId,
          customerUserId: currentSession.customerUserId || null,
          createdBy: actor.id,
          type: 'human_handoff',
          typeLabel: securityScanFailure ? '附件安全复核' : '资料人工接管',
          reason: attachmentFailureReason({
            failureKind,
            operation: safeOperation,
            providerErrorCode: safeProviderErrorCode
          }),
          priority: safeOperation === 'rollback_delete'
            || safeProviderErrorCode === 'ATTACHMENT_SECURITY_SCAN_MALICIOUS'
            ? 'urgent'
            : 'high',
          priorityLabel: safeOperation === 'rollback_delete'
            || safeProviderErrorCode === 'ATTACHMENT_SECURITY_SCAN_MALICIOUS'
            ? '紧急'
            : '高',
          status: 'open',
          statusLabel: '待财税人员接管',
          assignedTo: null,
          responsibleRole: 'finance_operator',
          source,
          requestId: safeRequestId,
          traceId: safeTraceId,
          taskId: safeTaskId,
          attachmentId: safeResourceId,
          version: 1,
          createdAt: timestamp,
          updatedAt: timestamp
        });
        currentStore.ticketEvents.unshift({
          id: deterministicRecordId(
            securityScanFailure
              ? 'ticket_event_attachment_scan'
              : 'ticket_event_attachment_storage',
            [ticketId]
          ),
          organizationId,
          enterpriseId: scopedEnterpriseId,
          ticketId,
          actorUserId: actor.id,
          eventType: 'ticket_created',
          details: {
            source,
            operation: safeOperation,
            responsibleRole: 'finance_operator'
          },
          createdAt: timestamp
        });
      }
      currentStore.auditLogs.unshift({
        id: deterministicRecordId(
          securityScanFailure ? 'audit_attachment_scan' : 'audit_attachment_storage',
          [
          ticketId,
          safeRequestId || crypto.randomUUID()
          ]
        ),
        organizationId,
        enterpriseId: scopedEnterpriseId,
        actorUserId: actor.id,
        sessionId: currentSession.id,
        action,
        resourceType: 'attachment',
        resourceId: safeResourceId,
        result: 'failed',
        requestId: safeRequestId,
        details: {
          traceId: safeTraceId,
          taskId: safeTaskId,
          operation: safeOperation,
          providerErrorCode: safeProviderErrorCode,
          responsibleRole: 'finance_operator',
          ...buildManualHandoffAuditDetails({
            operatorId: actor.id,
            reasonCode: safeProviderErrorCode,
            reason: attachmentFailureReason({
              failureKind,
              operation: safeOperation,
              providerErrorCode: safeProviderErrorCode
            }),
            requestType: `attachment_${safeOperation}`,
            requestId: safeRequestId,
            resourceId: safeResourceId,
            summary: attachmentFailureSummary(failureKind, safeOperation),
            occurredAt: timestamp,
            finalStatus: 'pending_manual'
          })
        },
        createdAt: timestamp
      });
      await this.taskRepository.persistOrchestration(
        baselineStore,
        currentStore
      );
      return { recorded: true, ticketId };
    } catch {
      return { recorded: false, ticketId: null };
    }
  }

  async authenticate(token) {
    const authenticated = await this.authService.authenticate(token);
    const actor = authenticated?.actor;
    if (!actor || authenticated?.session?.authenticationLevel !== 'full') throw coded('UNAUTHORIZED', 401);
    if (actor.mustChangePassword) throw coded('PASSWORD_CHANGE_REQUIRED', 403);
    return authenticated;
  }

  findAuthorizedAttachment(actor, attachmentId) {
    return this.attachmentRepository.findAuthorized({
      organizationId: actor.organizationId || actor.tenantId,
      actorId: actor.id,
      roles: actor.roles || [],
      attachmentId: String(attachmentId || '')
    });
  }
}

function createT80ExecutionReceiptSession(store, actor, task) {
  const sessionDigest = crypto.createHash('sha256').update(JSON.stringify({
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    taskId: task.id
  })).digest('hex').slice(0, 40);
  const sessionId = `session_t80_receipt_${sessionDigest}`;
  store.sessions = Array.isArray(store.sessions) ? store.sessions : [];
  const existing = store.sessions.find((item) => item.id === sessionId);
  if (existing) {
    if (existing.organizationId !== task.organizationId
      || existing.enterpriseId !== task.enterpriseId
      || existing.currentIntent !== 'execution_receipt') {
      throw coded('ATTACHMENT_SESSION_SCOPE_INVALID', 409);
    }
    return existing;
  }
  const timestamp = new Date().toISOString();
  const session = {
    id: sessionId,
    tenantId: task.organizationId,
    organizationId: task.organizationId,
    enterpriseId: task.enterpriseId,
    customerUserId: actor.id,
    customer: {
      name: actor.displayName || actor.name || 'T80 回执经办人',
      company: actor.company || ''
    },
    currentIntent: 'execution_receipt',
    workflowState: 'T80 回执证据上传',
    messages: [],
    createdAt: timestamp,
    updatedAt: timestamp
  };
  store.sessions.unshift(session);
  return session;
}

function normalizePurpose(value) {
  const purpose = String(value || 'customer_material').trim();
  if (!['customer_material', 'execution_receipt'].includes(purpose)) {
    throw coded('ATTACHMENT_PURPOSE_INVALID', 400);
  }
  return purpose;
}

function isT80ExecutionTask(task) {
  return Boolean(task?.t80Execution?.state);
}

function canUploadExecutionReceiptForAnyTask(actor) {
  return hasPermission(
    { permissions: actor.permissions || [] },
    PERMISSIONS.EXECUTION_MANAGE
  ) || hasPermission(
    { permissions: actor.permissions || [] },
    PERMISSIONS.STANDARD_WORKFLOW_TRANSITION
  );
}

function canUploadT80ExecutionReceipt(actor) {
  return canUploadExecutionReceiptForAnyTask(actor);
}

function replayResult(existing, { purpose, taskId }) {
  const recordedPurpose = normalizeRecordedPurpose(existing.purpose, purpose);
  const recordedTaskId = existing.taskId || taskId || null;
  return {
    ok: true,
    replayed: true,
    sessionId: existing.conversationId,
    response: recordedPurpose === 'execution_receipt'
      ? '办理回执附件已保存，等待提交复核。'
      : '资料已保存。',
    intent: recordedPurpose,
    taskId: recordedTaskId,
    attachment: publicChatAttachment({
      ...existing,
      purpose: recordedPurpose,
      taskId: recordedTaskId
    }),
    bookkeeping: null
  };
}

function appendAttachmentUploadAudit(store, {
  actor,
  attachment,
  session,
  purpose,
  taskId,
  requestId,
  traceId
}) {
  store.auditLogs = Array.isArray(store.auditLogs) ? store.auditLogs : [];
  const organizationId = actor.organizationId || actor.tenantId;
  const safeRequestId = safeReference(requestId, 120, '');
  const safeTraceId = safeReference(traceId, 120, safeRequestId);
  const safeTaskId = safeReference(taskId, 160, '') || null;
  store.auditLogs.push({
    id: `audit_attachment_uploaded_${crypto.randomUUID()}`,
    organizationId,
    enterpriseId: session.enterpriseId,
    actorUserId: actor.id,
    sessionId: session.id,
    action: 'attachment:uploaded',
    resourceType: 'attachment',
    resourceId: attachment.id,
    result: 'success',
    requestId: safeRequestId,
      details: {
        traceId: safeTraceId,
        purpose,
        taskId: safeTaskId,
        processingStatus: attachment.processingStatus || 'processed',
        storageVersionId: safeStorageVersionId(attachment.storageVersionId),
        securityScan: safeSecurityScanEvidence(attachment.securityScan)
      },
    createdAt: attachment.createdAt || new Date().toISOString()
  });
}

function normalizeRecordedPurpose(value, fallback) {
  return ['customer_material', 'execution_receipt'].includes(value)
    ? value
    : fallback;
}

async function findConcurrentWinner(repository, context) {
  try {
    return {
      succeeded: true,
      attachment: typeof repository.findCommitCandidate === 'function'
        ? await repository.findCommitCandidate(context)
        : await repository.findAuthorized({
          organizationId: context.organizationId,
          actorId: context.uploadedBy,
          roles: [],
          attachmentId: context.attachmentId
        })
    };
  } catch {
    return {
      succeeded: false,
      attachment: null
    };
  }
}

function sameAttachmentIdentity(existing, expected) {
  return existing.organizationId === expected.organizationId
    && existing.enterpriseId === expected.enterpriseId
    && existing.conversationId === expected.conversationId
    && existing.uploadedBy === expected.uploadedBy
    && existing.contentSha256 === expected.contentSha256
    && existing.mimeType === expected.mimeType
    && existing.size === expected.size
    && (!expected.securityScan
      || hasCleanSecurityScanEvidence(existing, expected.contentSha256))
    && sameAttachmentRequestContext(existing, expected);
}

function sameAttachmentRequestContext(existing, expected) {
  const existingPurpose = normalizeRecordedPurpose(
    existing.purpose,
    'customer_material'
  );
  if (existingPurpose !== expected.purpose) return false;
  if (expected.purpose !== 'execution_receipt') return true;
  return Boolean(expected.taskId) && existing.taskId === expected.taskId;
}

function repositoryContext(actor) {
  return {
    actorId: actor.id,
    organizationId: actor.organizationId || actor.tenantId,
    role: actor.role,
    roles: actor.roles || [],
    permissions: actor.permissions || [],
  };
}

function persistedCreditBaseline(before, after) {
  const baseline = structuredClone(before);
  for (const collection of CREDIT_COLLECTIONS) {
    baseline[collection] = structuredClone(after[collection] || []);
  }
  baseline.auditLogs = structuredClone(after.auditLogs || []);
  return baseline;
}

function attachCreditRecoveryFailure(error, recoveryError) {
  if (!error || !recoveryError) return;
  Object.defineProperty(error, 'creditRecoveryFailure', {
    value: recoveryError,
    enumerable: false
  });
}

function coded(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}

function isStorageFailure(error) {
  const code = String(error?.code || '');
  return code.startsWith('OBJECT_STORAGE_')
    || code.startsWith('ATTACHMENT_STORAGE_')
    || code === 'LOCAL_ATTACHMENT_STORAGE_FORBIDDEN';
}

function isSecurityScanFailure(error) {
  return String(error?.code || '').startsWith('ATTACHMENT_SECURITY_SCAN_');
}

function storageUnavailable(handoff = {}) {
  const error = coded('ATTACHMENT_STORAGE_UNAVAILABLE', 503);
  error.manualHandoffRequired = true;
  error.manualHandoffRecorded = Boolean(handoff.recorded);
  error.ticketId = handoff.ticketId || null;
  return error;
}

function securityScanUnavailable(error, handoff = {}) {
  const rejected = String(error?.code || '') === 'ATTACHMENT_SECURITY_SCAN_MALICIOUS';
  const failure = coded(
    rejected
      ? 'ATTACHMENT_SECURITY_CHECK_REJECTED'
      : 'ATTACHMENT_SECURITY_CHECK_UNAVAILABLE',
    rejected ? 422 : 503
  );
  failure.manualHandoffRequired = true;
  failure.manualHandoffRecorded = Boolean(handoff.recorded);
  failure.ticketId = handoff.ticketId || null;
  return failure;
}

function deterministicRecordId(prefix, values) {
  const digest = crypto.createHash('sha256')
    .update(values.map((value) => String(value || '')).join('\u001f'))
    .digest('hex')
    .slice(0, 40);
  return `${prefix}_${digest}`;
}

function safeReference(value, maximumLength, fallback) {
  const normalized = String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9_.:/-]/g, '_')
    .slice(0, maximumLength);
  return normalized || fallback;
}

function attachmentFailureReason({ failureKind, operation, providerErrorCode }) {
  if (failureKind === 'security_scan') {
    return providerErrorCode === 'ATTACHMENT_SECURITY_SCAN_MALICIOUS'
      ? '附件未通过安全检查，需要财税人员人工复核。'
      : '附件安全检查未完成，需要财税人员人工接收并复核。';
  }
  if (operation === 'download') return '附件暂时无法读取，需要财税人员人工处理。';
  if (operation === 'rollback_delete') return '附件回滚清理未完成，需要管理员人工核查。';
  return '资料上传服务暂时不可用，需要财税人员人工接收。';
}

function attachmentFailureSummary(failureKind, operation) {
  if (failureKind === 'security_scan') return '附件安全检查未完成，已进入人工接管。';
  if (operation === 'download') return '附件读取未完成，已进入人工接管。';
  if (operation === 'rollback_delete') return '附件清理状态待人工核查。';
  return '附件上传未完成，已进入人工接管。';
}

function safeSecurityScanEvidence(value) {
  if (!value || value.verdict !== 'clean') return null;
  const contentSha256 = String(value.contentSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(contentSha256)) return null;
  return {
    provider: safeReference(value.provider, 64, 'unknown'),
    verdict: 'clean',
    contentSha256,
    scannedBytes: Number.isSafeInteger(value.scannedBytes) ? value.scannedBytes : null,
    engineVersion: safeReference(value.engineVersion, 80, ''),
    signatureVersion: safeReference(value.signatureVersion, 80, ''),
    ruleVersion: safeReference(value.ruleVersion, 80, '') || null,
    attemptCount: Number.isSafeInteger(value.attemptCount) ? value.attemptCount : 1,
    scannedAt: String(value.scannedAt || '').slice(0, 40)
  };
}

function safeStorageVersionId(value) {
  const normalized = String(value || '').trim();
  return normalized
    && normalized.length <= 1024
    && !hasDisallowedVersionCharacter(normalized)
    && /^[A-Za-z0-9._=:+/-]+$/.test(normalized)
    ? normalized
    : null;
}

function hasDisallowedVersionCharacter(value) {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint <= 0x1f || codePoint === 0x7f || character.trim() === '';
  });
}

function hasCleanSecurityScanEvidence(attachment, expectedSha256) {
  const evidence = safeSecurityScanEvidence(attachment?.securityScan);
  const scannedAtMs = Date.parse(String(evidence?.scannedAt || ''));
  return evidence?.verdict === 'clean'
    && evidence.provider !== 'unknown'
    && evidence.contentSha256 === String(expectedSha256 || '').trim().toLowerCase()
    && Number(evidence.scannedBytes) === Number(attachment?.size || 0)
    && Boolean(evidence.engineVersion)
    && Boolean(evidence.signatureVersion)
    && Number.isFinite(scannedAtMs)
    && scannedAtMs <= Date.now() + 30_000;
}
