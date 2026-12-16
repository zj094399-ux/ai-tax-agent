export const ACCOUNTING_COLLECTIONS = Object.freeze([
  'accountBooks', 'accountingPeriods', 'accountingDocuments', 'accountingVoucherDrafts',
  'accountingVoucherEntries', 'accountingLedgerEntries', 'accountingTrialBalances',
  'accountingFinancialStatements', 'accountingReportExports', 'accountingFilingPreparations',
  'accountingFilingReceipts', 'accountingOpeningBalances', 'accountingServiceEvents',
  'businessCommands', 'approvalRequests', 'executionRecords', 'executionControlEvents'
]);

const MUTATION_COLLECTIONS = Object.freeze([
  ...ACCOUNTING_COLLECTIONS,
  'aiArtifacts', 'agentWorkflowProposals', 'agentWorkflowProposalEvents'
]);

export class PostgresAccountingRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async loadReadStore(context, input = {}) {
    const enterpriseId = boundedText(input.enterpriseId, 80, 'ENTERPRISE_ID');
    const accountBookId = boundedText(input.accountBookId, 80, 'ACCOUNT_BOOK_ID');
    const roles = Array.isArray(context.roles) ? context.roles : [];
    const elevated = roles.some((role) => ['system_admin', 'organization_admin'].includes(role));
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [context.organizationId]);
      const organization = await client.query(
        'SELECT id, status, deleted_at FROM organizations WHERE id = $1 AND deleted_at IS NULL',
        [context.organizationId]
      );
      const enterpriseValues = elevated
        ? [context.organizationId]
        : [context.organizationId, context.actorId];
      const enterpriseScope = elevated
        ? 'TRUE'
        : `EXISTS (
            SELECT 1 FROM user_enterprise_access access
            WHERE access.organization_id = enterprise.organization_id
              AND access.enterprise_id = enterprise.id
              AND access.user_id = $2
          )`;
      const enterprises = await client.query(`
        SELECT enterprise.id, enterprise.organization_id, enterprise.name,
          enterprise.status, enterprise.deleted_at
        FROM enterprises enterprise
        WHERE enterprise.organization_id = $1 AND enterprise.deleted_at IS NULL
          AND enterprise.status <> 'disabled' AND ${enterpriseScope}
        ORDER BY enterprise.id
      `, enterpriseValues);
      const allowedEnterpriseIds = enterprises.rows.map((row) => row.id);
      if (enterpriseId && !allowedEnterpriseIds.includes(enterpriseId)) throw codedError('ENTERPRISE_NOT_FOUND', 404);

      const values = [context.organizationId, ACCOUNTING_COLLECTIONS];
      const scopeClause = enterpriseId
        ? `record.enterprise_id = $${values.push(enterpriseId)}`
        : allowedEnterpriseIds.length
          ? `record.enterprise_id = ANY($${values.push(allowedEnterpriseIds)}::text[])`
          : 'FALSE';
      const accountBookClause = accountBookId
        ? `AND record.account_book_id = $${values.push(accountBookId)}`
        : '';
      const records = await client.query(`
        SELECT record.collection_key, record.record_id, record.updated_at, record.payload_json
        FROM formal_service_records record
        WHERE record.organization_id = $1
          AND record.collection_key = ANY($2::text[])
          AND ${scopeClause}
          ${accountBookClause}
        ORDER BY record.updated_at DESC, record.record_id ASC
      `, values);
      await client.query('COMMIT');
      const store = emptyAccountingStore();
      store.organizationId = context.organizationId;
      store.__formalMeta = {};
      store.organizations = organization.rows.map(mapOrganization);
      store.enterprises = enterprises.rows.map(mapEnterprise);
      store.userEnterpriseAccess = allowedEnterpriseIds.map((id) => ({
        organizationId: context.organizationId,
        enterpriseId: id,
        userId: context.actorId,
        accessLevel: 'read'
      }));
      for (const row of records.rows) {
        if (!Object.hasOwn(store, row.collection_key)) continue;
        store[row.collection_key].push(parseObject(row.payload_json));
        store.__formalMeta[`${row.collection_key}:${row.record_id}`] = { updatedAt: row.updated_at };
      }
      return store;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async loadMutationStore(context, input = {}) {
    const scope = await this.resolveMutationScope(context, input);
    const store = await this.loadReadStore(context, scope);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [context.organizationId]);
      const extraRecords = await client.query(`
        SELECT record.collection_key, record.record_id, record.updated_at, record.payload_json
        FROM formal_service_records record
        WHERE record.organization_id = $1 AND record.enterprise_id = $2
          AND record.account_book_id = $3
          AND record.collection_key = ANY($4::text[])
        ORDER BY record.updated_at DESC, record.record_id ASC
      `, [context.organizationId, scope.enterpriseId, scope.accountBookId,
        MUTATION_COLLECTIONS.filter((key) => !ACCOUNTING_COLLECTIONS.includes(key))]);
      for (const row of extraRecords.rows) {
        store[row.collection_key].push(parseObject(row.payload_json));
        store.__formalMeta[`${row.collection_key}:${row.record_id}`] = { updatedAt: row.updated_at };
      }
      const closings = await client.query(`
        SELECT * FROM bookkeeping_period_closings
        WHERE organization_id = $1 AND enterprise_id = $2
      `, [context.organizationId, scope.enterpriseId]);
      store.bookkeepingPeriodClosings = closings.rows.map(mapPeriodClosing);
      if (input.voucherDraftId) {
        const voucherResult = await client.query(`
          SELECT * FROM voucher_drafts
          WHERE organization_id = $1 AND enterprise_id = $2 AND id = $3
        `, [context.organizationId, scope.enterpriseId, input.voucherDraftId]);
        store.voucherDrafts = voucherResult.rows.map(mapBookkeepingDraft);
        if (store.voucherDrafts[0]) {
          const documentResult = await client.query(`
            SELECT * FROM bookkeeping_documents
            WHERE organization_id = $1 AND enterprise_id = $2 AND id = $3
          `, [context.organizationId, scope.enterpriseId, store.voucherDrafts[0].documentId]);
          store.bookkeepingDocuments = documentResult.rows.map(mapBookkeepingDocument);
          const eventResult = await client.query(`
            SELECT * FROM voucher_draft_events
            WHERE organization_id = $1 AND enterprise_id = $2 AND voucher_draft_id = $3
            ORDER BY created_at ASC, id ASC
          `, [context.organizationId, scope.enterpriseId, input.voucherDraftId]);
          store.voucherDraftEvents = eventResult.rows.map(mapVoucherDraftEvent);
        }
      }
      const requestedT80TaskId = boundedText(input.t80TaskId, 180, 'T80_TASK_ID');
      const requestedT80ExpectedVersionProvided = input.t80ExpectedVersion !== undefined
        && input.t80ExpectedVersion !== null
        && input.t80ExpectedVersion !== '';
      if ((requestedT80TaskId && !requestedT80ExpectedVersionProvided)
        || (!requestedT80TaskId && requestedT80ExpectedVersionProvided)) {
        throw codedError('T80_ACCOUNTING_TASK_LINK_INCOMPLETE');
      }
      const postingCommand = input.businessCommandId
        ? store.businessCommands.find((command) => command.businessCommandId === input.businessCommandId)
        : null;
      const frozenProvenance = postingCommand?.authorizationContext?.t80AccountingProvenance || null;
      const frozenTaskId = boundedText(frozenProvenance?.taskId, 180, 'T80_TASK_ID');
      const frozenTaskVersionProvided = frozenProvenance?.taskVersion !== undefined
        && frozenProvenance?.taskVersion !== null
        && frozenProvenance?.taskVersion !== '';
      if ((frozenTaskId && !frozenTaskVersionProvided)
        || (!frozenTaskId && frozenTaskVersionProvided)) {
        throw codedError('COMMAND_AUTHORIZATION_CONTEXT_INTEGRITY_INVALID');
      }
      const t80TaskId = frozenTaskId || requestedT80TaskId;
      if (t80TaskId) {
        if (!frozenTaskId && !requestedT80ExpectedVersionProvided) {
          throw codedError('T80_ACCOUNTING_TASK_LINK_INCOMPLETE');
        }
        const taskResult = await client.query(`
          SELECT * FROM tax_tasks
          WHERE organization_id = $1 AND enterprise_id = $2 AND id = $3
        `, [context.organizationId, scope.enterpriseId, t80TaskId]);
        store.taxTasks = taskResult.rows.map(mapT80TaxTask);
        store.t80WorkflowExecutions = store.taxTasks
          .map((task) => task.t80Execution)
          .filter(Boolean);
      }
      await client.query('COMMIT');
      return { store, scope };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async resolveMutationScope(context, input) {
    const enterpriseId = boundedText(input.enterpriseId, 80, 'ENTERPRISE_ID');
    const accountBookId = boundedText(input.accountBookId, 80, 'ACCOUNT_BOOK_ID');
    if (enterpriseId && accountBookId) return { enterpriseId, accountBookId };
    const lookup = mutationLookup(input);
    if (!lookup) throw codedError('ACCOUNTING_SCOPE_REQUIRED');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [context.organizationId]);
      const result = await client.query(`
        SELECT record.payload_json
        FROM formal_service_records record
        WHERE record.organization_id = $1 AND record.record_id = $2
          AND record.collection_key = ANY($3::text[])
        LIMIT 1
      `, [context.organizationId, lookup.id, lookup.collections]);
      let record = result.rows[0] ? parseObject(result.rows[0].payload_json) : null;
      if (!record && input.voucherDraftId) {
        const bookkeeping = await client.query(`
          SELECT enterprise_id FROM voucher_drafts
          WHERE organization_id = $1 AND id = $2
        `, [context.organizationId, input.voucherDraftId]);
        if (bookkeeping.rows[0]) {
          record = {
            enterpriseId: bookkeeping.rows[0].enterprise_id,
            accountBookId: accountBookId || `book_${bookkeeping.rows[0].enterprise_id}`
          };
        }
      }
      if (!record?.enterpriseId || !record?.accountBookId) throw codedError('ACCOUNTING_RESOURCE_NOT_FOUND', 404);
      await client.query('COMMIT');
      return { enterpriseId: record.enterpriseId, accountBookId: record.accountBookId };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async persistChanges(before, after) {
    const organizationId = after.organizationId || before.organizationId;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [organizationId]);
      for (const collection of MUTATION_COLLECTIONS) {
        const beforeById = new Map((before[collection] || []).map((record, index) => [formalRecordId(collection, record, index), record]));
        for (const [index, record] of (after[collection] || []).entries()) {
          const recordId = formalRecordId(collection, record, index);
          const previous = beforeById.get(recordId);
          if (previous && JSON.stringify(previous) === JSON.stringify(record)) continue;
          if (previous) {
            const expectedUpdatedAt = before.__formalMeta?.[`${collection}:${recordId}`]?.updatedAt
              || recordTimestamp(previous);
            const updated = await client.query(`
              UPDATE formal_service_records
              SET enterprise_id = $1, account_book_id = $2, status = $3,
                payload_json = $4, updated_at = $5
              WHERE organization_id = $6 AND collection_key = $7
                AND record_id = $8 AND updated_at = $9
            `, [
              record.enterpriseId || null, record.accountBookId || null,
              record.status || record.reviewStatus || '', JSON.stringify(record),
              recordTimestamp(record), organizationId, collection, recordId, expectedUpdatedAt
            ]);
            if (updated.rowCount !== 1) throw conflict();
          } else {
            const inserted = await client.query(`
              INSERT INTO formal_service_records (
                organization_id, collection_key, record_id, enterprise_id, account_book_id,
                status, payload_json, created_at, updated_at
              ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
              ON CONFLICT (organization_id, collection_key, record_id) DO NOTHING
            `, [
              organizationId, collection, recordId, record.enterpriseId || null,
              record.accountBookId || null, record.status || record.reviewStatus || '',
              JSON.stringify(record), record.createdAt || recordTimestamp(record), recordTimestamp(record)
            ]);
            if (inserted.rowCount !== 1) throw conflict();
          }
        }
      }
      await persistT80TaskChanges(client, before, after, organizationId);
      const priorAuditIds = new Set((before.auditLogs || []).map((row) => row.id));
      for (const audit of after.auditLogs || []) {
        if (!priorAuditIds.has(audit.id)) await insertAudit(client, audit);
      }
      await persistBookkeepingChanges(client, before, after, organizationId);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

