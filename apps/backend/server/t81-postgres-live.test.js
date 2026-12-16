import test from 'node:test';
import assert from 'node:assert/strict';
import {
  reserveRootTaskCredit,
  transitionRootTaskCredit,
  validateCreditStoreInvariants
} from './billing/credits.js';
import { persistUnknownRootCredit } from './billing/postgres-credit-recovery.js';
import {
  applyPostgresMigrations
} from './db/postgres-schema.js';
import {
  createPostgresPool,
  getPostgresConfig,
  hasPostgresConnectionConfig
} from './db/postgres.js';
import { PostgresPlatformRepository } from './repositories/postgres-platform-repository.js';
import { PostgresTaskOsRepository } from './repositories/postgres-task-os-repository.js';
import { PostgresConsultationService } from './consultation/postgres-service.js';
import { PostgresAttachmentService } from './attachments/postgres-service.js';

test('T81 real postgres serializes competing reservations without overspend', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }

  const pool = await createPostgresPool(process.env);
  const ids = liveIds();
  try {
    await applyPostgresMigrations(pool);
    await seedOneCreditTenant(pool, ids);
    const repository = new PostgresPlatformRepository(pool);
    const [beforeA, beforeB] = await Promise.all([
      repository.loadTenantCredits(ids.organizationId),
      repository.loadTenantCredits(ids.organizationId)
    ]);
    const afterA = structuredClone(beforeA);
    const afterB = structuredClone(beforeB);
    reserveRootTaskCredit(afterA, creditContext(ids, ids.userA), {
      rootTaskId: `${ids.prefix}_root_a`,
      enterpriseId: ids.enterpriseId,
      idempotencyKey: `${ids.prefix}:request:a`,
      taskCreatedAt: ids.now,
      now: ids.now
    });
    reserveRootTaskCredit(afterB, creditContext(ids, ids.userB), {
      rootTaskId: `${ids.prefix}_root_b`,
      enterpriseId: ids.enterpriseId,
      idempotencyKey: `${ids.prefix}:request:b`,
      taskCreatedAt: ids.now,
      now: ids.now
    });
    validateCreditStoreInvariants(afterA);
    validateCreditStoreInvariants(afterB);

    const settled = await Promise.allSettled([
      repository.persistTenantCredits(beforeA, afterA),
      repository.persistTenantCredits(beforeB, afterB)
    ]);
    assert.equal(settled.filter((item) => item.status === 'fulfilled').length, 1);
    const rejection = settled.find((item) => item.status === 'rejected');
    assert.equal(rejection?.reason?.code, 'STORE_VERSION_CONFLICT');

    const facts = await pool.query(`
      SELECT
        batch.remaining_credits,
        batch.reserved_credits,
        (SELECT COUNT(*)::integer FROM tenant_credit_reservations reservation
          WHERE reservation.organization_id=$1) AS reservation_count,
        (SELECT COUNT(*)::integer FROM tenant_credit_ledger ledger
          WHERE ledger.organization_id=$1 AND ledger.action='reserved') AS reserved_ledger_count
      FROM tenant_credit_batches batch
      WHERE batch.organization_id=$1 AND batch.id=$2
    `, [ids.organizationId, ids.batchId]);
    assert.deepEqual(facts.rows, [{
      remaining_credits: 1,
      reserved_credits: 1,
      reservation_count: 1,
      reserved_ledger_count: 1
    }]);
  } finally {
    await cleanupLiveTenant(pool, ids);
    await pool.end();
  }
});

