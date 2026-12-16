import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresTaskOsRepository } from './repositories/postgres-task-os-repository.js';
import { createTaskStateV2 } from '../../../packages/api-contract/src/task-state-v2.js';

test('task os repository lists trusted scope with server pagination', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: /COUNT\(\*\)/.test(text) ? [{ total: 0 }] : [] };
  }));

  const result = await repository.listTasks({
    actorId: 'operator_a', organizationId: 'org_a', roles: ['finance_operator']
  }, { status: 'processing', page: 2, pageSize: 25 });

  const query = queries.find((item) => /FROM tax_tasks task/.test(item.text) && /LIMIT/.test(item.text));
  assert.match(query.text, /task\.organization_id = \$1/);
  assert.match(query.text, /access\.user_id = \$2/);
  assert.match(query.text, /LIMIT \$4 OFFSET \$5/);
  assert.deepEqual(query.values, ['org_a', 'operator_a', 'processing', 25, 25]);
  assert.deepEqual(result, { items: [], total: 0, page: 2, pageSize: 25 });
});

test('task os repository calculates queue metrics only inside trusted scope', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rows: [{ queued: 2, running: 1, succeeded: 4, failed: 1 }] };
  }));

  const result = await repository.queueMetrics({
    actorId: 'admin_a', organizationId: 'org_a', roles: ['organization_admin']
  });

  const query = queries.find((item) => /FROM task_queue_jobs job/.test(item.text));
  assert.match(query.text, /job\.organization_id = \$1/);
  assert.doesNotMatch(query.text, /access\.user_id/);
  assert.deepEqual(query.values, ['org_a']);
  assert.deepEqual(result, { depth: 2, queued: 2, running: 1, succeeded: 4, failed: 1 });
});

test('task os repository rejects unbounded pagination before querying', async () => {
  let calls = 0;
  const repository = new PostgresTaskOsRepository(fakePool(async () => { calls += 1; return { rows: [] }; }));
  await assert.rejects(() => repository.listTasks(
    { actorId: 'admin_a', organizationId: 'org_a', roles: ['organization_admin'] },
    { pageSize: 1000 }
  ), (error) => error.code === 'INVALID_PAGE_SIZE');
  assert.equal(calls, 0);
});