function emptyAccountingStore() {
  return Object.fromEntries([
    'organizations', 'enterprises', 'userEnterpriseAccess', ...MUTATION_COLLECTIONS,
    'bookkeepingPeriodClosings', 'bookkeepingDocuments', 'voucherDrafts',
    'voucherDraftEvents', 'taxTasks', 't80WorkflowExecutions', 'taxTaskEvents',
    'auditLogs'
  ].map((key) => [key, []]));
}

function mapOrganization(row) {
  return { id: row.id, status: row.status, deletedAt: row.deleted_at };
}

function mapEnterprise(row) {
  return {
    id: row.id, organizationId: row.organization_id, name: row.name,
    status: row.status, deletedAt: row.deleted_at
  };
}

function boundedText(value, maximum, field) {
  const text = String(value || '').trim();
  if (text.length > maximum) throw codedError(`INVALID_${field}`);
  return text;
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try { return JSON.parse(value || '{}'); } catch { return {}; }
}

function mutationLookup(input) {
  if (input.voucherDraftId) return { id: String(input.voucherDraftId), collections: ['accountingVoucherDrafts'] };
  if (input.approvalRequestId) return { id: String(input.approvalRequestId), collections: ['approvalRequests'] };
  if (input.businessCommandId) return { id: String(input.businessCommandId), collections: ['businessCommands'] };
  if (input.filingPreparationId) return { id: String(input.filingPreparationId), collections: ['accountingFilingPreparations'] };
  if (input.aiArtifactId) return { id: String(input.aiArtifactId), collections: ['aiArtifacts'] };
  return null;
}