test('T81 real postgres atomically recovers a sanitized task, cost and unknown credit after final persistence failure', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }

  const pool = await createPostgresPool(process.env);
  const ids = liveIds();
  const rootTaskId = `${ids.prefix}_recovery_root`;
  const idempotencyKey = `${ids.prefix}:recovery-root`;
  const eventId = `${rootTaskId}_event`;
  const providerCostId = `${rootTaskId}_provider_cost`;
  const customerSecret = 'customer-payload-must-not-reach-postgres-recovery';
  try {
    await applyPostgresMigrations(pool);
    await seedOneCreditTenant(pool, ids);
    const platformRepository = new PostgresPlatformRepository(pool);
    const taskRepository = new PostgresTaskOsRepository(pool);
    const creditState = await platformRepository.loadTenantCredits(ids.organizationId);
    const session = {
      ...liveConsultationSession(ids),
      customerUserId: ids.userA
    };
    await pool.query(`
      INSERT INTO conversations (
        id,organization_id,enterprise_id,created_by,status,created_at,updated_at
      ) VALUES ($1,$2,$3,$4,'active',$5,$5)
    `, [session.id, ids.organizationId, ids.enterpriseId, ids.userA, ids.now]);
    await pool.query(`
      INSERT INTO conversation_profiles (
        conversation_id,organization_id,enterprise_id,customer_user_id,
        customer_snapshot,current_intent,workflow_state,metadata
      ) VALUES ($1,$2,$3,$4,'{}','idle','','{}')
    `, [session.id, ids.organizationId, ids.enterpriseId, ids.userA]);
    const beforeReservation = liveConsultationStore(ids, session, creditState);
    const durableReservedBaseline = structuredClone(beforeReservation);
    const context = {
      ...creditContext(ids, ids.userA),
      enterpriseId: ids.enterpriseId
    };
    const credit = reserveRootTaskCredit(durableReservedBaseline, context, {
      rootTaskId,
      enterpriseId: ids.enterpriseId,
      idempotencyKey,
      taskCreatedAt: ids.now,
      now: ids.now
    });
    await taskRepository.persistPreOrchestrationCreditReservation(
      beforeReservation,
      durableReservedBaseline
    );

    const attemptedStore = structuredClone(durableReservedBaseline);
    attemptedStore.sessions[0].messages.push({ role: 'user', content: customerSecret });
    attemptedStore.businessObjects.push({
      id: `${ids.prefix}_unrelated_business_object`,
      payload: { customerSecret }
    });
    attemptedStore.taxTasks.push({
      ...liveSyntheticTask(context, { rootTaskId, idempotencyKey, taskCreatedAt: ids.now }),
      summary: customerSecret,
      sourceMessage: customerSecret,
      payload: { customerSecret }
    });
    attemptedStore.taxTasks.push({
      ...liveSyntheticTask(context, {
        rootTaskId: `${ids.prefix}_unrelated_task`,
        idempotencyKey: `${ids.prefix}:unrelated-task`,
        taskCreatedAt: ids.now
      }),
      summary: customerSecret
    });
    attemptedStore.taxTaskEvents.push({
      id: eventId,
      taxTaskId: rootTaskId,
      organizationId: ids.organizationId,
      enterpriseId: ids.enterpriseId,
      actorUserId: ids.userA,
      action: 'created',
      before: { customerSecret },
      after: { status: 'created', customerSecret },
      createdAt: ids.now
    });
    attemptedStore.taxTaskEvents.push({
      id: `${ids.prefix}_unrelated_event`,
      taxTaskId: `${ids.prefix}_unrelated_task`,
      organizationId: ids.organizationId,
      enterpriseId: ids.enterpriseId,
      actorUserId: ids.userA,
      action: 'created',
      before: null,
      after: { status: 'created' },
      createdAt: ids.now
    });
    attemptedStore.externalProviderCostRecords.push({
      id: providerCostId,
      organizationId: ids.organizationId,
      enterpriseId: ids.enterpriseId,
      taskId: rootTaskId,
      provider: 'local-fake-provider',
      capability: 'intent_classification',
      outcome: 'succeeded',
      units: 1,
      costMicros: 7,
      fallbackResult: '',
      createdBy: ids.userA,
      createdAt: ids.now,
      prompt: customerSecret
    });
    attemptedStore.externalProviderCostRecords.push({
      id: `${ids.prefix}_unrelated_provider_cost`,
      organizationId: ids.organizationId,
      enterpriseId: ids.enterpriseId,
      taskId: `${ids.prefix}_unrelated_task`,
      provider: 'local-fake-provider',
      capability: 'intent_classification',
      outcome: 'succeeded',
      units: 1,
      costMicros: 99,
      fallbackResult: '',
      createdBy: ids.userA,
      createdAt: ids.now
    });

    await persistUnknownRootCredit({
      repository: taskRepository,
      persistedBaseline: durableReservedBaseline,
      attemptedStore,
      context,
      preparedRoot: {
        rootTaskId,
        idempotencyKey,
        taskCreatedAt: ids.now,
        credit: {
          billingApplied: true,
          reservation: credit.reservation
        }
      },
      reason: 'live_postgres_final_persist_failed'
    });

    const taskFacts = await pool.query(`
      SELECT id,summary,source_message,task_state_json,configuration_snapshot_json,
             t80_workflow_state_json
      FROM tax_tasks
      WHERE organization_id=$1
      ORDER BY id
    `, [ids.organizationId]);
    assert.equal(taskFacts.rows.length, 1);
    assert.deepEqual(taskFacts.rows[0], {
      id: rootTaskId,
      summary: '任务创建后的最终持久化失败，等待人工核对。',
      source_message: '',
      task_state_json: '{}',
      configuration_snapshot_json: '{}',
      t80_workflow_state_json: '{}'
    });
    const eventFacts = await pool.query(`
      SELECT id,tax_task_id,before_value,after_value
      FROM tax_task_events
      WHERE organization_id=$1
      ORDER BY id
    `, [ids.organizationId]);
    assert.deepEqual(eventFacts.rows, [{
      id: eventId,
      tax_task_id: rootTaskId,
      before_value: null,
      after_value: '{"status":"created"}'
    }]);
    const costFacts = await pool.query(`
      SELECT id,task_id,provider,capability,outcome,units,cost_micros
      FROM external_provider_cost_records
      WHERE organization_id=$1
      ORDER BY id
    `, [ids.organizationId]);
    assert.deepEqual(costFacts.rows, [{
      id: providerCostId,
      task_id: rootTaskId,
      provider: 'local-fake-provider',
      capability: 'intent_classification',
      outcome: 'succeeded',
      units: 1,
      cost_micros: 7
    }]);
    const creditFacts = await pool.query(`
      SELECT reservation.status,reservation.linked_task_id,
             batch.remaining_credits,batch.reserved_credits,
             (SELECT array_agg(action ORDER BY created_at,id)
                FROM tenant_credit_ledger
                WHERE organization_id=$1 AND reservation_id=reservation.id) AS ledger_actions,
             (SELECT array_agg(action ORDER BY created_at,id)
                FROM audit_logs
                WHERE organization_id=$1 AND resource_id=$2
                  AND action LIKE 't81.credits.%') AS audit_actions
      FROM tenant_credit_reservations reservation
      JOIN tenant_credit_batches batch
        ON batch.organization_id=reservation.organization_id
       AND batch.id=$3
      WHERE reservation.organization_id=$1 AND reservation.root_task_id=$2
    `, [ids.organizationId, rootTaskId, ids.batchId]);
    assert.deepEqual(creditFacts.rows, [{
      status: 'unknown',
      linked_task_id: rootTaskId,
      remaining_credits: 1,
      reserved_credits: 1,
      ledger_actions: ['reserved', 'unknown'],
      audit_actions: ['t81.credits.reserved', 't81.credits.unknown']
    }]);
    assert.equal(JSON.stringify({
      taskFacts: taskFacts.rows,
      eventFacts: eventFacts.rows,
      costFacts: costFacts.rows,
      creditFacts: creditFacts.rows
    }).includes(customerSecret), false);
  } finally {
    await cleanupLiveTenant(pool, ids);
    await pool.end();
  }
});