test('task os mutation loader restores only task-scoped execution receipt attachments from trusted upload audits', async () => {
  const queries = [];
  const cleanSha = 'a'.repeat(64);
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/SELECT task\.\* FROM tax_tasks task/.test(text)) {
      return { rows: [{
        id: 'task_receipt', organization_id: 'org_a', enterprise_id: 'ent_a',
        type: 'tax', title: '做账复核', summary: '', status: 'pending', status_label: '待处理',
        source: 'tax_ai_orchestrator', source_message: '', created_by: 'operator_a',
        idempotency_key: 't80:bookkeeping:2026-08', version: 4,
        created_at: '2026-08-01T00:00:00.000Z', updated_at: '2026-08-01T01:00:00.000Z'
      }] };
    }
    if (/FROM chat_attachments attachment/.test(text)) {
      return { rows: [
        {
          id: 'attachment_receipt', organization_id: 'org_a', enterprise_id: 'ent_a',
          conversation_id: 'conversation_a', uploaded_by: 'operator_a', file_name: 'receipt.pdf',
          mime_type: 'application/pdf', size_bytes: 123, content_sha256: cleanSha,
          storage_key: 'org_a/ent_a/receipt.pdf', processing_status: 'processed',
          created_at: '2026-08-01T01:10:00.000Z', updated_at: '2026-08-01T01:10:00.000Z',
          audit_details: {
            purpose: 'execution_receipt',
            taskId: 'task_receipt',
            storageVersionId: 'version-1',
            securityScan: {
              provider: 'clamav', verdict: 'clean', contentSha256: cleanSha,
              scannedBytes: 123, engineVersion: '1.4.3', signatureVersion: '20260801',
              ruleVersion: 't76-v1', attemptCount: 1,
              scannedAt: '2026-08-01T01:09:59.000Z'
            }
          }
        },
        {
          id: 'attachment_forged', organization_id: 'org_a', enterprise_id: 'ent_a',
          conversation_id: 'conversation_a', uploaded_by: 'operator_a', file_name: 'forged.pdf',
          mime_type: 'application/pdf', size_bytes: 12, content_sha256: cleanSha,
          storage_key: 'org_a/ent_a/forged.pdf', processing_status: 'processed',
          created_at: '2026-08-01T01:10:00.000Z', updated_at: '2026-08-01T01:10:00.000Z',
          audit_details: { purpose: 'customer_material', taskId: 'another_task' }
        },
        {
          id: 'attachment_invalid_scan', organization_id: 'org_a', enterprise_id: 'ent_a',
          conversation_id: 'conversation_a', uploaded_by: 'operator_a', file_name: 'receipt-2.pdf',
          mime_type: 'application/pdf', size_bytes: 123, content_sha256: cleanSha,
          storage_key: 'org_a/ent_a/receipt-2.pdf', processing_status: 'processed',
          created_at: '2026-08-01T01:11:00.000Z', updated_at: '2026-08-01T01:11:00.000Z',
          audit_details: {
            purpose: 'execution_receipt',
            taskId: 'task_receipt',
            securityScan: {
              provider: 'clamav', verdict: 'clean', contentSha256: 'b'.repeat(64),
              scannedBytes: 123, engineVersion: '1.4.3', signatureVersion: '20260801',
              attemptCount: 1, scannedAt: '2026-08-01T01:10:59.000Z'
            }
          }
        }
      ] };
    }
    if (/SELECT audit\.\*/.test(text)
      && /attachment:content_downloaded/.test(text)) {
      return { rows: [{
        id: 'audit_receipt_downloaded',
        organization_id: 'org_a',
        enterprise_id: 'ent_a',
        actor_user_id: 'reviewer_a',
        session_id: 'auth_session_reviewer_a',
        action: 'attachment:content_downloaded',
        resource_type: 'attachment',
        resource_id: 'attachment_receipt',
        result: 'success',
        ip_address: '',
        user_agent: '',
        request_id: 'request_download_a',
        details: {
          purpose: 'execution_receipt',
          taskId: 'task_receipt',
          conversationId: 'conversation_a'
        },
        created_at: '2026-08-01T01:20:00.000Z'
      }] };
    }
    return { rows: [] };
  }));

  const store = await repository.loadMutationStore({
    actorId: 'operator_a', organizationId: 'org_a', roles: ['accounting_operator']
  }, 'task_receipt');

  assert.equal(store.chatAttachments.length, 1);
  assert.deepEqual(store.chatAttachments[0], {
    id: 'attachment_receipt',
    organizationId: 'org_a',
    enterpriseId: 'ent_a',
    conversationId: 'conversation_a',
    uploadedBy: 'operator_a',
    name: 'receipt.pdf',
    mimeType: 'application/pdf',
    size: 123,
    contentSha256: cleanSha,
    storageKey: 'org_a/ent_a/receipt.pdf',
    storageVersionId: 'version-1',
    processingStatus: 'processed',
    purpose: 'execution_receipt',
    taskId: 'task_receipt',
    securityScan: {
      provider: 'clamav', verdict: 'clean', contentSha256: cleanSha,
      scannedBytes: 123, engineVersion: '1.4.3', signatureVersion: '20260801',
      ruleVersion: 't76-v1', attemptCount: 1,
      scannedAt: '2026-08-01T01:09:59.000Z'
    },
    createdAt: '2026-08-01T01:10:00.000Z',
    updatedAt: '2026-08-01T01:10:00.000Z'
  });
  assert.equal(
    store.chatAttachments.some((item) => item.id === 'attachment_invalid_scan'),
    false
  );
  assert.equal(store.auditLogs.length, 1);
  assert.equal(store.auditLogs[0].action, 'attachment:content_downloaded');
  assert.equal(store.auditLogs[0].actorUserId, 'reviewer_a');
  assert.equal(store.auditLogs[0].details.taskId, 'task_receipt');
  const attachmentQuery = queries.find((item) => /FROM chat_attachments attachment/.test(item.text));
  assert.deepEqual(attachmentQuery.values, ['org_a', 'ent_a', 'task_receipt']);
  assert.match(attachmentQuery.text, /attachment:uploaded/);
  assert.match(attachmentQuery.text, /audit\.result = 'success'/);
  assert.match(attachmentQuery.text, /ORDER BY audit\.created_at DESC, audit\.id DESC/);
  const accessAuditQuery = queries.find(
    (item) => /SELECT audit\.\*/.test(item.text)
      && /attachment:content_downloaded/.test(item.text)
  );
  assert.deepEqual(
    accessAuditQuery.values,
    ['org_a', 'ent_a', ['attachment_receipt']]
  );
  assert.match(accessAuditQuery.text, /audit\.result = 'success'/);
});