function formalRecordId(collection, record, index) {
  const fields = {
    accountBooks: 'accountBookId', accountingDocuments: 'documentId',
    accountingVoucherDrafts: 'voucherDraftId', accountingVoucherEntries: 'voucherEntryId',
    accountingLedgerEntries: 'ledgerEntryId', accountingTrialBalances: 'trialBalanceId',
    accountingFinancialStatements: 'statementId', accountingReportExports: 'exportId',
    accountingFilingPreparations: 'filingPreparationId', accountingFilingReceipts: 'filingReceiptId',
    accountingServiceEvents: 'eventId', businessCommands: 'businessCommandId',
    approvalRequests: 'approvalRequestId', executionRecords: 'executionRecordId',
    executionControlEvents: 'eventId', aiArtifacts: 'artifactId',
    agentWorkflowProposals: 'workflowProposalId', agentWorkflowProposalEvents: 'eventId'
  };
  return String(record[fields[collection]] || record.id || `${collection}_${index}`);
}

function recordTimestamp(record) {
  return record.updatedAt || record.completedAt || record.createdAt || new Date().toISOString();
}

function mapPeriodClosing(row) {
  return {
    id: row.id, organizationId: row.organization_id, enterpriseId: row.enterprise_id,
    period: row.period, status: row.status, checks: parseObject(row.checks_json),
    closedBy: row.closed_by, closedAt: row.closed_at, createdAt: row.created_at, updatedAt: row.updated_at
  };
}

