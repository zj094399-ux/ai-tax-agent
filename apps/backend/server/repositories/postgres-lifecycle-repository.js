import crypto from 'node:crypto';

const ACCOUNT_TERMINAL_STATES = new Set(['anonymized']);
const CASE_TERMINAL_STATES = [
  'archived', 'customer_confirmed', 'cancelled'
];

export class PostgresLifecycleRepository {
  constructor(pool) {
    this.pool = pool;
  }

  async listAccounts({ organizationId, systemScope = false }) {
    const operation = async (client) => {
      const result = await client.query(`
        SELECT
          u.id,
          u.organization_id,
          u.username,
          u.display_name AS name,
          u.status,
          u.updated_at,
          p.legacy_role AS role,
          p.role_label,
          p.enterprise_id,
          ARRAY(
            SELECT role.name
            FROM rbac_user_roles assignment
            JOIN rbac_roles role ON role.id=assignment.role_id
            WHERE assignment.organization_id=u.organization_id AND assignment.user_id=u.id
            ORDER BY role.name
          ) AS roles,
          COALESCE(lifecycle.lifecycle_state, CASE WHEN u.status='disabled' THEN 'disabled' ELSE 'active' END) AS lifecycle_state,
          lifecycle.reason AS lifecycle_reason,
          lifecycle.delete_after,
          COALESCE(lifecycle.version, 0)::integer AS lifecycle_version,
          (SELECT COUNT(*)::integer
            FROM enterprise_profiles enterprise_profile
            WHERE enterprise_profile.organization_id=u.organization_id
              AND enterprise_profile.metadata::jsonb ->> 'responsibleUserId'=u.id) AS customer_count,
          (SELECT COUNT(*)::integer
            FROM ticket_profiles ticket
            WHERE ticket.organization_id=u.organization_id
              AND ticket.assigned_to=u.id
              AND COALESCE(ticket.metadata::jsonb ->> 'status', '') NOT IN ('closed', 'cancelled')) AS ticket_count,
          (SELECT COUNT(*)::integer
            FROM business_cases business_case
            WHERE business_case.organization_id=u.organization_id
              AND business_case.current_owner_user_id=u.id
              AND business_case.status <> ALL($2::text[])) AS business_case_count,
          (SELECT COUNT(*)::integer
            FROM approval_instances approval
            WHERE approval.organization_id=u.organization_id
              AND approval.current_state NOT IN ('approved', 'rejected', 'cancelled')
              AND (approval.submitted_by=u.id OR approval.reviewed_by=u.id)) AS pending_approval_count
        FROM users u
        LEFT JOIN user_profiles p
          ON p.user_id=u.id AND p.organization_id=u.organization_id
        LEFT JOIN account_lifecycle_requests lifecycle
          ON lifecycle.user_id=u.id AND lifecycle.organization_id=u.organization_id
        WHERE u.organization_id=$1
          AND u.deleted_at IS NULL
        ORDER BY u.created_at ASC, u.id ASC
      `, [organizationId, CASE_TERMINAL_STATES]);
      return result.rows.map(mapLifecycleAccount);
    };
    return systemScope ? this.withSystemRead(operation) : this.withTenantTransaction(organizationId, operation, { readOnly: true });
  }

  async transitionAccount(input) {
    return this.withTenantTransaction(input.organizationId, async (client) => {
      const target = await lockAccount(client, input.organizationId, input.userId);
      if (!target) throw codedError('ACCOUNT_NOT_FOUND', 404);
      const current = await currentAccountLifecycle(client, target);
      if (input.expectedVersion !== undefined && Number(input.expectedVersion) !== current.version) {
        throw codedError('ACCOUNT_LIFECYCLE_VERSION_CONFLICT', 409);
      }
      const impact = await accountImpact(client, input.organizationId, input.userId);
      if (input.action === 'request_deletion' && impact.total > 0) {
        const error = codedError('ACCOUNT_RESPONSIBILITIES_REMAIN', 409);
        error.impact = impact;
        throw error;
      }
      if (ACCOUNT_TERMINAL_STATES.has(current.state)) throw codedError('ACCOUNT_ALREADY_ANONYMIZED', 409);
      const transition = accountTransition(current.state, input.action);
      const now = input.timestamp;
      const deleteAfter = input.action === 'request_deletion'
        ? new Date(new Date(now).getTime() + input.retentionMs).toISOString()
        : input.action === 'cancel_deletion' ? null : current.deleteAfter;
      const nextUserStatus = transition.to === 'active' ? 'active' : 'disabled';
      await client.query(`
        UPDATE users
        SET status=$3,updated_at=$4
        WHERE organization_id=$1 AND id=$2
      `, [input.organizationId, input.userId, nextUserStatus, now]);
      if (nextUserStatus === 'disabled') {
        await client.query(`
          UPDATE sessions SET status='revoked',revoked_at=$3
          WHERE organization_id=$1 AND user_id=$2 AND status='active'
        `, [input.organizationId, input.userId, now]);
      }
      if (target.legacy_role === 'customer' && target.enterprise_id) {
        await client.query(`
          UPDATE enterprises
          SET status=$3,updated_at=$4
          WHERE organization_id=$1 AND id=$2 AND deleted_at IS NULL
        `, [input.organizationId, target.enterprise_id, nextUserStatus, now]);
        const channelRoutesExist = (await client.query(
          "SELECT to_regclass('public.external_channel_routes') AS table_name"
        )).rows[0]?.table_name;
        if (channelRoutesExist && transition.to !== 'active') {
          await client.query(`
            UPDATE external_channel_routes
            SET status='paused',version=version+1,updated_by=$3,updated_at=$4
            WHERE organization_id=$1 AND enterprise_id=$2 AND status='active'
          `, [input.organizationId, target.enterprise_id, input.actor.id, now]);
        }
      }
      const requestId = current.id || `account_lifecycle_${crypto.randomUUID()}`;
      const version = current.version + 1;
      await client.query(`
        INSERT INTO account_lifecycle_requests (
          id,organization_id,user_id,lifecycle_state,previous_state,reason,
          requested_by,requested_at,delete_after,cancelled_at,completed_at,
          version,created_at,updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL,$11,$8,$8)
        ON CONFLICT (organization_id,user_id) DO UPDATE SET
          lifecycle_state=EXCLUDED.lifecycle_state,
          previous_state=EXCLUDED.previous_state,
          reason=EXCLUDED.reason,
          requested_by=EXCLUDED.requested_by,
          requested_at=EXCLUDED.requested_at,
          delete_after=EXCLUDED.delete_after,
          cancelled_at=EXCLUDED.cancelled_at,
          completed_at=NULL,
          version=EXCLUDED.version,
          updated_at=EXCLUDED.updated_at
      `, [
        requestId, input.organizationId, input.userId, transition.to, current.state,
        input.reason, input.actor.id, now, deleteAfter,
        input.action === 'cancel_deletion' ? now : null, version
      ]);
      await insertAccountLifecycleEvent(client, {
        organizationId: input.organizationId,
        userId: input.userId,
        actorUserId: input.actor.id,
        action: input.action,
        fromState: current.state,
        toState: transition.to,
        reason: input.reason,
        details: { impact, deleteAfter, enterpriseId: target.enterprise_id || null },
        timestamp: now
      });
      await insertAudit(client, {
        organizationId: input.organizationId,
        actorUserId: input.actor.id,
        sessionId: input.sessionId,
        action: `account_lifecycle:${input.action}`,
        resourceType: 'user',
        resourceId: input.userId,
        details: { fromState: current.state, toState: transition.to, deleteAfter, enterpriseId: target.enterprise_id || null },
        timestamp: now
      });
      return {
        id: requestId,
        userId: input.userId,
        state: transition.to,
        deleteAfter,
        version,
        impact
      };
    }, { lifecycleWrite: true });
  }