test('task os orchestration persistence inserts new task and queue rows without replacement', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));
  const before = orchestrationStore();
  const after = structuredClone(before);
  after.taxTasks.push({ id: 'task_new', organizationId: 'org_a', enterpriseId: 'ent_a', type: 'risk', title: '风险复核', summary: '待审核', status: 'created', statusLabel: '已登记', source: 'tax_ai_orchestrator', sourceMessage: '检查风险', createdBy: 'user_a', idempotencyKey: 'idem_a', version: 1, createdAt: 'now', updatedAt: 'now' });
  after.taskQueueJobs.push({ id: 'job_a', organizationId: 'org_a', enterpriseId: 'ent_a', taskId: 'task_new', jobType: 'tax_ai_route', idempotencyKey: 'job_idem', status: 'succeeded', attemptCount: 1, maxAttempts: 3, nextRunAt: 'now', payload: {}, result: {}, createdAt: 'now', updatedAt: 'now' });

  await repository.persistOrchestration(before, after);

  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /INSERT INTO tax_tasks/);
  assert.match(sql, /state_model_version,task_state_json,state_projection_status/);
  assert.match(sql, /INSERT INTO task_queue_jobs/);
  assert.doesNotMatch(sql, /DELETE FROM/);
});

test('task os repository exposes valid V2 state and detects legacy projection mismatch', async () => {
  const persistedState = createTaskStateV2({
    lifecycleType: 'periodic_service',
    businessStage: 'period_plan'
  });
  const repository = new PostgresTaskOsRepository(fakePool(async (text) => {
    if (/COUNT\(\*\)/.test(text)) return { rows: [{ total: 1 }] };
    if (/FROM tax_tasks task/.test(text) && /LIMIT/.test(text)) {
      return { rows: [{
        id: 'task_v2',
        organization_id: 'org_a',
        enterprise_id: 'ent_a',
        type: 'tax',
        title: '申报准备',
        summary: '核对资料',
        status: 'processing',
        status_label: '处理中',
        source: 'tax_ai_orchestrator',
        source_message: '',
        created_by: 'user_a',
        reviewed_by: null,
        reviewed_at: null,
        idempotency_key: 'task:v2',
        version: 1,
        state_model_version: 'v2',
        task_state_json: JSON.stringify(persistedState),
        state_projection_status: 'v2_active',
        created_at: 'now',
        updated_at: 'now'
      }] };
    }
    return { rows: [] };
  }));

  const result = await repository.listTasks({
    actorId: 'admin_a', organizationId: 'org_a', roles: ['organization_admin']
  });

  assert.equal(result.items[0].stateModelVersion, 'v2');
  assert.equal(result.items[0].stateV2.schemaVersion, persistedState.schemaVersion);
  assert.equal(result.items[0].stateProjectionStatus, 'comparison_mismatch');
});

test('task os repository projects legacy completion without inventing formal facts', async () => {
  const repository = new PostgresTaskOsRepository(fakePool(async (text) => {
    if (/COUNT\(\*\)/.test(text)) return { rows: [{ total: 1 }] };
    if (/FROM tax_tasks task/.test(text) && /LIMIT/.test(text)) {
      return { rows: [{
        id: 'task_legacy',
        organization_id: 'org_a',
        enterprise_id: 'ent_a',
        type: 'tax',
        title: '历史申报',
        summary: '',
        status: 'completed_with_evidence',
        status_label: '已完成',
        source: 'tax_ai_orchestrator',
        source_message: '',
        created_by: 'user_a',
        reviewed_by: null,
        reviewed_at: null,
        idempotency_key: 'task:legacy',
        version: 2,
        state_model_version: 'legacy',
        task_state_json: '{}',
        state_projection_status: 'legacy_unverified',
        created_at: 'now',
        updated_at: 'now'
      }] };
    }
    return { rows: [] };
  }));

  const result = await repository.listTasks({
    actorId: 'admin_a', organizationId: 'org_a', roles: ['organization_admin']
  });
  const task = result.items[0];

  assert.equal(task.stateModelVersion, 'legacy');
  assert.equal(task.stateV2.mainStatus, 'completed');
  assert.equal(task.stateV2.reviewStatus, 'not_started');
  assert.equal(task.stateV2.authorizationStatus, 'pending');
  assert.equal(task.stateV2.isFormalResult, false);
  assert.equal(task.stateProjectionStatus, 'legacy_unverified');
});