test('T81 real postgres consultation persists a reservation before provider work and blocks the concurrent loser', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }

  // Keep the service clock inside the fixed credit period used by this fixture.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-08-02T00:00:00.000Z') });
  const pool = await createPostgresPool(process.env);
  const ids = liveIds();
  let providerCalls = 0;
  try {
    await applyPostgresMigrations(pool);
    await seedOneCreditTenant(pool, ids);
    const platformRepository = new PostgresPlatformRepository(pool);
    const taskRepository = new PostgresTaskOsRepository(pool);
    const session = liveConsultationSession(ids);
    const repository = {
      async loadConsultationStore() {
        const creditState = await platformRepository.loadTenantCredits(ids.organizationId);
        return liveConsultationStore(ids, session, creditState);
      },
      async loadPlatformGlobalKnowledge() { return []; },
      persistPreOrchestrationCreditReservation:
        taskRepository.persistPreOrchestrationCreditReservation.bind(taskRepository),
      async persistOrchestration(before, after) {
        const task = (after.taxTasks || []).find((item) => (
          !(before.taxTasks || []).some((prior) => prior.id === item.id)
        ));
        assert.ok(task);
        await insertLiveSyntheticTask(pool, task);
        await taskRepository.persistPreOrchestrationCreditReservation(before, after);
      }
    };
    const buildService = (actorUserId) => new PostgresConsultationService(
      { async load() { throw new Error('aggregate bootstrap must not be used'); } },
      repository,
      {
        async authenticate() {
          return {
            actor: liveConsultationActor(ids, actorUserId),
            session: { id: `${ids.prefix}_auth_${actorUserId}`, authenticationLevel: 'full' }
          };
        }
      },
      () => { throw new Error('fallback must not be used'); },
      () => { throw new Error('session creation must not be used'); },
      async (store, context, _message, _fallback, options) => {
        providerCalls += 1;
        const task = liveSyntheticTask(context, options.preparedRoot);
        await new Promise((resolve) => setTimeout(resolve, 40));
        store.taxTasks.unshift(task);
        transitionRootTaskCredit(store, context, {
          rootTaskId: task.id,
          toStatus: 'consumed',
          linkedTaskId: task.id,
          reason: 'live_postgres_consultation_created',
          now: task.createdAt
        });
        store.externalProviderCostRecords.push({
          id: `${task.id}_provider_cost`,
          organizationId: task.organizationId,
          enterpriseId: task.enterpriseId,
          taskId: task.id,
          provider: 'local-fake-provider',
          capability: 'intent_classification',
          outcome: 'success',
          units: 1,
          costMicros: 7,
          fallbackResult: '',
          createdBy: context.actorUserId,
          createdAt: task.createdAt
        });
        return { ok: true, intent: 'consultation', response: '本地并发验收', task };
      }
    );

    const settled = await Promise.allSettled([
      buildService(ids.userA).run('token-a', {
        sessionId: session.id,
        message: '并发虚构咨询甲'
      }),
      buildService(ids.userB).run('token-b', {
        sessionId: session.id,
        message: '并发虚构咨询乙'
      })
    ]);

    assert.equal(settled.filter((item) => item.status === 'fulfilled').length, 1);
    assert.equal(
      settled.some((item) => item.status === 'rejected' && [
        'STORE_VERSION_CONFLICT',
        'T81_ROOT_TASK_IN_PROGRESS'
      ].includes(item.reason?.code)),
      true
    );
    assert.equal(providerCalls, 1);
    const facts = await pool.query(`
      SELECT
        (SELECT COUNT(*)::integer FROM tax_tasks WHERE organization_id=$1) AS task_count,
        (SELECT COUNT(*)::integer FROM tenant_credit_reservations
          WHERE organization_id=$1 AND status='consumed') AS consumed_reservation_count,
        (SELECT COUNT(*)::integer FROM tenant_credit_ledger
          WHERE organization_id=$1 AND action='reserved') AS reserved_ledger_count,
        (SELECT COUNT(*)::integer FROM tenant_credit_ledger
          WHERE organization_id=$1 AND action='consumed') AS consumed_ledger_count,
        (SELECT COUNT(*)::integer FROM external_provider_cost_records
          WHERE organization_id=$1) AS provider_cost_count,
        (SELECT remaining_credits FROM tenant_credit_batches
          WHERE organization_id=$1 AND id=$2) AS remaining_credits,
        (SELECT reserved_credits FROM tenant_credit_batches
          WHERE organization_id=$1 AND id=$2) AS reserved_credits
    `, [ids.organizationId, ids.batchId]);
    assert.deepEqual(facts.rows, [{
      task_count: 1,
      consumed_reservation_count: 1,
      reserved_ledger_count: 1,
      consumed_ledger_count: 1,
      provider_cost_count: 1,
      remaining_credits: 0,
      reserved_credits: 0
    }]);
  } finally {
    await cleanupLiveTenant(pool, ids);
    await pool.end();
  }
});