function mapBookkeepingDraft(row) {
  return {
    id: row.id, organizationId: row.organization_id, enterpriseId: row.enterprise_id,
    documentId: row.document_id, ocrResultId: row.ocr_result_id, status: row.status,
    title: row.title, summary: row.summary, debitAccount: row.debit_account,
    creditAccount: row.credit_account, amountCents: Number(row.amount_cents || 0),
    taxAmountCents: Number(row.tax_amount_cents || 0), currency: row.currency,
    occurredAt: row.occurred_at, reviewedBy: row.reviewed_by, reviewedAt: row.reviewed_at,
    reviewComment: row.review_comment, version: Number(row.version || 1),
    createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at
  };
}

function mapBookkeepingDocument(row) {
  return {
    id: row.id, organizationId: row.organization_id, enterpriseId: row.enterprise_id,
    sessionId: row.conversation_id, attachmentId: row.attachment_id, fileName: row.file_name,
    mimeType: row.mime_type, documentType: row.document_type, status: row.status,
    ocrResultId: row.ocr_result_id, voucherDraftId: row.voucher_draft_id,
    createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at
  };
}

function mapVoucherDraftEvent(row) {
  return {
    id: row.id, voucherDraftId: row.voucher_draft_id, organizationId: row.organization_id,
    enterpriseId: row.enterprise_id, actorUserId: row.actor_user_id, action: row.action,
    before: parseJson(row.before_value, null), after: parseObject(row.after_value), createdAt: row.created_at
  };
}