test('task os repository preserves malformed V2 evidence but blocks it for manual verification', async () => {
  const repository = new PostgresTaskOsRepository(fakePool(async (text) => {
    if (/COUNT\(\*\)/.test(text)) return { rows: [{ total: 1 }] };
    if (/FROM tax_tasks task/.test(text) && /LIMIT/.test(text)) {
      return { rows: [{
        id: 'task_invalid_v2',
        organization_id: 'org_a',
        enterprise_id: 'ent_a',
        type: 'invoice',
        title: '异常状态任务',
        summary: '',
        status: 'processing',
        status_label: '处理中',
        source: 'tax_ai_orchestrator',
        source_message: '',
        created_by: 'user_a',
        reviewed_by: null,
        reviewed_at: null,
        idempotency_key: 'task:invalid-v2',
        version: 2,
        state_model_version: 'v2',
        task_state_json: '{"schemaVersion":"2026-07-20.task-state.v2","mainStatus":"completed"}',
        state_projection_status: 'v2_active',
        created_at: 'now',
        updated_at: 'now'
      }] };
    }
    return { rows: [] };
  }));

  const result = await repository.listTasks({
    actorId: 'admin_a', organizationId: 'org_a', roles: ['organization_admin']
  });
  const task = result.items[0];

  assert.equal(task.stateV2.mainStatus, 'completed');
  assert.equal(task.stateV2FallbackProjection.mainStatus, 'processing');
  assert.equal(task.stateProjectionStatus, 'manual_verification_required');
  assert.equal(task.stateProjectionErrors.includes('TASK_STATE_LIFECYCLE_REQUIRED'), true);
});

test('new consultation conversation is inserted before its handoff ticket', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return { rowCount: 1, rows: [] };
  }));
  const before = orchestrationStore();
  const after = structuredClone(before);
  after.sessions.push({
    id: 'conversation_new', organizationId: 'org_a', enterpriseId: 'ent_a',
    customerUserId: 'user_a', customer: {}, currentIntent: 'faq', workflowState: 'FAQ已转人工复核',
    messages: [], createdAt: 'now', updatedAt: 'now'
  });
  after.tickets = [{
    id: 'ticket_new', organizationId: 'org_a', enterpriseId: 'ent_a',
    sessionId: 'conversation_new', customerUserId: 'user_a', createdBy: 'user_a',
    type: 'human_handoff', status: 'open', reason: 'AI 服务不可用', version: 1,
    createdAt: 'now', updatedAt: 'now'
  }];
  before.tickets = [];
  before.ticketEvents = [];
  after.ticketEvents = [];

  await repository.persistOrchestration(before, after);

  const conversationInsert = queries.findIndex((item) => /INSERT INTO conversations/.test(item.text));
  const ticketInsert = queries.findIndex((item) => /INSERT INTO tickets/.test(item.text));
  assert.notEqual(conversationInsert, -1);
  assert.notEqual(ticketInsert, -1);
  assert.equal(conversationInsert < ticketInsert, true);
});

