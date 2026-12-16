import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { PostgresOrgOperationsRepository } from './repositories/postgres-org-operations-repository.js';
import {
  actOnEnterpriseServiceException,
  assignEnterpriseServiceOwner,
  transitionEnterpriseCustomerLifecycle,
  updateEnterpriseServiceProfile
} from './org-operations/service.js';

test('V2 P1 customer, period and exception facts persist and reload through real PostgreSQL', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const ids = {
    organizationId: `org_v2_p1_${suffix}`,
    enterpriseId: `enterprise_v2_p1_${suffix}`,
    adminId: `admin_v2_p1_${suffix}`,
    operatorId: `operator_v2_p1_${suffix}`
  };
  const timestamp = new Date().toISOString();
  const pool = await createPostgresPool(process.env);
  const repository = new PostgresOrgOperationsRepository(pool);
  const adminContext = {
    organizationId: ids.organizationId,
    actorUserId: ids.adminId,
    sessionId: `session_${suffix}`,
    roles: ['organization_admin'],
    permissions: ['user.manage', 'execution.manage'],
    allowedEnterpriseIds: [ids.enterpriseId]
  };
  const operatorContext = {
    organizationId: ids.organizationId,
    actorUserId: ids.operatorId,
    sessionId: `session_operator_${suffix}`,
    roles: ['finance_operator'],
    permissions: ['execution.manage'],
    allowedEnterpriseIds: [ids.enterpriseId]
  };

  try {
    await applyPostgresMigrations(pool);
    await pool.query(
      'INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$4)',
      [ids.organizationId, 'V2 P1 合成机构', 'active', timestamp]
    );
    await pool.query(
      'INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)',
      [ids.enterpriseId, ids.organizationId, 'V2 P1 合成企业', `SYNTHETIC-${suffix}`, 'active', timestamp]
    );
    await pool.query(
      'INSERT INTO enterprise_profiles (enterprise_id,organization_id,metadata) VALUES ($1,$2,$3)',
      [ids.enterpriseId, ids.organizationId, JSON.stringify({ operationVersion: 1 })]
    );
    for (const [id, username, name] of [
      [ids.adminId, `admin_${suffix}`, '合成管理员'],
      [ids.operatorId, `operator_${suffix}`, '合成经办人']
    ]) {
      await pool.query(
        'INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)',
        [id, ids.organizationId, username, 'synthetic-not-a-login-secret', name, 'active', timestamp]
      );
    }

    let store = await repository.loadEnterpriseMutationStore(ids.organizationId, ids.enterpriseId);
    let result = assignEnterpriseServiceOwner(store, adminContext, {
      enterpriseId: ids.enterpriseId,
      responsibleUserId: ids.operatorId,
      collaboratorUserIds: [],
      effectiveAt: timestamp,
      reason: 'V2 P1 合成验证分配',
      version: 1
    });
    await persist(repository, result, store, ids.organizationId, 1);

    store = await repository.loadEnterpriseMutationStore(ids.organizationId, ids.enterpriseId);
    result = updateEnterpriseServiceProfile(store, adminContext, {
      enterpriseId: ids.enterpriseId,
      version: 2,
      servicePeriod: { period: '2026-07', startAt: '2026-07-01', endAt: '2026-07-31' },
      serviceCadence: 'quarterly',
      planStatus: 'collecting_materials',
      filingRequired: true,
      materialChecklist: [
        { code: 'bank', label: '银行流水', status: 'pending_verification' }
      ]
    });
    await persist(repository, result, store, ids.organizationId, 2);

    for (const nextStage of ['accepted', 'profile_ready', 'handover_pending']) {
      store = await repository.loadEnterpriseMutationStore(ids.organizationId, ids.enterpriseId);
      result = transitionEnterpriseCustomerLifecycle(store, adminContext, {
        enterpriseId: ids.enterpriseId,
        version: result.enterprise.operationVersion,
        nextStage,
        reason: `V2 P1 合成验证进入${nextStage}`,
        ...(nextStage === 'handover_pending' ? {
          handoverChecklist: [
            { code: 'contract', label: '服务合同', status: 'verified', evidenceRefs: ['synthetic_contract'] }
          ]
        } : {})
      });
      await persist(repository, result, store, ids.organizationId, result.enterprise.operationVersion - 1);
    }

    store = await repository.loadEnterpriseMutationStore(ids.organizationId, ids.enterpriseId);
    result = transitionEnterpriseCustomerLifecycle(store, adminContext, {
      enterpriseId: ids.enterpriseId,
      version: result.enterprise.operationVersion,
      nextStage: 'service_ready',
      reason: 'V2 P1 合成验证完成交接',
      contractConfirmed: true,
      feeConfirmed: true,
      taxProfileConfirmed: true,
      authorizationConfirmed: true,
      responsibleUserConfirmed: true
    });
    await persist(repository, result, store, ids.organizationId, result.enterprise.operationVersion - 1);

    store = await repository.loadEnterpriseMutationStore(ids.organizationId, ids.enterpriseId);
    result = actOnEnterpriseServiceException(store, operatorContext, {
      enterpriseId: ids.enterpriseId,
      version: result.enterprise.operationVersion,
      action: 'create',
      sourceType: 'material',
      sourceId: 'bank',
      title: '合成资料核对异常',
      severity: 'high',
      evidenceRefs: ['synthetic_bank'],
      reason: 'V2 P1 合成验证异常创建'
    });
    await persist(repository, result, store, ids.organizationId, result.enterprise.operationVersion - 1);

    const reloaded = await repository.loadEnterpriseMutationStore(ids.organizationId, ids.enterpriseId);
    const enterprise = reloaded.enterprises[0];
    assert.equal(enterprise.serviceCadence, 'quarterly');
    assert.equal(enterprise.planStatus, 'collecting_materials');
    assert.equal(enterprise.filingRequired, true);
    assert.equal(enterprise.customerLifecycle.stage, 'service_ready');
    assert.equal(enterprise.customerLifecycle.history.length, 4);
    assert.equal(enterprise.serviceExceptions.length, 1);
    assert.equal(enterprise.serviceExceptions[0].evidenceRefs[0], 'synthetic_bank');
    assert.equal(enterprise.operationVersion, 8);
  } finally {
    await pool.query('DELETE FROM audit_logs WHERE organization_id=$1', [ids.organizationId]).catch(() => {});
    await pool.query('DELETE FROM user_enterprise_access WHERE organization_id=$1', [ids.organizationId]).catch(() => {});
    await pool.query('DELETE FROM enterprise_profiles WHERE organization_id=$1', [ids.organizationId]).catch(() => {});
    await pool.query('DELETE FROM users WHERE organization_id=$1', [ids.organizationId]).catch(() => {});
    await pool.query('DELETE FROM enterprises WHERE organization_id=$1', [ids.organizationId]).catch(() => {});
    await pool.query('DELETE FROM organizations WHERE id=$1', [ids.organizationId]).catch(() => {});
    await pool.end();
  }
});

async function persist(repository, result, store, organizationId, expectedVersion) {
  await repository.persistEnterpriseMutation({
    organizationId,
    enterprise: result.enterprise,
    expectedVersion,
    accessRows: store.userEnterpriseAccess,
    previousAccessUserIds: store.userEnterpriseAccess.map((row) => row.userId),
    auditRows: store.auditLogs
  });
}