function mapT80TaxTask(row) {
  const configurationSnapshot = parseObject(row.configuration_snapshot_json);
  const task = {
    id: row.id,
    organizationId: row.organization_id,
    enterpriseId: row.enterprise_id,
    type: row.type,
    title: row.title,
    summary: row.summary,
    status: row.status,
    statusLabel: row.status_label,
    source: row.source,
    sourceMessage: row.source_message,
    createdBy: row.created_by,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    idempotencyKey: row.idempotency_key,
    version: Number(row.version || 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
  if (Object.keys(configurationSnapshot).length) {
    task.configurationSnapshot = configurationSnapshot;
  }
  if (row.t80_workflow_id) {
    task.t80Execution = {
      id: `t80_execution_${task.id}`,
      taxTaskId: task.id,
      organizationId: task.organizationId,
      enterpriseId: task.enterpriseId,
      workflowId: row.t80_workflow_id,
      agentId: row.t80_agent_id,
      businessPeriod: row.t80_business_period,
      idempotencyKey: task.idempotencyKey,
      idempotencyFingerprint: row.t80_idempotency_fingerprint,
      configurationSnapshot,
      state: parseObject(row.t80_workflow_state_json),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt
    };
  }
  return task;
}

async function persistT80TaskChanges(client, before, after, organizationId) {
  const previousTasks = new Map((before.taxTasks || []).map((task) => [task.id, task]));
  for (const task of after.taxTasks || []) {
    const previous = previousTasks.get(task.id);
    if (!previous || JSON.stringify(previous) === JSON.stringify(task)) continue;
    if (!sameT80ExecutionIdentity(previous.t80Execution, task.t80Execution)) {
      throw codedError('T80_WORKFLOW_EXECUTION_IDENTITY_IMMUTABLE', 409);
    }
    const updated = await client.query(`
      UPDATE tax_tasks SET
        version = $1, updated_at = $2, t80_workflow_state_json = $3
      WHERE organization_id = $4 AND enterprise_id = $5 AND id = $6
        AND version = $7
        AND t80_workflow_id IS NOT DISTINCT FROM $8
        AND t80_idempotency_fingerprint IS NOT DISTINCT FROM $9
    `, [
      task.version,
      task.updatedAt,
      JSON.stringify(task.t80Execution?.state || {}),
      organizationId,
      task.enterpriseId,
      task.id,
      previous.version,
      previous.t80Execution?.workflowId || null,
      previous.t80Execution?.idempotencyFingerprint || null
    ]);
    if (updated.rowCount !== 1) throw conflict();
  }
  const priorEventIds = new Set((before.taxTaskEvents || []).map((event) => event.id));
  for (const event of after.taxTaskEvents || []) {
    if (priorEventIds.has(event.id)) continue;
    const inserted = await client.query(`
      INSERT INTO tax_task_events (
        id, tax_task_id, organization_id, enterprise_id, actor_user_id,
        action, before_value, after_value, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (id) DO NOTHING
    `, [
      event.id,
      event.taxTaskId,
      organizationId,
      event.enterpriseId,
      event.actorUserId,
      event.action,
      event.before == null ? null : JSON.stringify(event.before),
      JSON.stringify(event.after || {}),
      event.createdAt
    ]);
    if (inserted.rowCount !== 1) throw conflict();
  }
}

function sameT80ExecutionIdentity(before, after) {
  if (!before || !after) return false;
  return [
    'id',
    'taxTaskId',
    'organizationId',
    'enterpriseId',
    'workflowId',
    'agentId',
    'businessPeriod',
    'idempotencyKey',
    'idempotencyFingerprint'
  ].every((field) => (before[field] || null) === (after[field] || null))
    && JSON.stringify(before.configurationSnapshot || {})
      === JSON.stringify(after.configurationSnapshot || {});
}

async function persistBookkeepingChanges(client, before, after, organizationId) {
  const beforeDrafts = new Map((before.voucherDrafts || []).map((draft) => [draft.id, draft]));
  for (const draft of after.voucherDrafts || []) {
    const previous = beforeDrafts.get(draft.id);
    if (!previous || JSON.stringify(previous) === JSON.stringify(draft)) continue;
    const updated = await client.query(`
      UPDATE voucher_drafts SET
        status = $1, title = $2, summary = $3, debit_account = $4, credit_account = $5,
        amount_cents = $6, tax_amount_cents = $7, occurred_at = $8, reviewed_by = $9,
        reviewed_at = $10, review_comment = $11, version = $12, updated_at = $13
      WHERE organization_id = $14 AND enterprise_id = $15 AND id = $16
        AND version = $17 AND updated_at = $18
    `, [
      draft.status, draft.title, draft.summary, draft.debitAccount, draft.creditAccount,
      draft.amountCents, draft.taxAmountCents, draft.occurredAt || null,
      draft.reviewedBy || null, draft.reviewedAt || null, draft.reviewComment || '',
      draft.version, draft.updatedAt, organizationId, draft.enterpriseId, draft.id,
      previous.version, previous.updatedAt
    ]);
    if (updated.rowCount !== 1) throw conflict();
  }
  const beforeDocuments = new Map((before.bookkeepingDocuments || []).map((document) => [document.id, document]));
  for (const document of after.bookkeepingDocuments || []) {
    const previous = beforeDocuments.get(document.id);
    if (!previous || JSON.stringify(previous) === JSON.stringify(document)) continue;
    const updated = await client.query(`
      UPDATE bookkeeping_documents SET status = $1, updated_at = $2
      WHERE organization_id = $3 AND enterprise_id = $4 AND id = $5 AND updated_at = $6
    `, [document.status, document.updatedAt, organizationId, document.enterpriseId, document.id, previous.updatedAt]);
    if (updated.rowCount !== 1) throw conflict();
  }
  const priorEventIds = new Set((before.voucherDraftEvents || []).map((event) => event.id));
  for (const event of after.voucherDraftEvents || []) {
    if (priorEventIds.has(event.id)) continue;
    const inserted = await client.query(`
      INSERT INTO voucher_draft_events (
        id, voucher_draft_id, organization_id, enterprise_id, actor_user_id,
        action, before_value, after_value, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (id) DO NOTHING
    `, [
      event.id, event.voucherDraftId, organizationId, event.enterpriseId,
      event.actorUserId, event.action, event.before == null ? null : JSON.stringify(event.before),
      JSON.stringify(event.after || {}), event.createdAt
    ]);
    if (inserted.rowCount !== 1) throw conflict();
  }
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

async function insertAudit(client, audit) {
  const auditDetails = audit.detail ?? audit.details ?? {};
  await client.query(`
    INSERT INTO audit_logs (
      id, organization_id, enterprise_id, actor_user_id, session_id, action,
      resource_type, resource_id, result, ip_address, user_agent, request_id, details, created_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT (id) DO NOTHING
  `, [
    audit.id, audit.organizationId, audit.enterpriseId || null,
    audit.actorUserId || audit.actorId, audit.sessionId || null, audit.action,
    audit.resourceType || 'accounting', audit.resourceId || null, audit.result || 'success',
    audit.ipAddress || '', audit.userAgent || '', audit.requestId || '',
    typeof auditDetails === 'string' ? auditDetails : JSON.stringify(auditDetails), audit.createdAt
  ]);
}

function conflict() {
  return codedError('STORE_VERSION_CONFLICT', 409);
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  if (httpStatus) error.httpStatus = httpStatus;
  return error;
}