test('T81 real postgres attachment upload reserves before DeepSeek and OCR so one credit admits one winner', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }

  // Keep the service clock inside the fixed credit period used by this fixture.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-08-02T00:00:00.000Z') });
  const pool = await createPostgresPool(process.env);
  const ids = liveIds();
  const session = {
    ...liveConsultationSession(ids),
    customerUserId: ids.userA
  };
  let deepSeekCalls = 0;
  let ocrCalls = 0;
  try {
    await applyPostgresMigrations(pool);
    await seedOneCreditTenant(pool, ids);
    await pool.query(`
      INSERT INTO conversations (
        id,organization_id,enterprise_id,created_by,status,created_at,updated_at
      ) VALUES ($1,$2,$3,$4,'active',$5,$5)
    `, [session.id, ids.organizationId, ids.enterpriseId, ids.userA, ids.now]);
    const platformRepository = new PostgresPlatformRepository(pool);
    const taskRepository = new PostgresTaskOsRepository(pool);
    const repository = {
      async loadConsultationStore() {
        const creditState = await platformRepository.loadTenantCredits(ids.organizationId);
        return liveAttachmentStore(ids, session, creditState);
      },
      persistPreOrchestrationCreditReservation:
        taskRepository.persistPreOrchestrationCreditReservation.bind(taskRepository),
      persistOrchestration:
        taskRepository.persistOrchestration.bind(taskRepository)
    };
    const buildService = () => new PostgresAttachmentService({
      bootstrapRepository: {
        async load() { throw new Error('aggregate bootstrap must not be used'); }
      },
      taskRepository: repository,
      authService: {
        async authenticate() {
          return {
            actor: liveAttachmentActor(ids),
            session: { id: `${ids.prefix}_auth`, authenticationLevel: 'full' }
          };
        }
      },
      deriveAttachmentId() { return `${ids.prefix}_attachment`; },
      inspectFile() {
        return {
          name: 'receipt.jpg',
          mimeType: 'image/jpeg',
          size: 12,
          contentSha256: 'a'.repeat(64)
        };
      },
      async saveFile() {
        return {
          id: `${ids.prefix}_attachment`,
          name: 'receipt.jpg',
          mimeType: 'image/jpeg',
          size: 12,
          contentSha256: 'a'.repeat(64),
          storageKey: `${ids.organizationId}/${ids.enterpriseId}/${ids.prefix}_attachment.jpg`,
          ocrStatus: 'reserved',
          createdAt: ids.now
        };
      },
      async deleteFile() {},
      async readFile() { return { buffer: Buffer.from('local-live-fixture') }; },
      async orchestrate(store, context, _message, _fallback, options) {
        deepSeekCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        const task = {
          ...liveSyntheticTask(context, options.preparedRoot),
          type: 'bookkeeping',
          title: '本地虚构附件并发任务'
        };
        store.taxTasks.push(task);
        store.externalProviderCostRecords.push({
          id: `${task.id}_deepseek_cost`,
          organizationId: task.organizationId,
          enterpriseId: task.enterpriseId,
          taskId: task.id,
          provider: 'local-fake-deepseek',
          capability: 'intent_classification',
          outcome: 'success',
          units: 1,
          costMicros: 7,
          fallbackResult: '',
          createdBy: context.actorUserId,
          createdAt: task.createdAt
        });
        transitionRootTaskCredit(store, context, {
          rootTaskId: task.id,
          toStatus: 'consumed',
          linkedTaskId: task.id,
          reason: 'live_postgres_attachment_created',
          now: task.createdAt
        });
        return { ok: true, intent: 'bookkeeping', response: '本地附件并发验收', task };
      },
      processBookkeeping(store, context, input) {
        ocrCalls += 1;
        const taskId = input.taskId;
        store.externalProviderCostRecords.push({
          id: `${taskId}_ocr_cost`,
          organizationId: context.organizationId,
          enterpriseId: context.enterpriseId,
          taskId,
          provider: 'local-fake-ocr',
          capability: 'ocr',
          outcome: 'success',
          units: 1,
          costMicros: 11,
          fallbackResult: '',
          createdBy: context.actorUserId,
          createdAt: ids.now
        });
        return {
          document: { id: `${taskId}_document` },
          ocrResult: { status: 'succeeded' },
          voucherDraft: { id: `${taskId}_voucher` }
        };
      },
      fallbackHandler() { throw new Error('fallback must not be used'); },
      ensureSession() { throw new Error('session creation must not be used'); },
      environment: {}
    });
    const input = {
      sessionId: session.id,
      idempotencyKey: `${ids.prefix}:attachment-upload`,
      name: 'receipt.jpg',
      mimeType: 'image/jpeg',
      contentBase64: 'local-live-fixture'
    };

    const settled = await Promise.allSettled([
      buildService().upload('token-a', input),
      buildService().upload('token-b', input)
    ]);

    assert.equal(settled.filter((item) => item.status === 'fulfilled').length, 1);
    assert.equal(
      settled.some((item) => item.status === 'rejected' && [
        'STORE_VERSION_CONFLICT',
        'T81_ROOT_TASK_IN_PROGRESS'
      ].includes(item.reason?.code)),
      true
    );
    assert.equal(deepSeekCalls, 1);
    assert.equal(ocrCalls, 1);
    const facts = await pool.query(`
      SELECT
        (SELECT COUNT(*)::integer FROM tax_tasks WHERE organization_id=$1) AS task_count,
        (SELECT COUNT(*)::integer FROM chat_attachments WHERE organization_id=$1) AS attachment_count,
        (SELECT COUNT(*)::integer FROM tenant_credit_reservations
          WHERE organization_id=$1 AND status='consumed') AS consumed_reservation_count,
        (SELECT COUNT(*)::integer FROM tenant_credit_ledger
          WHERE organization_id=$1 AND action='reserved') AS reserved_ledger_count,
        (SELECT COUNT(*)::integer FROM tenant_credit_ledger
          WHERE organization_id=$1 AND action='consumed') AS consumed_ledger_count,
        (SELECT COUNT(*)::integer FROM external_provider_cost_records
          WHERE organization_id=$1) AS provider_cost_count,
        (SELECT remaining_credits FROM tenant_credit_batches
          WHERE organization_id=$1 AND id=$2) AS remaining_credits,
        (SELECT reserved_credits FROM tenant_credit_batches
          WHERE organization_id=$1 AND id=$2) AS reserved_credits
    `, [ids.organizationId, ids.batchId]);
    assert.deepEqual(facts.rows, [{
      task_count: 1,
      attachment_count: 1,
      consumed_reservation_count: 1,
      reserved_ledger_count: 1,
      consumed_ledger_count: 1,
      provider_cost_count: 2,
      remaining_credits: 0,
      reserved_credits: 0
    }]);
  } finally {
    await cleanupLiveTenant(pool, ids);
    await pool.end();
  }
});