  async prepareResponsibilityTransfer(input) {
    return this.withTenantTransaction(input.organizationId, async (client) => {
      const duplicate = await client.query(`
        SELECT * FROM responsibility_transfer_batches
        WHERE organization_id=$1 AND idempotency_key=$2
      `, [input.organizationId, input.idempotencyKey]);
      if (duplicate.rows[0]) return this.loadTransferBatchWithItems(client, duplicate.rows[0]);

      const source = await lockAccount(client, input.organizationId, input.sourceUserId);
      const target = await lockAccount(client, input.organizationId, input.targetUserId);
      if (!source || !target) throw codedError('TRANSFER_ACCOUNT_NOT_FOUND', 404);
      if (source.id === target.id) throw codedError('TRANSFER_TARGET_SAME_AS_SOURCE', 400);
      const targetLifecycle = await currentAccountLifecycle(client, target);
      if (target.status !== 'active' || targetLifecycle.state !== 'active') {
        throw codedError('TRANSFER_TARGET_NOT_ACTIVE', 409);
      }
      if (!(target.roles || []).some((role) => ['finance_operator', 'organization_admin', 'organization_owner'].includes(role))) {
        throw codedError('TRANSFER_TARGET_ROLE_INVALID', 403);
      }

      const snapshots = await responsibilitySnapshots(client, input.organizationId, input.sourceUserId);
      const customerCount = snapshots.filter((item) => item.type === 'enterprise').length;
      const openItemCount = snapshots.filter((item) => item.type !== 'enterprise').length;
      const riskReasons = [];
      if (customerCount > input.normalCustomerLimit) riskReasons.push('CUSTOMER_THRESHOLD_EXCEEDED');
      if (openItemCount > input.normalOpenItemLimit) riskReasons.push('OPEN_ITEM_THRESHOLD_EXCEEDED');
      if (snapshots.some((item) => item.highRisk)) riskReasons.push('REVIEW_OR_EXECUTION_RESPONSIBILITY_PRESENT');
      const riskLevel = riskReasons.length ? 'high' : 'normal';
      const batchId = `responsibility_transfer_${crypto.randomUUID()}`;
      const initialStatus = riskLevel === 'high' ? 'pending_receiver' : 'approved';
      await client.query(`
        INSERT INTO responsibility_transfer_batches (
          id,organization_id,source_user_id,target_user_id,status,risk_level,
          customer_count,open_item_count,risk_reasons,idempotency_key,reason,
          initiated_by,reverse_of_batch_id,created_at,updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14)
      `, [
        batchId, input.organizationId, source.id, target.id, initialStatus, riskLevel,
        customerCount, openItemCount, JSON.stringify(riskReasons), input.idempotencyKey,
        input.reason, input.actor.id, input.reverseOfBatchId || null, input.timestamp
      ]);
      for (const snapshot of snapshots) {
        await client.query(`
          INSERT INTO responsibility_transfer_items (
            id,organization_id,batch_id,item_type,item_id,status,failure_code,
            before_value,after_value,created_at,updated_at
          ) VALUES ($1,$2,$3,$4,$5,'pending','',$6,$7,$8,$8)
        `, [
          `responsibility_item_${crypto.randomUUID()}`, input.organizationId, batchId,
          snapshot.type, snapshot.id,
          JSON.stringify(snapshot.before),
          JSON.stringify({ responsibleUserId: target.id }),
          input.timestamp
        ]);
      }
      let row = (await client.query('SELECT * FROM responsibility_transfer_batches WHERE id=$1', [batchId])).rows[0];
      if (riskLevel === 'normal') row = await applyTransferItems(client, row, input.timestamp);
      await insertAudit(client, {
        organizationId: input.organizationId,
        actorUserId: input.actor.id,
        sessionId: input.sessionId,
        action: 'responsibility_transfer:created',
        resourceType: 'responsibility_transfer',
        resourceId: batchId,
        details: { riskLevel, customerCount, openItemCount, status: row.status },
        timestamp: input.timestamp
      });
      return this.loadTransferBatchWithItems(client, row);
    }, { lifecycleWrite: true });
  }

  async actOnResponsibilityTransfer(input) {
    return this.withTenantTransaction(input.organizationId, async (client) => {
      let row = (await client.query(`
        SELECT * FROM responsibility_transfer_batches
        WHERE organization_id=$1 AND id=$2
        FOR UPDATE
      `, [input.organizationId, input.batchId])).rows[0];
      if (!row) throw codedError('TRANSFER_BATCH_NOT_FOUND', 404);
      if (input.expectedVersion !== undefined && Number(input.expectedVersion) !== Number(row.version)) {
        throw codedError('TRANSFER_VERSION_CONFLICT', 409);
      }
      if (input.action === 'receiver_confirm') {
        if (row.status !== 'pending_receiver') throw codedError('TRANSFER_STATE_INVALID', 409);
        if (input.actor.id !== row.target_user_id) throw codedError('TRANSFER_RECEIVER_REQUIRED', 403);
        row = (await client.query(`
          UPDATE responsibility_transfer_batches
          SET status='pending_review',receiver_confirmed_by=$3,version=version+1,updated_at=$4
          WHERE organization_id=$1 AND id=$2
          RETURNING *
        `, [input.organizationId, input.batchId, input.actor.id, input.timestamp])).rows[0];
      } else if (input.action === 'review') {
        if (row.status !== 'pending_review') throw codedError('TRANSFER_STATE_INVALID', 409);
        if (!input.approved) {
          row = (await client.query(`
            UPDATE responsibility_transfer_batches
            SET status='rejected',reviewed_by=$3,reviewed_at=$4,review_comment=$5,
                version=version+1,updated_at=$4
            WHERE organization_id=$1 AND id=$2
            RETURNING *
          `, [input.organizationId, input.batchId, input.actor.id, input.timestamp, input.comment])).rows[0];
        } else {
          row = (await client.query(`
            UPDATE responsibility_transfer_batches
            SET status='approved',reviewed_by=$3,reviewed_at=$4,review_comment=$5,
                version=version+1,updated_at=$4
            WHERE organization_id=$1 AND id=$2
            RETURNING *
          `, [input.organizationId, input.batchId, input.actor.id, input.timestamp, input.comment])).rows[0];
          row = await applyTransferItems(client, row, input.timestamp);
        }
      } else if (input.action === 'retry') {
        if (row.status !== 'partially_failed') throw codedError('TRANSFER_STATE_INVALID', 409);
        row = await applyTransferItems(client, row, input.timestamp, { retryFailedOnly: true });
      } else {
        throw codedError('TRANSFER_ACTION_INVALID', 400);
      }
      await insertAudit(client, {
        organizationId: input.organizationId,
        actorUserId: input.actor.id,
        sessionId: input.sessionId,
        action: `responsibility_transfer:${input.action}`,
        resourceType: 'responsibility_transfer',
        resourceId: input.batchId,
        details: { status: row.status },
        timestamp: input.timestamp
      });
      return this.loadTransferBatchWithItems(client, row);
    }, { lifecycleWrite: true });
  }