test('consultation persistence writes policy, calculation and memory facts incrementally', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/consultation_conversation_write/.test(text)) return { rowCount: 1, rows: [{ conversation_count: '1', message_count: '0', metadata_count: '0' }] };
    return { rowCount: 1, rows: [] };
  }));
  const before = orchestrationStore();
  before.sessions.push({ id: 'conversation_a', organizationId: 'org_a', enterpriseId: 'ent_a', customerUserId: 'user_a', messages: [], updatedAt: 'before' });
  before.userMemories = { user_a: { userId: 'user_a', profile: {}, items: [], updatedAt: 'before' } };
  const after = structuredClone(before);
  after.sessions[0].updatedAt = 'after';
  after.toolCalls.push({ id: 'tool_a', sessionId: 'conversation_a', name: 'policy-search', status: 'success', input: {}, output: {}, createdAt: 'after' });
  after.calculationAttempts.push({ id: 'calc_a', organizationId: 'org_a', enterpriseId: 'ent_a', actorUserId: 'user_a', calculatorSet: ['vat'], ruleVersion: 'v1', status: 'succeeded', inputSummary: {}, outputSummary: {}, externalApiCalled: false, createdAt: 'after' });
  after.qualityReports.push({ id: 'quality_a', sessionId: 'conversation_a', tenantId: 'org_a', customerUserId: 'user_a', score: 100, createdAt: 'after' });
  after.pendingKnowledge.push({ id: 'pending_a', tenantId: 'org_a', enterpriseId: 'ent_a', question: 'q', createTime: 'after' });
  after.memoryEvents.push({ id: 'memory_event_a', organizationId: 'org_a', enterpriseId: 'ent_a', userId: 'user_a', actorUserId: 'user_a', action: 'created', memoryKey: 'city', afterValue: '杭州', sessionId: 'conversation_a', createdAt: 'after' });
  after.userMemories.user_a = { userId: 'user_a', profile: { city: '杭州' }, items: [], updatedAt: 'after' };

  await repository.persistOrchestration(before, after);

  const sql = queries.map((item) => item.text).join('\n');
  for (const table of ['tool_calls', 'calculation_attempts', 'quality_reports', 'pending_knowledge', 'memory_events', 'user_memories']) {
    assert.match(sql, new RegExp(`(?:INSERT INTO|UPDATE) ${table}`));
  }
  const pendingKnowledge = queries.find((item) => /INSERT INTO pending_knowledge/.test(item.text));
  assert.equal(pendingKnowledge.values[4], 'after');
  assert.doesNotMatch(sql, /DELETE FROM/);
});

test('existing consultation conversation writes profile and new messages in one atomic query', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    return /consultation_conversation_write/.test(text)
      ? { rowCount: 1, rows: [{ conversation_count: '1', message_count: '2', metadata_count: '2' }] }
      : { rowCount: 1, rows: [] };
  }));
  const before = orchestrationStore();
  before.sessions.push({
    id: 'conversation_a', organizationId: 'org_a', enterpriseId: 'ent_a', customerUserId: 'user_a',
    currentIntent: 'idle', workflowState: '', messages: [], updatedAt: 'before'
  });
  const after = structuredClone(before);
  after.sessions[0].currentIntent = 'consultation';
  after.sessions[0].updatedAt = 'after';
  after.sessions[0].messages.push(
    { id: 'message_customer', role: 'user', content: '查询进度', createdBy: 'user_a', createdAt: 'after' },
    { id: 'message_assistant', role: 'assistant', content: '处理中', createdBy: 'user_a', createdAt: 'after', taskId: 'task_a' }
  );

  await repository.persistOrchestration(before, after);

  const writes = queries.filter((item) => /consultation_conversation_write/.test(item.text));
  assert.equal(writes.length, 1);
  assert.equal(JSON.parse(writes[0].values.at(-1)).length, 2);
  const standalone = queries.map((item) => item.text.trim()).filter((text) => !/consultation_conversation_write/.test(text));
  assert.equal(standalone.filter((text) => /^UPDATE conversations SET/.test(text)).length, 0);
  assert.equal(standalone.filter((text) => /^UPDATE conversation_profiles SET/.test(text)).length, 0);
  assert.equal(standalone.filter((text) => /^INSERT INTO messages/.test(text)).length, 0);
  assert.equal(standalone.filter((text) => /^INSERT INTO message_metadata/.test(text)).length, 0);
});