function liveIds() {
  const prefix = `t81_live_${process.pid}_${Date.now()}`;
  return {
    prefix,
    organizationId: `${prefix}_org`,
    enterpriseId: `${prefix}_ent`,
    userA: `${prefix}_user_a`,
    userB: `${prefix}_user_b`,
    planId: `${prefix}_plan`,
    bindingId: `${prefix}_binding`,
    periodId: `${prefix}_period`,
    batchId: `${prefix}_batch`,
    startsAt: '2026-08-01T00:00:00.000Z',
    endsAt: '2026-09-01T00:00:00.000Z',
    now: '2026-08-02T00:00:00.000Z'
  };
}

async function seedOneCreditTenant(pool, ids) {
  await pool.query(
    'INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)',
    [ids.organizationId, 'T81 本地虚构机构', 'active', ids.startsAt]
  );
  await pool.query(
    'INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)',
    [ids.enterpriseId, ids.organizationId, 'T81 本地虚构企业', `${ids.prefix}_tax`, 'active', ids.startsAt]
  );
  for (const [userId, username] of [[ids.userA, `${ids.prefix}_a`], [ids.userB, `${ids.prefix}_b`]]) {
    await pool.query(
      'INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)',
      [userId, ids.organizationId, username, 'local-test-hash', username, 'active', ids.startsAt]
    );
  }
  await pool.query(`
    INSERT INTO platform_plans (
      id,name,target,enabled_agent_ids,workflow_ids,knowledge_collection_ids,
      customer_limit,monthly_price_cents,
      ai_call_quota_monthly,cycle_credits,cycle_rollover,staff_limit,
      enterprise_limit,currency,billing_cycle,status,created_by,updated_by,
      created_at,updated_at
    ) VALUES (
      $1,$2,'organization','["customer-agent","bookkeeping-agent"]',
      '["customer_acceptance_handover","bookkeeping_review_posting"]','["platform-common-knowledge-v1"]',
      0,0,0,1,0,5,100,'CNY','monthly','active','local-test','local-test',$3,$3
    )
  `, [ids.planId, 'T81 一积分并发套餐', ids.startsAt]);
  await pool.query(`
    INSERT INTO tenant_plan_bindings (
      id,organization_id,plan_id,status,started_at,billing_status,
      billing_effective_at,billing_anchor_at,billing_time_zone,
      created_at,updated_at,updated_by
    ) VALUES ($1,$2,$3,'active',$4,'active',$4,$4,'Asia/Shanghai',$4,$4,$5)
  `, [ids.bindingId, ids.organizationId, ids.planId, ids.startsAt, ids.userA]);
  await pool.query(`
    INSERT INTO tenant_credit_periods (
      id,organization_id,plan_id,period_index,anchor_day,starts_at,ends_at,
      status,created_at,updated_at
    ) VALUES ($1,$2,$3,0,1,$4,$5,'active',$4,$4)
  `, [ids.periodId, ids.organizationId, ids.planId, ids.startsAt, ids.endsAt]);
  await pool.query(`
    INSERT INTO tenant_credit_batches (
      id,organization_id,period_id,source,idempotency_key,granted_credits,
      remaining_credits,reserved_credits,effective_at,expires_at,reason,
      created_by,created_at,updated_at
    ) VALUES ($1,$2,$3,'cycle',$4,1,1,0,$5,$6,'live_concurrency_seed','system',$5,$5)
  `, [ids.batchId, ids.organizationId, ids.periodId, `${ids.prefix}:cycle`, ids.startsAt, ids.endsAt]);
}