  async listTransfers({ organizationId }) {
    return this.withTenantTransaction(organizationId, async (client) => {
      const result = await client.query(`
        SELECT batch.*,source.display_name AS source_name,target.display_name AS target_name
        FROM responsibility_transfer_batches batch
        JOIN users source ON source.id=batch.source_user_id
        JOIN users target ON target.id=batch.target_user_id
        WHERE batch.organization_id=$1
        ORDER BY batch.created_at DESC
        LIMIT 100
      `, [organizationId]);
      const output = [];
      for (const row of result.rows) output.push(await this.loadTransferBatchWithItems(client, row));
      return output;
    }, { readOnly: true });
  }

  async getOrganizationLifecycle(organizationId, { systemScope = false } = {}) {
    const operation = async (client) => {
      const result = await client.query(`
        SELECT
          organization.id,
          organization.name,
          organization.status,
          lifecycle.lifecycle_state,
          lifecycle.reason,
          lifecycle.delete_after,
          lifecycle.version,
          lifecycle.updated_at,
          (SELECT COUNT(*)::integer FROM enterprises enterprise
            WHERE enterprise.organization_id=organization.id AND enterprise.deleted_at IS NULL) AS customer_count,
          (SELECT COUNT(*)::integer FROM users user_row
            WHERE user_row.organization_id=organization.id AND user_row.deleted_at IS NULL) AS member_count,
          (SELECT COUNT(*)::integer FROM tax_tasks task
            WHERE task.organization_id=organization.id
              AND task.status NOT IN ('done','completed_with_evidence','cancelled')) AS open_task_count,
          EXISTS (
            SELECT 1
            FROM rbac_user_roles assignment
            JOIN rbac_roles role ON role.id=assignment.role_id
            WHERE assignment.organization_id=organization.id AND role.name='system_admin'
          ) AS protected
        FROM organizations organization
        LEFT JOIN organization_lifecycle_requests lifecycle ON lifecycle.organization_id=organization.id
        WHERE organization.id=$1 AND organization.deleted_at IS NULL
      `, [organizationId]);
      const row = result.rows[0];
      if (!row) throw codedError('ORGANIZATION_NOT_FOUND', 404);
      return mapOrganizationLifecycle(row);
    };
    return systemScope ? this.withSystemRead(operation) : this.withTenantTransaction(organizationId, operation, { readOnly: true });
  }

  async transitionOrganization(input) {
    return this.withSystemTransaction(async (client) => {
      const row = (await client.query(`
        SELECT organization.*,lifecycle.lifecycle_state,lifecycle.version AS lifecycle_version,
          EXISTS (
            SELECT 1 FROM rbac_user_roles assignment
            JOIN rbac_roles role ON role.id=assignment.role_id
            WHERE assignment.organization_id=organization.id AND role.name='system_admin'
          ) AS protected
        FROM organizations organization
        LEFT JOIN organization_lifecycle_requests lifecycle ON lifecycle.organization_id=organization.id
        WHERE organization.id=$1 AND organization.deleted_at IS NULL
        FOR UPDATE OF organization
      `, [input.organizationId])).rows[0];
      if (!row) throw codedError('ORGANIZATION_NOT_FOUND', 404);
      if (row.protected && ['freeze', 'request_deletion'].includes(input.action)) {
        throw codedError('PROTECTED_ORGANIZATION_LIFECYCLE', 403);
      }
      const currentState = row.lifecycle_state || (row.status === 'disabled' ? 'disabled' : 'active');
      const currentVersion = Number(row.lifecycle_version || 0);
      if (input.expectedVersion !== undefined && Number(input.expectedVersion) !== currentVersion) {
        throw codedError('ORGANIZATION_LIFECYCLE_VERSION_CONFLICT', 409);
      }
      const transition = organizationTransition(currentState, input.action);
      const deleteAfter = input.action === 'request_deletion'
        ? new Date(new Date(input.timestamp).getTime() + input.retentionMs).toISOString()
        : input.action === 'cancel_deletion' ? null : row.delete_after || null;
      const organizationStatus = transition.to === 'active' ? 'active' : 'disabled';
      await client.query(`
        UPDATE organizations SET status=$2,updated_at=$3 WHERE id=$1
      `, [input.organizationId, organizationStatus, input.timestamp]);
      if (transition.to !== 'active') {
        await client.query(`
          UPDATE sessions SET status='revoked',revoked_at=$2
          WHERE organization_id=$1 AND status='active'
        `, [input.organizationId, input.timestamp]);
      }
      const requestId = row.lifecycle_state ? (await client.query(
        'SELECT id FROM organization_lifecycle_requests WHERE organization_id=$1',
        [input.organizationId]
      )).rows[0].id : `organization_lifecycle_${crypto.randomUUID()}`;
      const nextVersion = currentVersion + 1;
      await client.query(`
        INSERT INTO organization_lifecycle_requests (
          id,organization_id,lifecycle_state,previous_state,reason,requested_by,
          requested_at,delete_after,cancelled_at,completed_at,version,created_at,updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,$10,$7,$7)
        ON CONFLICT (organization_id) DO UPDATE SET
          lifecycle_state=EXCLUDED.lifecycle_state,
          previous_state=EXCLUDED.previous_state,
          reason=EXCLUDED.reason,
          requested_by=EXCLUDED.requested_by,
          requested_at=EXCLUDED.requested_at,
          delete_after=EXCLUDED.delete_after,
          cancelled_at=EXCLUDED.cancelled_at,
          completed_at=NULL,
          version=EXCLUDED.version,
          updated_at=EXCLUDED.updated_at
      `, [
        requestId, input.organizationId, transition.to, currentState, input.reason,
        input.actor.id, input.timestamp, deleteAfter,
        input.action === 'cancel_deletion' ? input.timestamp : null, nextVersion
      ]);
      await client.query(`
        INSERT INTO organization_lifecycle_events (
          id,organization_id,actor_user_id,action,from_state,to_state,reason,details,created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      `, [
        `organization_lifecycle_event_${crypto.randomUUID()}`, input.organizationId,
        input.actor.id, input.action, currentState, transition.to, input.reason,
        JSON.stringify({ deleteAfter }), input.timestamp
      ]);
      return {
        organizationId: input.organizationId,
        state: transition.to,
        deleteAfter,
        version: nextVersion
      };
    }, { lifecycleWrite: true });
  }

  async createExportRequest(input) {
    return this.withTenantTransaction(input.organizationId, async (client) => {
      const id = `data_export_${crypto.randomUUID()}`;
      await client.query(`
        INSERT INTO data_export_requests (
          id,organization_id,requested_by,purpose,scope,status,sensitivity,
          approval_required,version,created_at,updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$9)
      `, [
        id, input.organizationId, input.actor.id, input.purpose,
        JSON.stringify(input.scope), input.approvalRequired ? 'pending_approval' : 'generating',
        input.approvalRequired ? 'high' : 'standard',
        input.approvalRequired ? 1 : 0, input.timestamp
      ]);
      await insertAudit(client, {
        organizationId: input.organizationId,
        actorUserId: input.actor.id,
        sessionId: input.sessionId,
        action: 'data_export:requested',
        resourceType: 'data_export',
        resourceId: id,
        details: { scope: input.scope, approvalRequired: input.approvalRequired },
        timestamp: input.timestamp
      });
      return (await client.query('SELECT * FROM data_export_requests WHERE id=$1', [id])).rows[0];
    }, { lifecycleWrite: true });
  }