test('attachment orchestration persists metadata, OCR and voucher draft without table replacement', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/consultation_conversation_write/.test(text)) return { rowCount: 1, rows: [{ conversation_count: '1', message_count: '0', metadata_count: '0' }] };
    return { rowCount: 1, rows: [] };
  }));
  const before = orchestrationStore();
  before.sessions.push({ id: 'conversation_a', organizationId: 'org_a', enterpriseId: 'ent_a', customerUserId: 'user_a', messages: [], updatedAt: 'before' });
  const after = structuredClone(before);
  after.sessions[0].updatedAt = 'after';
  after.bookkeepingDocuments.push({ id: 'document_a', organizationId: 'org_a', enterpriseId: 'ent_a', sessionId: 'conversation_a', attachmentId: 'attachment_a', fileName: 'receipt.jpg', mimeType: 'image/jpeg', documentType: 'receipt', status: 'voucher_generated', ocrResultId: 'ocr_a', voucherDraftId: 'voucher_a', createdBy: 'user_a', createdAt: 'after', updatedAt: 'after' });
  after.bookkeepingOcrResults.push({ id: 'ocr_a', documentId: 'document_a', organizationId: 'org_a', enterpriseId: 'ent_a', provider: 'local', status: 'succeeded', confidenceBasisPoints: 8000, extractedFields: {}, lineItems: [], createdAt: 'after' });
  after.voucherDrafts.push({ id: 'voucher_a', organizationId: 'org_a', enterpriseId: 'ent_a', documentId: 'document_a', ocrResultId: 'ocr_a', status: 'pending_review', title: 'draft', summary: 'draft', debitAccount: 'expense', creditAccount: 'cash', amountCents: 100, taxAmountCents: 0, currency: 'CNY', version: 1, createdBy: 'user_a', createdAt: 'after', updatedAt: 'after' });
  after.voucherDraftEvents.push({ id: 'event_a', voucherDraftId: 'voucher_a', organizationId: 'org_a', enterpriseId: 'ent_a', actorUserId: 'user_a', action: 'voucher:draft_generated', after: {}, createdAt: 'after' });

  await repository.persistOrchestration(before, after, { attachment: { id: 'attachment_a', organizationId: 'org_a', enterpriseId: 'ent_a', conversationId: 'conversation_a', uploadedBy: 'user_a', name: 'receipt.jpg', mimeType: 'image/jpeg', size: 12, contentSha256: 'hash', storageKey: 'org_a/ent_a/attachment_a.jpg', createdAt: 'after' } });

  const sql = queries.map((item) => item.text).join('\n');
  for (const table of ['chat_attachments', 'bookkeeping_documents', 'bookkeeping_ocr_results', 'voucher_drafts', 'voucher_draft_events']) assert.match(sql, new RegExp(`INSERT INTO ${table}`));
  assert.doesNotMatch(sql, /DELETE FROM/);
});

test('task os orchestration loads one authorized conversation and scoped knowledge without secrets or accounting facts', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM conversations conversation/.test(text)) return { rows: [{ id: 'conversation_a', organization_id: 'org_a', enterprise_id: 'ent_a', created_by: 'customer_a', customer_user_id: 'customer_a', created_at: 'now', updated_at: 'now' }] };
    return { rows: [] };
  }));

  const store = await repository.loadOrchestrationStore({ actorId: 'user_a', organizationId: 'org_a', role: 'service', roles: ['finance_operator'] }, 'conversation_a');

  assert.equal(store.sessions[0].id, 'conversation_a');
  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /conversation\.id/);
  assert.match(sql, /enterprise_id=\$2|enterprise_id = \$2/);
  assert.doesNotMatch(sql, /password_hash|accounting|ledger_entries/);
  const governedKnowledge = queries.find(
    (item) => /FROM formal_service_records/.test(item.text)
  );
  assert.deepEqual(governedKnowledge.values, [
    'org_a',
    ['knowledgeSources', 'knowledgeSourceVersions'],
    'ent_a'
  ]);
  assert.match(governedKnowledge.text, /SELECT collection_key,payload_json/);
});

test('consultation loader scopes data to the current conversation, enterprise and actor', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM conversations conversation/.test(text)) {
      return { rows: [{
        id: 'conversation_a', organization_id: 'org_a', enterprise_id: 'ent_a',
        created_by: 'customer_a', customer_user_id: 'customer_a', created_at: 'now', updated_at: 'now'
      }] };
    }
    if (/consultation_scope/.test(text)) return { rows: [{
      organization: { id: 'org_a', name: '机构A', status: 'active' },
      enterprise: { id: 'ent_a', organization_id: 'org_a', name: '客户A', status: 'active' },
      actor: { id: 'customer_a', organization_id: 'org_a', display_name: '客户A', legacy_role: 'customer', roles: ['enterprise_user'], permissions: ['conversation.write'] },
      access_rows: [{ organization_id: 'org_a', enterprise_id: 'ent_a', user_id: 'customer_a', access_level: 'write' }],
      application_settings: {}, memory_row: null, plan_binding: null, platform_plan: null, agent_configs: []
    }] };
    return { rows: [] };
  }));

  const store = await repository.loadConsultationStore({
    actorId: 'customer_a', organizationId: 'org_a', role: 'customer',
    roles: ['enterprise_user'], permissions: ['conversation.write']
  }, 'conversation_a');

  assert.equal(store.sessions[0].id, 'conversation_a');
  assert.equal(store.users.length, 1);
  assert.equal(store.users[0].id, 'customer_a');
  assert.deepEqual(store.tickets, []);
  assert.deepEqual(store.invoices, []);
  assert.deepEqual(store.knowledgeBase, []);
  assert.deepEqual(store.knowledgeSources, []);
  assert.deepEqual(store.knowledgeSourceVersions, []);
  const sql = queries.map((item) => item.text).join('\n');
  assert.match(sql, /conversation\.id/);
  assert.match(sql, /u\.id=\$3|u\.id = \$3/);
  assert.match(sql, /user_id=\$3|user_id = \$3/);
  assert.doesNotMatch(sql, /password_hash|accounting|ledger_entries/);
  const governedKnowledge = queries.find(
    (item) => /FROM formal_service_records/.test(item.text)
  );
  assert.deepEqual(governedKnowledge.values, [
    'org_a',
    ['knowledgeSources', 'knowledgeSourceVersions'],
    'ent_a'
  ]);
});