function creditContext(ids, actorUserId) {
  return {
    actorUserId,
    organizationId: ids.organizationId,
    roles: ['finance_operator'],
    allowedEnterpriseIds: [ids.enterpriseId]
  };
}

async function cleanupLiveTenant(pool, ids) {
  await pool.query('DELETE FROM chat_attachments WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM external_provider_cost_records WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM tenant_credit_ledger WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM tenant_credit_reservations WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM tax_task_events WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM tax_tasks WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM tenant_credit_batches WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM tenant_credit_periods WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM tenant_plan_bindings WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM audit_logs WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM conversation_profiles WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM conversations WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM users WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM enterprises WHERE organization_id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM organizations WHERE id=$1', [ids.organizationId]);
  await pool.query('DELETE FROM platform_plans WHERE id=$1', [ids.planId]);
}

function liveConsultationSession(ids) {
  return {
    id: `${ids.prefix}_conversation`,
    organizationId: ids.organizationId,
    tenantId: ids.organizationId,
    enterpriseId: ids.enterpriseId,
    customerUserId: null,
    messages: [],
    createdAt: ids.now,
    updatedAt: ids.now
  };
}

function liveConsultationActor(ids, userId) {
  return {
    id: userId,
    organizationId: ids.organizationId,
    tenantId: ids.organizationId,
    role: 'operator',
    roles: ['finance_operator'],
    permissions: ['conversation.write'],
    status: 'active'
  };
}