  async listExportRequests({ organizationId, systemScope = false }) {
    const operation = async (client) => {
      const result = await client.query(`
        SELECT request.id,request.organization_id,request.requested_by,request.purpose,
          request.scope,request.status,request.sensitivity,request.approval_required,
          request.reviewed_by,request.reviewed_at,request.review_comment,request.failure_code,
          request.expires_at,request.version,request.created_at,request.updated_at,
          artifact.content_sha256,artifact.byte_size,artifact.downloaded_at,artifact.destroyed_at
        FROM data_export_requests request
        LEFT JOIN data_export_artifacts artifact ON artifact.request_id=request.id
        WHERE request.organization_id=$1
        ORDER BY request.created_at DESC
        LIMIT 100
      `, [organizationId]);
      return result.rows.map(mapExportRequest);
    };
    return systemScope ? this.withSystemRead(operation) : this.withTenantTransaction(organizationId, operation, { readOnly: true });
  }

  async reviewExportRequest(input) {
    return this.withTenantTransaction(input.organizationId, async (client) => {
      const row = (await client.query(`
        SELECT * FROM data_export_requests
        WHERE organization_id=$1 AND id=$2
        FOR UPDATE
      `, [input.organizationId, input.requestId])).rows[0];
      if (!row) throw codedError('EXPORT_REQUEST_NOT_FOUND', 404);
      if (row.status !== 'pending_approval') throw codedError('EXPORT_STATE_INVALID', 409);
      const nextStatus = input.approved ? 'generating' : 'cancelled';
      const next = (await client.query(`
        UPDATE data_export_requests
        SET status=$3,reviewed_by=$4,reviewed_at=$5,review_comment=$6,
          version=version+1,updated_at=$5
        WHERE organization_id=$1 AND id=$2
        RETURNING *
      `, [
        input.organizationId, input.requestId, nextStatus, input.actor.id,
        input.timestamp, input.comment
      ])).rows[0];
      await insertAudit(client, {
        organizationId: input.organizationId,
        actorUserId: input.actor.id,
        sessionId: input.sessionId,
        action: input.approved ? 'data_export:approved' : 'data_export:rejected',
        resourceType: 'data_export',
        resourceId: input.requestId,
        details: { status: nextStatus },
        timestamp: input.timestamp
      });
      return next;
    }, { lifecycleWrite: true });
  }

  async buildExportPayload({ organizationId, requestId }) {
    return this.withTenantTransaction(organizationId, async (client) => {
      const request = (await client.query(`
        SELECT * FROM data_export_requests
        WHERE organization_id=$1 AND id=$2
      `, [organizationId, requestId])).rows[0];
      if (!request) throw codedError('EXPORT_REQUEST_NOT_FOUND', 404);
      if (request.status !== 'generating') throw codedError('EXPORT_STATE_INVALID', 409);
      const organization = (await client.query(
        'SELECT id,name,status,created_at,updated_at FROM organizations WHERE id=$1',
        [organizationId]
      )).rows[0];
      const accounts = (await client.query(`
        SELECT u.id,u.username,u.display_name,u.status,p.legacy_role,p.role_label,u.created_at,u.updated_at
        FROM users u
        LEFT JOIN user_profiles p ON p.user_id=u.id AND p.organization_id=u.organization_id
        WHERE u.organization_id=$1 AND u.deleted_at IS NULL
        ORDER BY u.created_at,u.id
      `, [organizationId])).rows;
      const enterprises = (await client.query(`
        SELECT id,name,status,created_at,updated_at
        FROM enterprises
        WHERE organization_id=$1 AND deleted_at IS NULL
        ORDER BY created_at,id
      `, [organizationId])).rows;
      const lifecycle = (await client.query(`
        SELECT user_id,lifecycle_state,reason,delete_after,updated_at
        FROM account_lifecycle_requests
        WHERE organization_id=$1
        ORDER BY updated_at,user_id
      `, [organizationId])).rows;
      return {
        request,
        payload: {
          schemaVersion: 1,
          generatedAt: new Date().toISOString(),
          organization,
          accounts,
          enterprises,
          accountLifecycle: lifecycle,
          excludedData: [
            '正式凭证', '账簿', '财务报表', '申报明细', '客户沟通原文', '附件正文'
          ]
        }
      };
    }, { readOnly: true, lifecycleWrite: true });
  }

  async saveExportArtifact(input) {
    return this.withTenantTransaction(input.organizationId, async (client) => {
      await client.query(`
        INSERT INTO data_export_artifacts (
          id,organization_id,request_id,cipher_text,cipher_iv,cipher_tag,
          content_sha256,byte_size,created_at,expires_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (request_id) DO UPDATE SET
          cipher_text=EXCLUDED.cipher_text,cipher_iv=EXCLUDED.cipher_iv,
          cipher_tag=EXCLUDED.cipher_tag,content_sha256=EXCLUDED.content_sha256,
          byte_size=EXCLUDED.byte_size,created_at=EXCLUDED.created_at,
          expires_at=EXCLUDED.expires_at,destroyed_at=NULL
      `, [
        `data_export_artifact_${crypto.randomUUID()}`, input.organizationId,
        input.requestId, input.cipherText, input.iv, input.tag, input.digest,
        input.byteSize, input.timestamp, input.expiresAt
      ]);
      await client.query(`
        UPDATE data_export_requests
        SET status='ready',expires_at=$3,failure_code='',version=version+1,updated_at=$4
        WHERE organization_id=$1 AND id=$2
      `, [input.organizationId, input.requestId, input.expiresAt, input.timestamp]);
      return (await client.query(`
        SELECT request.*,artifact.content_sha256,artifact.byte_size
        FROM data_export_requests request
        JOIN data_export_artifacts artifact ON artifact.request_id=request.id
        WHERE request.id=$1
      `, [input.requestId])).rows[0];
    }, { lifecycleWrite: true });
  }

  async loadExportArtifact({ organizationId, requestId, timestamp }) {
    return this.withTenantTransaction(organizationId, async (client) => {
      const row = (await client.query(`
        SELECT request.*,artifact.cipher_text,artifact.cipher_iv,artifact.cipher_tag,
          artifact.content_sha256,artifact.byte_size,artifact.expires_at AS artifact_expires_at,
          artifact.destroyed_at
        FROM data_export_requests request
        JOIN data_export_artifacts artifact ON artifact.request_id=request.id
        WHERE request.organization_id=$1 AND request.id=$2
        FOR UPDATE
      `, [organizationId, requestId])).rows[0];
      if (!row) throw codedError('EXPORT_ARTIFACT_NOT_FOUND', 404);
      if (row.status !== 'ready' || row.destroyed_at || new Date(row.artifact_expires_at).getTime() <= new Date(timestamp).getTime()) {
        throw codedError('EXPORT_ARTIFACT_EXPIRED', 410);
      }
      await client.query(`
        UPDATE data_export_artifacts SET downloaded_at=$3
        WHERE organization_id=$1 AND request_id=$2
      `, [organizationId, requestId, timestamp]);
      return row;
    }, { lifecycleWrite: true });
  }