test('consultation loader consolidates stable tenant context into one scoped query', async () => {
  const queries = [];
  const repository = new PostgresTaskOsRepository(fakePool(async (text, values) => {
    queries.push({ text, values });
    if (/FROM conversations conversation/.test(text)) {
      return { rows: [{
        id: 'conversation_a', organization_id: 'org_a', enterprise_id: 'ent_a',
        created_by: 'customer_a', customer_user_id: 'customer_a', created_at: 'now', updated_at: 'now'
      }] };
    }
    if (/consultation_scope/.test(text)) {
      return { rows: [{
        organization: { id: 'org_a', name: '机构A', status: 'active' },
        enterprise: { id: 'ent_a', organization_id: 'org_a', name: '客户A', status: 'active' },
        actor: { id: 'customer_a', organization_id: 'org_a', display_name: '客户A', legacy_role: 'customer', roles: ['enterprise_user'], permissions: ['conversation.write'] },
        access_rows: [{ organization_id: 'org_a', enterprise_id: 'ent_a', user_id: 'customer_a', access_level: 'write' }],
        application_settings: {},
        memory_row: null,
        plan_binding: null,
        platform_plan: null,
        agent_configs: []
      }] };
    }
    return { rows: [] };
  }));

  const store = await repository.loadConsultationStore({
    actorId: 'customer_a', organizationId: 'org_a', role: 'customer',
    roles: ['enterprise_user'], permissions: ['conversation.write']
  }, 'conversation_a');

  const scopeQueries = queries.filter((item) => /consultation_scope/.test(item.text));
  assert.equal(scopeQueries.length, 1);
  assert.deepEqual(scopeQueries[0].values, ['org_a', 'ent_a', 'customer_a']);
  assert.equal(store.organizations[0].id, 'org_a');
  assert.equal(store.enterprises[0].id, 'ent_a');
  assert.equal(store.users[0].id, 'customer_a');
  assert.equal(store.userEnterpriseAccess[0].enterpriseId, 'ent_a');
  const standaloneQueries = queries.map((item) => item.text.trim());
  assert.equal(standaloneQueries.filter((text) => /^SELECT \* FROM organizations/.test(text)).length, 0);
  assert.equal(standaloneQueries.filter((text) => /^SELECT \* FROM enterprises/.test(text)).length, 0);
  assert.equal(standaloneQueries.filter((text) => /^SELECT settings FROM application_settings/.test(text)).length, 0);
  const sql = standaloneQueries.join('\n');
  assert.doesNotMatch(sql, /password_hash|accounting|ledger_entries/);
  assert.equal(
    standaloneQueries.filter(
      (text) => /FROM formal_service_records/.test(text)
    ).length,
    1
  );
});

function orchestrationStore() { return { orchestrationActorId: 'user_a', organizations: [], enterprises: [], users: [], userEnterpriseAccess: [], sessions: [], onboardingEvents: [], taxTasks: [], taxTaskEvents: [], taskQueueJobs: [], businessObjects: [], businessObjectEvents: [], businessCases: [], businessCaseEvents: [], businessInsights: [], businessAlerts: [], efficiencyEvents: [], auditLogs: [], tickets: [], ticketEvents: [], toolCalls: [], calculationAttempts: [], qualityReports: [], pendingKnowledge: [], memoryEvents: [], userMemories: {}, bookkeepingDocuments: [], bookkeepingOcrResults: [], voucherDrafts: [], voucherDraftEvents: [] }; }

function fakePool(handler) {
  return { async connect() { return { query: handler, release() {} }; } };
}