function liveAttachmentActor(ids) {
  return {
    id: ids.userA,
    organizationId: ids.organizationId,
    tenantId: ids.organizationId,
    enterpriseId: ids.enterpriseId,
    role: 'customer',
    roles: ['enterprise_user'],
    permissions: [
      'conversation.read',
      'conversation.write',
      'bookkeeping.create',
      'bookkeeping.ocr_run'
    ],
    status: 'active',
    mustChangePassword: false
  };
}

function liveAttachmentStore(ids, session, creditState) {
  const store = liveConsultationStore(ids, session, creditState);
  store.users = [{ ...liveAttachmentActor(ids) }];
  store.userEnterpriseAccess = [{
    organizationId: ids.organizationId,
    enterpriseId: ids.enterpriseId,
    userId: ids.userA
  }];
  store.chatAttachments = [];
  return store;
}

function liveConsultationStore(ids, session, creditState) {
  return {
    ...creditState,
    orchestrationActorId: null,
    organizations: [{ id: ids.organizationId, status: 'active' }],
    enterprises: [{
      id: ids.enterpriseId,
      organizationId: ids.organizationId,
      status: 'active',
      onboardingStatus: 'CONFIRMED'
    }],
    users: [
      { ...liveConsultationActor(ids, ids.userA), role: 'finance_operator' },
      { ...liveConsultationActor(ids, ids.userB), role: 'finance_operator' }
    ],
    userEnterpriseAccess: [ids.userA, ids.userB].map((userId) => ({
      organizationId: ids.organizationId,
      enterpriseId: ids.enterpriseId,
      userId
    })),
    sessions: [structuredClone(session)],
    taxTasks: [],
    taxTaskEvents: [],
    taskQueueJobs: [],
    businessObjects: [],
    businessObjectEvents: [],
    businessCases: [],
    businessCaseEvents: [],
    businessInsights: [],
    businessAlerts: [],
    efficiencyEvents: [],
    externalProviderCostRecords: creditState.externalProviderCostRecords || [],
    auditLogs: [],
    settings: {},
    knowledgeBase: [],
    knowledgeSources: [],
    knowledgeSourceVersions: [],
    tickets: [],
    ticketEvents: [],
    invoices: [],
    toolCalls: [],
    calculationAttempts: [],
    qualityReports: [],
    pendingKnowledge: [],
    memoryEvents: [],
    userMemories: {},
    bookkeepingDocuments: [],
    bookkeepingOcrResults: [],
    voucherDrafts: [],
    voucherDraftEvents: []
  };
}