  async runCleanup(input) {
    const due = await this.withSystemRead(async (client) => {
      const accounts = (await client.query(`
        SELECT * FROM account_lifecycle_requests
        WHERE lifecycle_state='pending_deletion'
          AND delete_after IS NOT NULL AND delete_after::timestamptz <= $1::timestamptz
        ORDER BY delete_after,id
        LIMIT $2
      `, [input.timestamp, input.limit])).rows;
      const organizations = (await client.query(`
        SELECT * FROM organization_lifecycle_requests
        WHERE lifecycle_state='pending_deletion'
          AND delete_after IS NOT NULL AND delete_after::timestamptz <= $1::timestamptz
        ORDER BY delete_after,id
        LIMIT $2
      `, [input.timestamp, input.limit])).rows;
      const artifacts = (await client.query(`
        SELECT artifact.*,request.requested_by
        FROM data_export_artifacts artifact
        JOIN data_export_requests request ON request.id=artifact.request_id
        WHERE artifact.destroyed_at IS NULL
          AND artifact.expires_at::timestamptz <= $1::timestamptz
        ORDER BY artifact.expires_at,artifact.id
        LIMIT $2
      `, [input.timestamp, input.limit])).rows;
      return { accounts, organizations, artifacts };
    });

    const results = [];
    for (const request of due.accounts) {
      results.push(await this.cleanupAccount({ ...input, request }));
    }
    for (const request of due.organizations) {
      results.push(await this.cleanupOrganization({ ...input, request }));
    }
    for (const artifact of due.artifacts) {
      results.push(await this.cleanupExportArtifact({ ...input, artifact }));
    }
    return results;
  }

  async getCleanupBacklog({ timestamp }) {
    return this.withSystemRead(async (client) => {
      const row = (await client.query(`
        SELECT
          (
            SELECT COUNT(*) FROM account_lifecycle_requests
            WHERE lifecycle_state='pending_deletion'
              AND delete_after IS NOT NULL
              AND delete_after::timestamptz <= $1::timestamptz
          )::integer AS accounts,
          (
            SELECT COUNT(*) FROM organization_lifecycle_requests
            WHERE lifecycle_state='pending_deletion'
              AND delete_after IS NOT NULL
              AND delete_after::timestamptz <= $1::timestamptz
          )::integer AS organizations,
          (
            SELECT COUNT(*) FROM data_export_artifacts
            WHERE destroyed_at IS NULL
              AND expires_at::timestamptz <= $1::timestamptz
          )::integer AS export_artifacts,
          (
            SELECT COUNT(*) FROM data_cleanup_jobs
            WHERE status='failed'
          )::integer AS failed_jobs
      `, [timestamp])).rows[0];
      const accounts = Number(row.accounts || 0);
      const organizations = Number(row.organizations || 0);
      const exportArtifacts = Number(row.export_artifacts || 0);
      const failedJobs = Number(row.failed_jobs || 0);
      return {
        accounts,
        organizations,
        exportArtifacts,
        failedJobs,
        total: accounts + organizations + exportArtifacts + failedJobs
      };
    });
  }

  async listCleanupJobs({ organizationId, systemScope = false }) {
    const operation = async (client) => {
      const result = await client.query(`
        SELECT * FROM data_cleanup_jobs
        WHERE organization_id=$1
        ORDER BY created_at DESC
        LIMIT 100
      `, [organizationId]);
      return result.rows.map(mapCleanupJob);
    };
    return systemScope ? this.withSystemRead(operation) : this.withTenantTransaction(organizationId, operation, { readOnly: true });
  }

  async retryCleanup(input) {
    return this.withSystemTransaction(async (client) => {
      const row = (await client.query(`
        SELECT * FROM data_cleanup_jobs WHERE id=$1 AND organization_id=$2 FOR UPDATE
      `, [input.jobId, input.organizationId])).rows[0];
      if (!row) throw codedError('CLEANUP_JOB_NOT_FOUND', 404);
      if (row.status !== 'failed') throw codedError('CLEANUP_RETRY_NOT_ALLOWED', 409);
      await client.query(`
        UPDATE data_cleanup_jobs
        SET status='pending',failure_code='',updated_at=$3
        WHERE id=$1 AND organization_id=$2
      `, [input.jobId, input.organizationId, input.timestamp]);
      return mapCleanupJob({ ...row, status: 'pending', failure_code: '', updated_at: input.timestamp });
    }, { lifecycleWrite: true });
  }

  async cleanupAccount({ request, timestamp, passwordHash }) {
    return this.withTenantTransaction(request.organization_id, async (client) => {
      const idempotencyKey = `account:${request.id}`;
      let job = await upsertCleanupJob(client, {
        organizationId: request.organization_id,
        targetType: 'account',
        targetId: request.user_id,
        idempotencyKey,
        timestamp
      });
      const user = (await client.query(`
        SELECT u.id,u.username,u.display_name,u.status,u.deleted_at,p.legacy_role,p.enterprise_id
        FROM users u
        LEFT JOIN user_profiles p ON p.organization_id=u.organization_id AND p.user_id=u.id
        WHERE u.organization_id=$1 AND u.id=$2 FOR UPDATE OF u
      `, [request.organization_id, request.user_id])).rows[0];
      if (!user) return completeCleanupJob(client, job, [], timestamp);
      const anonymousUsername = `deleted_${digestText(`${request.organization_id}:${request.user_id}`).slice(0, 20)}`;
      await client.query(`
        UPDATE users
        SET username=$3,password_hash=$4,display_name='已删除成员',status='disabled',
          deleted_at=COALESCE(deleted_at,$5),updated_at=$5
        WHERE organization_id=$1 AND id=$2
      `, [request.organization_id, request.user_id, anonymousUsername, passwordHash, timestamp]);
      await client.query(`
        UPDATE user_profiles
        SET company='',password_changed_at=$3,
          metadata='{"identityState":"anonymized"}'
        WHERE organization_id=$1 AND user_id=$2
      `, [request.organization_id, request.user_id, timestamp]);
      await client.query(`
        UPDATE sessions SET status='revoked',revoked_at=$3
        WHERE organization_id=$1 AND user_id=$2 AND status='active'
      `, [request.organization_id, request.user_id, timestamp]);
      await client.query('DELETE FROM user_memories WHERE organization_id=$1 AND user_id=$2', [
        request.organization_id, request.user_id
      ]);
      if (user.legacy_role === 'customer' && user.enterprise_id) {
        await client.query(`
          UPDATE enterprises
          SET name='已归档企业-' || substr(md5(id),1,10),
            taxpayer_identifier='archived-' || substr(md5(id),1,20),
            status='disabled',deleted_at=COALESCE(deleted_at,$3),updated_at=$3
          WHERE organization_id=$1 AND id=$2
        `, [request.organization_id, user.enterprise_id, timestamp]);
        await client.query(`
          UPDATE enterprise_profiles
          SET metadata=jsonb_set(COALESCE(NULLIF(metadata,''),'{}')::jsonb,'{identityState}','"archived"'::jsonb,true)::text
          WHERE organization_id=$1 AND enterprise_id=$2
        `, [request.organization_id, user.enterprise_id]);
        const channelRoutesExist = (await client.query(
          "SELECT to_regclass('public.external_channel_routes') AS table_name"
        )).rows[0]?.table_name;
        if (channelRoutesExist) {
          await client.query(`
            UPDATE external_channel_routes
            SET status='archived',version=version+1,updated_at=$3
            WHERE organization_id=$1 AND enterprise_id=$2 AND status <> 'archived'
          `, [request.organization_id, user.enterprise_id, timestamp]);
        }
      }
      await client.query(`
        UPDATE account_lifecycle_requests
        SET lifecycle_state='anonymized',completed_at=$3,version=version+1,updated_at=$3
        WHERE organization_id=$1 AND id=$2
      `, [request.organization_id, request.id, timestamp]);
      const items = [
        ['login_identity', request.user_id, 'completed'],
        ['active_sessions', request.user_id, 'completed'],
        ['personal_preferences', request.user_id, 'completed'],
        ...(user.legacy_role === 'customer' && user.enterprise_id
          ? [['enterprise_identity', user.enterprise_id, 'completed']]
          : []),
        ['formal_accounting', request.user_id, 'skipped'],
        ['audit_history', request.user_id, 'skipped']
      ];
      job = await completeCleanupJob(client, job, items, timestamp);
      return job;
    }, { lifecycleWrite: true });
  }

