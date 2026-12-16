import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { PostgresLifecycleRepository } from './repositories/postgres-lifecycle-repository.js';
import { PostgresLifecycleService } from './lifecycle/postgres-service.js';
import { hashPassword } from './security/credentials.js';
import { buildSecurityMetadata, CURRENT_PASSWORD_POLICY_VERSION } from './security/password-policy.js';

test('P1-P3 lifecycle closes account transfer, organization freeze, export and cleanup on PostgreSQL', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const pool = await createPostgresPool(process.env);
  try {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await applyPostgresMigrations(pool);
    await seedLifecycleFixture(pool);

    const repository = new PostgresLifecycleRepository(pool);
    const actors = lifecycleActors();
    const service = new PostgresLifecycleService(repository, {
      async authenticate(token) {
        const actor = actors[token];
        return actor ? { actor, session: { id: `session_${actor.id}`, authenticationLevel: 'full' } } : null;
      }
    }, {
      environment: {
        TOKEN_SECRET: 'lifecycle-test-token-secret-at-least-thirty-two',
        OBJECT_STORAGE_PROVIDER: 'disabled'
      }
    });

    const listed = await service.listAccounts('owner');
    assert.deepEqual(listed.accounts.map((account) => account.id).sort(), [
      'user_customer_a', 'user_operator_a', 'user_operator_b', 'user_reviewer_a'
    ]);
    assert.equal(listed.accounts.find((account) => account.id === 'user_operator_a').responsibilities.customers, 1);

    const transferred = await service.createResponsibilityTransfer('owner', {
      sourceUserId: 'user_operator_a',
      targetUserId: 'user_operator_b',
      reason: '原会计离岗，转移当前客户',
      idempotencyKey: 'transfer-normal-1'
    });
    assert.equal(transferred.transfer.riskLevel, 'normal');
    assert.equal(transferred.transfer.status, 'applied');
    const repeated = await service.createResponsibilityTransfer('owner', {
      sourceUserId: 'user_operator_a',
      targetUserId: 'user_operator_b',
      reason: '重复请求不应二次执行',
      idempotencyKey: 'transfer-normal-1'
    });
    assert.equal(repeated.transfer.id, transferred.transfer.id);
    const assigned = await pool.query(
      "SELECT metadata::jsonb ->> 'responsibleUserId' AS owner FROM enterprise_profiles WHERE enterprise_id='enterprise_a'"
    );
    assert.equal(assigned.rows[0].owner, 'user_operator_b');

    await assert.rejects(
      () => service.transitionAccount('owner', {
        userId: 'user_operator_b',
        action: 'request_deletion',
        reason: '仍有当前责任'
      }),
      (error) => error.code === 'ACCOUNT_RESPONSIBILITIES_REMAIN' && error.impact.total > 0
    );

    const reverse = await service.createResponsibilityTransfer('owner', {
      sourceUserId: 'user_operator_b',
      targetUserId: 'user_operator_a',
      reason: '反向转移验证',
      idempotencyKey: 'transfer-reverse-1',
      reverseOfBatchId: transferred.transfer.id
    });
    assert.equal(reverse.transfer.status, 'applied');

    await systemUpdate(pool, `
      UPDATE business_cases
      SET current_owner_user_id='user_operator_a',status='reviewing'
      WHERE id='business_case_a'
    `);
    const high = await service.createResponsibilityTransfer('owner', {
      sourceUserId: 'user_operator_a',
      targetUserId: 'user_operator_b',
      reason: '含审核中事项，按高风险转移',
      idempotencyKey: 'transfer-high-1'
    });
    assert.equal(high.transfer.riskLevel, 'high');
    assert.equal(high.transfer.status, 'pending_receiver');
    const receiverConfirmed = await service.actOnResponsibilityTransfer('operator_b', {
      batchId: high.transfer.id,
      action: 'receiver_confirm',
      version: high.transfer.version
    });
    assert.equal(receiverConfirmed.transfer.status, 'pending_review');
    const reviewed = await service.actOnResponsibilityTransfer('owner', {
      batchId: high.transfer.id,
      action: 'review',
      approved: true,
      comment: '单人机构负责人已核对接收范围、未结事项与权限',
      version: receiverConfirmed.transfer.version
    });
    assert.equal(reviewed.transfer.status, 'applied');

    const disabled = await service.transitionAccount('owner', {
      userId: 'user_customer_a',
      action: 'disable',
      reason: '暂停客户登录'
    });
    assert.equal(disabled.accountLifecycle.state, 'disabled');
    const restored = await service.transitionAccount('owner', {
      userId: 'user_customer_a',
      action: 'restore',
      reason: '恢复客户登录',
      version: disabled.accountLifecycle.version
    });
    assert.equal(restored.accountLifecycle.state, 'active');
    const pendingDeletion = await service.transitionAccount('owner', {
      userId: 'user_customer_a',
      action: 'request_deletion',
      reason: '客户账号已停止使用',
      version: restored.accountLifecycle.version
    });
    assert.equal(pendingDeletion.accountLifecycle.state, 'pending_deletion');
    assert.equal(
      new Date(pendingDeletion.accountLifecycle.deleteAfter).getTime() - Date.now() > 6 * 24 * 60 * 60 * 1000,
      true
    );
    const cancelled = await service.transitionAccount('owner', {
      userId: 'user_customer_a',
      action: 'cancel_deletion',
      reason: '7 天窗口内恢复',
      version: pendingDeletion.accountLifecycle.version
    });
    assert.equal(cancelled.accountLifecycle.state, 'active');

    const organization = await service.getOrganizationLifecycle('platform', { organizationId: 'org_b' });
    assert.equal(organization.organizationLifecycle.state, 'active');
    const frozen = await service.transitionOrganization('platform', {
      organizationId: 'org_b',
      action: 'freeze',
      reason: '离线演练冻结机构',
      version: organization.organizationLifecycle.version
    });
    assert.equal(frozen.organizationLifecycle.state, 'frozen');
    await assert.rejects(
      () => tenantInsert(pool, 'org_b'),
      (error) => String(error.message).includes('ORGANIZATION_WRITE_FROZEN')
    );

    const exportRequest = await service.requestDataExport('owner_b', {
      purpose: '机构冻结期间导出账号和客户清单',
      scope: ['accounts', 'enterprises', 'account_lifecycle']
    });
    assert.equal(exportRequest.exportRequest.status, 'ready');
    const exportList = await service.listDataExports('owner_b');
    assert.equal(exportList.exports[0].contentSha256.length, 64);
    const platformExportList = await service.listDataExports('platform', { organizationId: 'org_b' });
    assert.equal('contentSha256' in platformExportList.exports[0], false);
    const download = await service.downloadDataExport('owner_b', { requestId: exportRequest.exportRequest.id });
    const exported = JSON.parse(Buffer.from(download.contentBase64, 'base64').toString('utf8'));
    assert.equal(exported.organization.id, 'org_b');
    assert.deepEqual(exported.excludedData.includes('正式凭证'), true);
    await assert.rejects(
      () => service.requestDataExport('owner_b', {
        purpose: '尝试导出敏感附件',
        scope: ['attachments']
      }),
      { code: 'SENSITIVE_EXPORT_STORAGE_NOT_AVAILABLE' }
    );

    const orgPending = await service.transitionOrganization('platform', {
      organizationId: 'org_b',
      action: 'request_deletion',
      reason: '冻结盘点与导出已经完成',
      version: frozen.organizationLifecycle.version
    });
    assert.equal(orgPending.organizationLifecycle.state, 'pending_deletion');
    const orgRestored = await service.transitionOrganization('platform', {
      organizationId: 'org_b',
      action: 'cancel_deletion',
      reason: '恢复窗口内撤销删除',
      version: orgPending.organizationLifecycle.version
    });
    assert.equal(orgRestored.organizationLifecycle.state, 'active');

    const finalPending = await service.transitionAccount('owner', {
      userId: 'user_customer_a',
      action: 'request_deletion',
      reason: '执行到期清理',
      version: cancelled.accountLifecycle.version
    });
    await systemUpdate(pool, `
      UPDATE account_lifecycle_requests
      SET delete_after='2020-01-01T00:00:00.000Z'
      WHERE organization_id='org_a' AND user_id='user_customer_a'
    `);
    const firstCleanup = await service.runCleanup('platform', { at: '2026-07-24T00:00:00.000Z' });
    assert.equal(firstCleanup.summary.failed, 0);
    assert.equal(firstCleanup.summary.processed >= 1, true);
    const anonymized = await pool.query(`
      SELECT username,display_name,status,deleted_at
      FROM users WHERE id='user_customer_a'
    `);
    assert.match(anonymized.rows[0].username, /^deleted_/);
    assert.equal(anonymized.rows[0].display_name, '已删除成员');
    assert.equal(anonymized.rows[0].status, 'disabled');
    assert.ok(anonymized.rows[0].deleted_at);
    const formalFacts = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM business_cases WHERE id='business_case_a')::integer AS business_cases,
        (SELECT COUNT(*) FROM audit_logs WHERE organization_id='org_a')::integer AS audits
    `);
    assert.equal(formalFacts.rows[0].business_cases, 1);
    assert.equal(formalFacts.rows[0].audits > 0, true);
    const secondCleanup = await service.runCleanup('platform', { at: '2026-07-24T00:00:00.000Z' });
    assert.equal(secondCleanup.summary.failed, 0);
    assert.equal(secondCleanup.summary.processed, 0);
    assert.equal(secondCleanup.summary.backlog.total, 0);
    assert.equal(secondCleanup.summary.alertRequired, false);
    const jobs = await service.listCleanupJobs('platform', { organizationId: 'org_a' });
    const accountJob = jobs.jobs.find((job) => job.targetType === 'account');
    assert.equal(accountJob.status, 'completed');
    assert.equal(accountJob.attemptCount, 1);
    assert.equal(accountJob.evidenceDigest.length, 64);
    assert.equal(finalPending.accountLifecycle.state, 'pending_deletion');
  } finally {
    await pool.end();
  }
});

test('lifecycle migration preserves formal Accounting schema and forces RLS on new tables', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }
  const pool = await createPostgresPool(process.env);
  try {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE');
    await pool.query('CREATE SCHEMA public');
    await applyPostgresMigrations(pool);
    const result = await pool.query(`
      SELECT relname,relrowsecurity,relforcerowsecurity
      FROM pg_class
      WHERE relname IN (
        'account_lifecycle_requests','responsibility_transfer_batches',
        'organization_lifecycle_requests','data_export_requests','data_cleanup_jobs'
      )
      ORDER BY relname
    `);
    assert.equal(result.rows.length, 5);
    assert.equal(result.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity), true);
    const accounting = await pool.query(`
      SELECT column_name,data_type
      FROM information_schema.columns
      WHERE table_name='voucher_drafts'
      ORDER BY ordinal_position
    `);
    assert.equal(accounting.rows.length > 0, true);
  } finally {
    await pool.end();
  }
});

async function seedLifecycleFixture(pool) {
  const timestamp = '2026-07-23T00:00:00.000Z';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope','migration',true)");
    for (const [id, name] of [['org_a', '甲机构'], ['org_b', '乙机构']]) {
      await client.query(
        "INSERT INTO organizations (id,name,status,created_at,updated_at) VALUES ($1,$2,'active',$3,$3)",
        [id, name, timestamp]
      );
    }
    for (const [id, organizationId, name] of [
      ['enterprise_a', 'org_a', '甲企业'],
      ['enterprise_b', 'org_b', '乙企业']
    ]) {
      await client.query(`
        INSERT INTO enterprises (
          id,organization_id,name,taxpayer_identifier,status,created_at,updated_at
        ) VALUES ($1,$2,$3,$4,'active',$5,$5)
      `, [id, organizationId, name, `${id}_taxpayer`, timestamp]);
      await client.query(`
        INSERT INTO enterprise_profiles (enterprise_id,organization_id,metadata)
        VALUES ($1,$2,'{}')
      `, [id, organizationId]);
    }
    await seedUser(client, {
      id: 'user_owner_a', organizationId: 'org_a', username: 'owner_a', name: '甲机构主管理员',
      roles: ['organization_owner', 'organization_admin', 'reviewer'], role: 'admin'
    }, timestamp);
    await seedUser(client, {
      id: 'user_operator_a', organizationId: 'org_a', username: 'operator_a', name: '会计甲',
      roles: ['finance_operator', 'reviewer'], role: 'service'
    }, timestamp);
    await seedUser(client, {
      id: 'user_operator_b', organizationId: 'org_a', username: 'operator_b', name: '会计乙',
      roles: ['finance_operator', 'reviewer'], role: 'service'
    }, timestamp);
    await seedUser(client, {
      id: 'user_reviewer_a', organizationId: 'org_a', username: 'reviewer_a', name: '独立复核人',
      roles: ['reviewer'], role: 'service'
    }, timestamp);
    await seedUser(client, {
      id: 'user_customer_a', organizationId: 'org_a', username: 'customer_a', name: '客户甲',
      roles: ['enterprise_user'], role: 'customer', enterpriseId: 'enterprise_a'
    }, timestamp);
    await seedUser(client, {
      id: 'user_platform', organizationId: 'org_a', username: 'platform', name: '平台超管',
      roles: ['system_admin'], role: 'platform'
    }, timestamp);
    await seedUser(client, {
      id: 'user_owner_b', organizationId: 'org_b', username: 'owner_b', name: '乙机构主管理员',
      roles: ['organization_owner', 'organization_admin', 'reviewer'], role: 'admin'
    }, timestamp);
    await client.query(`
      UPDATE enterprise_profiles
      SET metadata='{"responsibleUserId":"user_operator_a","collaboratorUserIds":[]}'
      WHERE enterprise_id='enterprise_a'
    `);
    await client.query(`
      INSERT INTO tax_tasks (
        id,organization_id,enterprise_id,type,title,summary,status,status_label,source,
        source_message,created_by,idempotency_key,version,created_at,updated_at
      ) VALUES (
        'task_a','org_a','enterprise_a','bookkeeping','测试任务','','processing','处理中',
        'test','', 'user_operator_a','task-a',1,$1,$1
      )
    `, [timestamp]);
    await client.query(`
      INSERT INTO business_cases (
        id,organization_id,enterprise_id,source,business_type,status,material_status,
        draft_status,review_status,execution_mode,execution_status,customer_confirmation_status,
        current_owner_user_id,source_task_id,idempotency_key,payload_json,created_at,updated_at
      ) VALUES (
        'business_case_a','org_a','enterprise_a','test','bookkeeping','drafting',
        'ready','drafting','not_started','manual_external','not_started','not_started',
        NULL,'task_a','case-a','{}',$1,$1
      )
    `, [timestamp]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function seedUser(client, user, timestamp) {
  await client.query(`
    INSERT INTO users (
      id,organization_id,username,password_hash,display_name,status,created_at,updated_at
    ) VALUES ($1,$2,$3,$4,$5,'active',$6,$6)
  `, [
    user.id, user.organizationId, user.username, hashPassword('LifecycleUser2026'),
    user.name, timestamp
  ]);
  await client.query(`
    INSERT INTO user_profiles (
      user_id,organization_id,legacy_role,role_label,company,enterprise_id,
      password_changed_at,metadata
    ) VALUES ($1,$2,$3,$4,'测试机构',$5,$6,$7)
  `, [
    user.id, user.organizationId, user.role, user.role === 'admin' ? '机构管理员' : '成员',
    user.enterpriseId || null, timestamp,
    JSON.stringify(buildSecurityMetadata({}, {
      passwordPolicyVersion: CURRENT_PASSWORD_POLICY_VERSION,
      mustChangePassword: false
    }))
  ]);
  for (const role of user.roles) {
    await client.query(`
      INSERT INTO rbac_user_roles (organization_id,user_id,role_id,created_at,created_by)
      SELECT $1,$2,id,$3,$2 FROM rbac_roles WHERE name=$4
    `, [user.organizationId, user.id, timestamp, role]);
  }
}

function lifecycleActors() {
  return {
    owner: {
      id: 'user_owner_a', organizationId: 'org_a',
      roles: ['organization_owner', 'organization_admin', 'reviewer']
    },
    operator_b: {
      id: 'user_operator_b', organizationId: 'org_a',
      roles: ['finance_operator', 'reviewer']
    },
    reviewer: {
      id: 'user_reviewer_a', organizationId: 'org_a',
      roles: ['reviewer']
    },
    platform: {
      id: 'user_platform', organizationId: 'org_a',
      roles: ['system_admin']
    },
    owner_b: {
      id: 'user_owner_b', organizationId: 'org_b',
      roles: ['organization_owner', 'organization_admin', 'reviewer']
    }
  };
}

async function tenantInsert(pool, organizationId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope','',true)");
    await client.query("SELECT set_config('app.lifecycle_operation','',true)");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [organizationId]);
    await client.query(`
      INSERT INTO enterprises (
        id,organization_id,name,taxpayer_identifier,status,created_at,updated_at
      ) VALUES ('enterprise_blocked',$1,'不应写入','blocked-taxpayer','active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
    `, [organizationId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function systemUpdate(pool, statement) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope','migration',true)");
    await client.query(statement);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