function liveSyntheticTask(context, preparedRoot) {
  return {
    id: preparedRoot.rootTaskId,
    organizationId: context.organizationId,
    enterpriseId: context.enterpriseId,
    type: 'consultation',
    title: '本地虚构并发咨询',
    summary: '仅用于真实 PostgreSQL 并发验收。',
    status: 'created',
    statusLabel: '已登记',
    source: 't81_live_postgres_test',
    sourceMessage: 'redacted-local-fixture',
    createdBy: context.actorUserId,
    reviewedBy: null,
    reviewedAt: null,
    idempotencyKey: preparedRoot.idempotencyKey,
    version: 1,
    stateModelVersion: 'legacy',
    createdAt: preparedRoot.taskCreatedAt,
    updatedAt: preparedRoot.taskCreatedAt
  };
}

async function insertLiveSyntheticTask(pool, task) {
  await pool.query(`
    INSERT INTO tax_tasks (
      id,organization_id,enterprise_id,type,title,summary,status,status_label,
      source,source_message,created_by,reviewed_by,reviewed_at,idempotency_key,
      version,created_at,updated_at,state_model_version,task_state_json,
      state_projection_status,configuration_snapshot_json,t80_workflow_state_json
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
      '{}','legacy_unverified','{}','{}'
    )
  `, [
    task.id, task.organizationId, task.enterpriseId, task.type, task.title,
    task.summary, task.status, task.statusLabel, task.source, task.sourceMessage,
    task.createdBy, task.reviewedBy, task.reviewedAt, task.idempotencyKey,
    task.version, task.createdAt, task.updatedAt, task.stateModelVersion
  ]);
}