  async cleanupOrganization({ request, timestamp, passwordHash }) {
    return this.withSystemTransaction(async (client) => {
      const idempotencyKey = `organization:${request.id}`;
      let job = await upsertCleanupJob(client, {
        organizationId: request.organization_id,
        targetType: 'organization',
        targetId: request.organization_id,
        idempotencyKey,
        timestamp
      });
      const users = (await client.query(`
        SELECT u.id
        FROM users u
        WHERE u.organization_id=$1
          AND NOT EXISTS (
            SELECT 1 FROM rbac_user_roles assignment
            JOIN rbac_roles role ON role.id=assignment.role_id
            WHERE assignment.organization_id=u.organization_id
              AND assignment.user_id=u.id AND role.name='system_admin'
          )
      `, [request.organization_id])).rows;
      for (const user of users) {
        const anonymousUsername = `deleted_${digestText(`${request.organization_id}:${user.id}`).slice(0, 20)}`;
        await client.query(`
          UPDATE users
          SET username=$3,password_hash=$4,display_name='已删除成员',status='disabled',
            deleted_at=COALESCE(deleted_at,$5),updated_at=$5
          WHERE organization_id=$1 AND id=$2
        `, [request.organization_id, user.id, anonymousUsername, passwordHash, timestamp]);
        await client.query(`
          UPDATE user_profiles SET company='',password_changed_at=$3,
            metadata='{"identityState":"anonymized"}'
          WHERE organization_id=$1 AND user_id=$2
        `, [request.organization_id, user.id, timestamp]);
      }
      await client.query(`
        UPDATE sessions SET status='revoked',revoked_at=$2
        WHERE organization_id=$1 AND status='active'
      `, [request.organization_id, timestamp]);
      await client.query('DELETE FROM user_memories WHERE organization_id=$1', [request.organization_id]);
      await client.query(`
        UPDATE enterprises
        SET name='已归档企业-' || substr(md5(id),1,10),
          taxpayer_identifier='deleted-' || substr(md5(id),1,20),
          status='disabled',deleted_at=COALESCE(deleted_at,$2),updated_at=$2
        WHERE organization_id=$1
      `, [request.organization_id, timestamp]);
      await client.query(`
        UPDATE organizations
        SET name='已删除机构-' || substr(md5(id),1,10),
          status='disabled',deleted_at=COALESCE(deleted_at,$2),updated_at=$2
        WHERE id=$1
      `, [request.organization_id, timestamp]);
      await client.query(`
        UPDATE organization_lifecycle_requests
        SET lifecycle_state='deleted',completed_at=$2,version=version+1,updated_at=$2
        WHERE organization_id=$1
      `, [request.organization_id, timestamp]);
      const items = [
        ['organization_identity', request.organization_id, 'completed'],
        ['member_identities', request.organization_id, 'completed'],
        ['active_sessions', request.organization_id, 'completed'],
        ['formal_accounting', request.organization_id, 'skipped'],
        ['approval_history', request.organization_id, 'skipped'],
        ['audit_history', request.organization_id, 'skipped']
      ];
      job = await completeCleanupJob(client, job, items, timestamp);
      return job;
    }, { lifecycleWrite: true });
  }

  async cleanupExportArtifact({ artifact, timestamp }) {
    return this.withTenantTransaction(artifact.organization_id, async (client) => {
      let job = await upsertCleanupJob(client, {
        organizationId: artifact.organization_id,
        targetType: 'export_artifact',
        targetId: artifact.id,
        idempotencyKey: `export_artifact:${artifact.id}`,
        timestamp
      });
      await client.query(`
        UPDATE data_export_artifacts
        SET cipher_text='',cipher_iv='',cipher_tag='',destroyed_at=$3
        WHERE organization_id=$1 AND id=$2 AND destroyed_at IS NULL
      `, [artifact.organization_id, artifact.id, timestamp]);
      await client.query(`
        UPDATE data_export_requests SET status='expired',version=version+1,updated_at=$3
        WHERE organization_id=$1 AND id=$2
      `, [artifact.organization_id, artifact.request_id, timestamp]);
      job = await completeCleanupJob(client, job, [
        ['encrypted_export_artifact', artifact.id, 'completed']
      ], timestamp);
      return job;
    }, { lifecycleWrite: true });
  }

  async loadTransferBatchWithItems(client, row) {
    const items = (await client.query(`
      SELECT * FROM responsibility_transfer_items
      WHERE organization_id=$1 AND batch_id=$2
      ORDER BY created_at,id
    `, [row.organization_id, row.id])).rows;
    return mapTransferBatch(row, items);
  }

  async withTenantTransaction(organizationId, operation, { readOnly = false, lifecycleWrite = false } = {}) {
    const client = await this.pool.connect();
    try {
      await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [organizationId]);
      if (lifecycleWrite) await client.query("SELECT set_config('app.lifecycle_operation','allowed',true)");
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw normalizeLifecycleError(error);
    } finally {
      client.release();
    }
  }

  async withSystemRead(operation) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SELECT set_config('app.system_scope','platform',true)");
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw normalizeLifecycleError(error);
    } finally {
      client.release();
    }
  }

  async withSystemTransaction(operation, { lifecycleWrite = false } = {}) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.system_scope','platform',true)");
      if (lifecycleWrite) await client.query("SELECT set_config('app.lifecycle_operation','allowed',true)");
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw normalizeLifecycleError(error);
    } finally {
      client.release();
    }
  }
}

async function lockAccount(client, organizationId, userId) {
  const row = (await client.query(`
    SELECT u.*,p.legacy_role,p.enterprise_id,ARRAY(
      SELECT role.name FROM rbac_user_roles assignment
      JOIN rbac_roles role ON role.id=assignment.role_id
      WHERE assignment.organization_id=u.organization_id AND assignment.user_id=u.id
    ) AS roles
    FROM users u
    LEFT JOIN user_profiles p ON p.organization_id=u.organization_id AND p.user_id=u.id
    WHERE u.organization_id=$1 AND u.id=$2 AND u.deleted_at IS NULL
    FOR UPDATE OF u
  `, [organizationId, userId])).rows[0];
  return row ? { ...row, roles: arrayValue(row.roles) } : null;
}

async function currentAccountLifecycle(client, target) {
  const row = (await client.query(`
    SELECT * FROM account_lifecycle_requests
    WHERE organization_id=$1 AND user_id=$2
    FOR UPDATE
  `, [target.organization_id, target.id])).rows[0];
  return {
    id: row?.id || null,
    state: row?.lifecycle_state || (target.status === 'disabled' ? 'disabled' : 'active'),
    deleteAfter: row?.delete_after || null,
    version: Number(row?.version || 0)
  };
}

async function accountImpact(client, organizationId, userId) {
  const row = (await client.query(`
    SELECT
      (SELECT COUNT(*) FROM enterprise_profiles profile
        WHERE profile.organization_id=$1 AND profile.metadata::jsonb ->> 'responsibleUserId'=$2)::integer AS customers,
      (SELECT COUNT(*) FROM ticket_profiles ticket
        WHERE ticket.organization_id=$1 AND ticket.assigned_to=$2
          AND COALESCE(ticket.metadata::jsonb ->> 'status','') NOT IN ('closed','cancelled'))::integer AS tickets,
      (SELECT COUNT(*) FROM business_cases business_case
        WHERE business_case.organization_id=$1 AND business_case.current_owner_user_id=$2
          AND business_case.status <> ALL($3::text[]))::integer AS business_cases
  `, [organizationId, userId, CASE_TERMINAL_STATES])).rows[0];
  const impact = {
    customers: Number(row.customers || 0),
    tickets: Number(row.tickets || 0),
    businessCases: Number(row.business_cases || 0)
  };
  return { ...impact, total: impact.customers + impact.tickets + impact.businessCases };
}

function accountTransition(state, action) {
  const transitions = {
    active: { disable: 'disabled', request_deletion: 'pending_deletion' },
    disabled: { restore: 'active', request_deletion: 'pending_deletion' },
    pending_deletion: { cancel_deletion: 'active' }
  };
  const to = transitions[state]?.[action];
  if (!to) throw codedError('ACCOUNT_LIFECYCLE_TRANSITION_INVALID', 409);
  return { to };
}

function organizationTransition(state, action) {
  const transitions = {
    active: { disable: 'disabled', freeze: 'frozen' },
    disabled: { restore: 'active', freeze: 'frozen' },
    frozen: { restore: 'active', request_deletion: 'pending_deletion' },
    pending_deletion: { cancel_deletion: 'active' }
  };
  const to = transitions[state]?.[action];
  if (!to) throw codedError('ORGANIZATION_LIFECYCLE_TRANSITION_INVALID', 409);
  return { to };
}

async function responsibilitySnapshots(client, organizationId, sourceUserId) {
  const enterprises = (await client.query(`
    SELECT profile.enterprise_id AS id,profile.metadata
    FROM enterprise_profiles profile
    WHERE profile.organization_id=$1
      AND profile.metadata::jsonb ->> 'responsibleUserId'=$2
  `, [organizationId, sourceUserId])).rows.map((row) => ({
    type: 'enterprise', id: row.id, before: parseObject(row.metadata), highRisk: false
  }));
  const tickets = (await client.query(`
    SELECT ticket.ticket_id AS id,ticket.version,ticket.metadata
    FROM ticket_profiles ticket
    WHERE ticket.organization_id=$1 AND ticket.assigned_to=$2
      AND COALESCE(ticket.metadata::jsonb ->> 'status','') NOT IN ('closed','cancelled')
  `, [organizationId, sourceUserId])).rows.map((row) => ({
    type: 'ticket', id: row.id,
    before: { assignedTo: sourceUserId, version: Number(row.version), metadata: parseObject(row.metadata) },
    highRisk: false
  }));
  const cases = (await client.query(`
    SELECT id,status,current_owner_user_id
    FROM business_cases
    WHERE organization_id=$1 AND current_owner_user_id=$2
      AND status <> ALL($3::text[])
  `, [organizationId, sourceUserId, CASE_TERMINAL_STATES])).rows.map((row) => ({
    type: 'business_case', id: row.id,
    before: { currentOwnerUserId: sourceUserId, status: row.status },
    highRisk: ['reviewing', 'authorized', 'manual_executing', 'provider_executing', 'receipt_reviewing'].includes(row.status)
  }));
  return [...enterprises, ...tickets, ...cases];
}

async function applyTransferItems(client, batch, timestamp, { retryFailedOnly = false } = {}) {
  const items = (await client.query(`
    SELECT * FROM responsibility_transfer_items
    WHERE organization_id=$1 AND batch_id=$2
      AND status = ANY($3::text[])
    ORDER BY created_at,id
  `, [
    batch.organization_id, batch.id,
    retryFailedOnly ? ['failed'] : ['pending', 'failed']
  ])).rows;
  let completed = 0;
  let failed = 0;
  for (const item of items) {
    let result;
    await client.query('SAVEPOINT responsibility_transfer_item');
    try {
      if (item.item_type === 'enterprise') {
        result = await client.query(`
          UPDATE enterprise_profiles
          SET metadata=jsonb_set(metadata::jsonb,'{responsibleUserId}',to_jsonb($4::text),true)::text
          WHERE organization_id=$1 AND enterprise_id=$2
            AND metadata::jsonb ->> 'responsibleUserId'=$3
        `, [batch.organization_id, item.item_id, batch.source_user_id, batch.target_user_id]);
      } else if (item.item_type === 'ticket') {
        result = await client.query(`
          UPDATE ticket_profiles
          SET assigned_to=$4,version=version+1
          WHERE organization_id=$1 AND ticket_id=$2 AND assigned_to=$3
        `, [batch.organization_id, item.item_id, batch.source_user_id, batch.target_user_id]);
      } else if (item.item_type === 'business_case') {
        result = await client.query(`
          UPDATE business_cases
          SET current_owner_user_id=$4,updated_at=$5
          WHERE organization_id=$1 AND id=$2 AND current_owner_user_id=$3
        `, [batch.organization_id, item.item_id, batch.source_user_id, batch.target_user_id, timestamp]);
      } else {
        result = { rowCount: 0 };
      }
      if (result.rowCount === 1) {
        completed += 1;
        await client.query(`
          UPDATE responsibility_transfer_items
          SET status='applied',failure_code='',updated_at=$3
          WHERE organization_id=$1 AND id=$2
        `, [batch.organization_id, item.id, timestamp]);
      } else {
        failed += 1;
        await client.query(`
          UPDATE responsibility_transfer_items
          SET status='failed',failure_code='CURRENT_RESPONSIBILITY_CHANGED',updated_at=$3
          WHERE organization_id=$1 AND id=$2
        `, [batch.organization_id, item.id, timestamp]);
      }
      await client.query('RELEASE SAVEPOINT responsibility_transfer_item');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT responsibility_transfer_item');
      failed += 1;
      await client.query(`
        UPDATE responsibility_transfer_items
        SET status='failed',failure_code='TRANSFER_ITEM_WRITE_FAILED',updated_at=$3
        WHERE organization_id=$1 AND id=$2
      `, [batch.organization_id, item.id, timestamp]);
      await client.query('RELEASE SAVEPOINT responsibility_transfer_item');
    }
  }
  const remaining = Number((await client.query(`
    SELECT COUNT(*) AS count FROM responsibility_transfer_items
    WHERE organization_id=$1 AND batch_id=$2 AND status IN ('pending','failed')
  `, [batch.organization_id, batch.id])).rows[0].count || 0);
  const status = remaining ? 'partially_failed' : 'applied';
  return (await client.query(`
    UPDATE responsibility_transfer_batches
    SET status=$3,applied_at=CASE WHEN $3='applied' THEN $4 ELSE applied_at END,
      version=version+1,updated_at=$4
    WHERE organization_id=$1 AND id=$2
    RETURNING *
  `, [batch.organization_id, batch.id, status, timestamp])).rows[0];
}

async function insertAccountLifecycleEvent(client, event) {
  await client.query(`
    INSERT INTO account_lifecycle_events (
      id,organization_id,user_id,actor_user_id,action,from_state,to_state,reason,details,created_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
  `, [
    `account_lifecycle_event_${crypto.randomUUID()}`, event.organizationId,
    event.userId, event.actorUserId, event.action, event.fromState, event.toState,
    event.reason, JSON.stringify(event.details || {}), event.timestamp
  ]);
}

async function insertAudit(client, input) {
  await client.query(`
    INSERT INTO audit_logs (
      id,organization_id,actor_user_id,session_id,action,resource_type,
      resource_id,result,details,created_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,'success',$8,$9)
  `, [
    `audit_${crypto.randomUUID()}`, input.organizationId, input.actorUserId,
    input.sessionId || null, input.action, input.resourceType, input.resourceId,
    JSON.stringify(input.details || {}), input.timestamp
  ]);
}

async function upsertCleanupJob(client, input) {
  const result = await client.query(`
    INSERT INTO data_cleanup_jobs (
      id,organization_id,target_type,target_id,idempotency_key,status,
      attempt_count,started_at,created_at,updated_at
    ) VALUES ($1,$2,$3,$4,$5,'running',1,$6,$6,$6)
    ON CONFLICT (idempotency_key) DO UPDATE SET
      status='running',attempt_count=data_cleanup_jobs.attempt_count+1,
      failure_code='',started_at=EXCLUDED.started_at,updated_at=EXCLUDED.updated_at
    RETURNING *
  `, [
    `data_cleanup_job_${crypto.randomUUID()}`, input.organizationId, input.targetType,
    input.targetId, input.idempotencyKey, input.timestamp
  ]);
  return result.rows[0];
}

async function completeCleanupJob(client, job, items, timestamp) {
  await client.query('DELETE FROM data_cleanup_items WHERE organization_id=$1 AND job_id=$2', [
    job.organization_id, job.id
  ]);
  for (const [itemType, itemId, status] of items) {
    await client.query(`
      INSERT INTO data_cleanup_items (
        id,organization_id,job_id,item_type,item_id,status,detail_code,created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,'',$7)
    `, [
      `data_cleanup_item_${crypto.randomUUID()}`, job.organization_id, job.id,
      itemType, itemId, status, timestamp
    ]);
  }
  const completed = items.filter((item) => item[2] !== 'failed').length;
  const failed = items.filter((item) => item[2] === 'failed').length;
  const digest = digestText(JSON.stringify({
    jobId: job.id,
    targetType: job.target_type,
    targetId: job.target_id,
    completed,
    failed,
    itemTypes: items.map((item) => item[0]).sort()
  }));
  const result = await client.query(`
    UPDATE data_cleanup_jobs
    SET status=$3,item_total=$4,item_completed=$5,item_failed=$6,
      evidence_digest=$7,failure_code=$8,completed_at=$9,updated_at=$9
    WHERE organization_id=$1 AND id=$2
    RETURNING *
  `, [
    job.organization_id, job.id, failed ? 'failed' : 'completed',
    items.length, completed, failed, digest, failed ? 'CLEANUP_ITEM_FAILED' : '', timestamp
  ]);
  return mapCleanupJob(result.rows[0]);
}

function mapLifecycleAccount(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    username: row.username,
    name: row.name,
    status: row.status,
    role: row.role,
    roleLabel: row.role_label,
    enterpriseId: row.enterprise_id || undefined,
    roles: arrayValue(row.roles),
    lifecycle: {
      state: row.lifecycle_state,
      reason: row.lifecycle_reason || '',
      deleteAfter: row.delete_after || null,
      version: Number(row.lifecycle_version || 0)
    },
    responsibilities: {
      customers: Number(row.customer_count || 0),
      tickets: Number(row.ticket_count || 0),
      businessCases: Number(row.business_case_count || 0),
      pendingApprovals: Number(row.pending_approval_count || 0)
    },
    updatedAt: row.updated_at
  };
}

function mapTransferBatch(row, items) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    sourceUserId: row.source_user_id,
    sourceName: row.source_name,
    targetUserId: row.target_user_id,
    targetName: row.target_name,
    status: row.status,
    riskLevel: row.risk_level,
    customerCount: Number(row.customer_count || 0),
    openItemCount: Number(row.open_item_count || 0),
    riskReasons: parseArray(row.risk_reasons),
    reason: row.reason,
    initiatedBy: row.initiated_by,
    receiverConfirmedBy: row.receiver_confirmed_by,
    reviewedBy: row.reviewed_by,
    reviewComment: row.review_comment,
    version: Number(row.version || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    items: items.map((item) => ({
      id: item.id,
      type: item.item_type,
      itemId: item.item_id,
      status: item.status,
      failureCode: item.failure_code
    }))
  };
}

function mapOrganizationLifecycle(row) {
  return {
    organizationId: row.id,
    name: row.name,
    state: row.lifecycle_state || (row.status === 'disabled' ? 'disabled' : 'active'),
    reason: row.reason || '',
    deleteAfter: row.delete_after || null,
    version: Number(row.version || 0),
    protected: Boolean(row.protected),
    impact: {
      customers: Number(row.customer_count || 0),
      members: Number(row.member_count || 0),
      openTasks: Number(row.open_task_count || 0)
    },
    updatedAt: row.updated_at
  };
}

function mapExportRequest(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    requestedBy: row.requested_by,
    purpose: row.purpose,
    scope: parseArray(row.scope),
    status: row.status,
    sensitivity: row.sensitivity,
    approvalRequired: Boolean(row.approval_required),
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    reviewComment: row.review_comment,
    failureCode: row.failure_code,
    expiresAt: row.expires_at,
    contentSha256: row.content_sha256,
    byteSize: Number(row.byte_size || 0),
    downloadedAt: row.downloaded_at,
    destroyedAt: row.destroyed_at,
    version: Number(row.version || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapCleanupJob(row) {
  return {
    id: row.id,
    organizationId: row.organization_id,
    targetType: row.target_type,
    targetId: row.target_id,
    status: row.status,
    attemptCount: Number(row.attempt_count || 0),
    itemTotal: Number(row.item_total || 0),
    itemCompleted: Number(row.item_completed || 0),
    itemFailed: Number(row.item_failed || 0),
    evidenceDigest: row.evidence_digest,
    failureCode: row.failure_code,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function parseObject(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseArray(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function arrayValue(value) {
  return Array.isArray(value) ? value : [];
}

function digestText(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function normalizeLifecycleError(error) {
  if (String(error?.message || '').includes('ORGANIZATION_WRITE_FROZEN')) {
    return codedError('ORGANIZATION_WRITE_FROZEN', 423);
  }
  return error;
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
