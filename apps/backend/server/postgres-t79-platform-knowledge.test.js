import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createPostgresPool, getPostgresConfig, hasPostgresConnectionConfig } from './db/postgres.js';
import { applyPostgresMigrations } from './db/postgres-schema.js';
import { PostgresPlatformService } from './platform/postgres-service.js';
import { PostgresPlatformRepository } from './repositories/postgres-platform-repository.js';
import { PostgresTaskOsRepository } from './repositories/postgres-task-os-repository.js';
import {
  bindTrustedPlatformGlobalKnowledge,
  projectTrustedKnowledgeSearchStore
} from './knowledge/workflow.js';

test('T79 PostgreSQL persists the real three-actor publish, new-version and rollback lifecycle', async (t) => {
  if (!hasPostgresConnectionConfig(getPostgresConfig())) {
    t.skip('postgres connection is not configured');
    return;
  }

  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const organizationId = `org_t79_${suffix}`;
  const timestamp = new Date().toISOString();
  const actors = {
    author: platformActor('author', organizationId, suffix),
    professional: platformActor('professional', organizationId, suffix),
    independent: platformActor('independent', organizationId, suffix)
  };
  const pool = await createPostgresPool(process.env);

  try {
    await applyPostgresMigrations(pool);
    await insertPlatformActors(pool, organizationId, timestamp, Object.values(actors));

    const repository = new PostgresPlatformRepository(pool);
    const taskRepository = new PostgresTaskOsRepository(pool);
    const author = platformService(repository, actors.author);
    const professional = platformService(repository, actors.professional);
    const independent = platformService(repository, actors.independent);

    const created = await author.createGlobalKnowledge('token', knowledgeDraftPayload(suffix));
    assert.equal(created.entry.status, 'draft');
    const submitted = await author.submitGlobalKnowledge('token', {
      entryId: created.entry.id,
      version: created.entry.version
    });
    const professionallyReviewed = await professional.professionallyReviewGlobalKnowledge('token', {
      entryId: created.entry.id,
      version: submitted.entry.version,
      approved: true,
      comment: 'PostgreSQL 专业审核通过。'
    });
    const independentlyReviewed = await independent.independentlyReviewGlobalKnowledge('token', {
      entryId: created.entry.id,
      version: professionallyReviewed.entry.version,
      approved: true,
      comment: 'PostgreSQL 独立复核通过。'
    });
    const firstPublished = await independent.publishGlobalKnowledge('token', {
      entryId: created.entry.id,
      version: independentlyReviewed.entry.version
    });
    const firstVersionId = firstPublished.entry.activePublishedVersionId;
    assert.equal(firstPublished.entry.createdBy, actors.author.id);
    assert.equal(firstPublished.entry.professionalReview.reviewerUserId, actors.professional.id);
    assert.equal(firstPublished.entry.independentReview.reviewerUserId, actors.independent.id);

    await assertActiveVersion({
      platformRepository: repository,
      taskRepository,
      entryId: created.entry.id,
      versionId: firstVersionId,
      title: '当前正式知识'
    });

    const nextDraft = await author.startGlobalKnowledgeNewVersion('token', {
      entryId: created.entry.id,
      version: firstPublished.entry.version,
      changeSummary: '建立 PostgreSQL 第二版。'
    });
    const concurrent = await Promise.allSettled([
      author.updateGlobalKnowledge('token', {
        entryId: created.entry.id,
        version: nextDraft.entry.version,
        title: '第二版正式知识 A'
      }),
      author.updateGlobalKnowledge('token', {
        entryId: created.entry.id,
        version: nextDraft.entry.version,
        title: '第二版正式知识 B'
      })
    ]);
    const fulfilled = concurrent.filter((result) => result.status === 'fulfilled');
    const rejected = concurrent.filter((result) => result.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(
      ['KNOWLEDGE_VERSION_CONFLICT', 'STORE_VERSION_CONFLICT'].includes(rejected[0].reason?.code),
      true
    );

    const updated = fulfilled[0].value;
    const resubmitted = await author.submitGlobalKnowledge('token', {
      entryId: created.entry.id,
      version: updated.entry.version
    });
    const secondProfessionalReview = await professional.professionallyReviewGlobalKnowledge('token', {
      entryId: created.entry.id,
      version: resubmitted.entry.version,
      approved: true,
      comment: '第二版专业审核通过。'
    });
    const secondIndependentReview = await independent.independentlyReviewGlobalKnowledge('token', {
      entryId: created.entry.id,
      version: secondProfessionalReview.entry.version,
      approved: true,
      comment: '第二版独立复核通过。'
    });
    const secondPublished = await independent.publishGlobalKnowledge('token', {
      entryId: created.entry.id,
      version: secondIndependentReview.entry.version
    });
    const secondVersionId = secondPublished.entry.activePublishedVersionId;
    assert.notEqual(secondVersionId, firstVersionId);

    await assertActiveVersion({
      platformRepository: repository,
      taskRepository,
      entryId: created.entry.id,
      versionId: secondVersionId,
      title: updated.entry.title
    });

    const rolledBack = await professional.rollbackGlobalKnowledge('token', {
      entryId: created.entry.id,
      version: secondPublished.entry.version,
      targetVersionId: firstVersionId,
      reason: '验证 PostgreSQL 回滚后只投影目标正式版本。'
    });
    assert.equal(rolledBack.entry.activePublishedVersionId, firstVersionId);
    assert.equal(rolledBack.entry.publishedVersions.length, 2);

    const thirdDraft = await author.startGlobalKnowledgeNewVersion('token', {
      entryId: created.entry.id,
      version: rolledBack.entry.version,
      changeSummary: '建立未发布第三版，验证正式版本仍可用。'
    });
    assert.equal(thirdDraft.entry.status, 'draft');
    assert.equal(thirdDraft.entry.activePublishedVersionId, firstVersionId);
    await assertActiveVersion({
      platformRepository: repository,
      taskRepository,
      entryId: created.entry.id,
      versionId: firstVersionId,
      title: '当前正式知识'
    });

    const audits = await pool.query(
      `SELECT action,actor_user_id
         FROM audit_logs
        WHERE organization_id=$1
          AND action LIKE 'platform:global_knowledge:%'
        ORDER BY created_at ASC`,
      [organizationId]
    );
    assert.equal(audits.rows.length >= 13, true);
    assert.equal(new Set(audits.rows.map((row) => row.actor_user_id)).size, 3);
  } finally {
    await pool.query('DELETE FROM audit_logs WHERE organization_id=$1', [organizationId]).catch(() => {});
    await pool.query('DELETE FROM application_settings WHERE organization_id=$1', [organizationId]).catch(() => {});
    await pool.query('DELETE FROM rbac_user_roles WHERE organization_id=$1', [organizationId]).catch(() => {});
    await pool.query('DELETE FROM users WHERE organization_id=$1', [organizationId]).catch(() => {});
    await pool.query('DELETE FROM organizations WHERE id=$1', [organizationId]).catch(() => {});
    await pool.end();
  }
});

function platformActor(role, organizationId, suffix) {
  return {
    id: `system_t79_${role}_${suffix}`,
    organizationId,
    username: `system_t79_${role}_${suffix}`,
    displayName: `T79 ${role}`,
    roles: ['system_admin'],
    permissions: []
  };
}

function platformService(repository, actor) {
  return new PostgresPlatformService(repository, {
    async authenticate() {
      return {
        actor,
        session: {
          id: `session_${actor.id}`,
          authenticationLevel: 'full'
        }
      };
    }
  });
}

async function insertPlatformActors(pool, organizationId, timestamp, actors) {
  await pool.query(
    `INSERT INTO organizations (id,name,status,created_at,updated_at)
     VALUES ($1,$2,'active',$3,$3)`,
    [organizationId, 'T79 PostgreSQL 合成平台机构', timestamp]
  );
  for (const actor of actors) {
    await pool.query(
      `INSERT INTO users
        (id,organization_id,username,password_hash,display_name,status,created_at,updated_at)
       VALUES ($1,$2,$3,'synthetic-not-a-login-secret',$4,'active',$5,$5)`,
      [actor.id, organizationId, actor.username, actor.displayName, timestamp]
    );
    await pool.query(
      `INSERT INTO rbac_user_roles (organization_id,user_id,role_id,created_at,created_by)
       SELECT $1,$2,id,$3,$2 FROM rbac_roles WHERE name='system_admin'`,
      [organizationId, actor.id, timestamp]
    );
  }
}

async function assertActiveVersion({
  platformRepository,
  taskRepository,
  entryId,
  versionId,
  title
}) {
  const results = await Promise.all([
    platformRepository.loadPlatformGlobalKnowledge(),
    taskRepository.loadPlatformGlobalKnowledge()
  ]);
  for (const result of results) {
    assert.equal(result.length, 1);
    assert.equal(result[0].id, entryId);
    assert.equal(result[0].knowledgeVersionId, versionId);
    assert.equal(result[0].title, title);
  }
  const consumerStore = {
    settings: { platformOps: { globalKnowledge: [] } },
    knowledgeBase: []
  };
  bindTrustedPlatformGlobalKnowledge(consumerStore, results[1]);
  const projected = projectTrustedKnowledgeSearchStore(consumerStore);
  assert.equal(projected.knowledgeBase.length, 1);
  assert.equal(projected.knowledgeBase[0].id, entryId);
  assert.equal(projected.knowledgeBase[0].knowledgeVersionId, versionId);
  assert.equal(projected.knowledgeBase[0].trustedPlatformProjection, true);
}

function knowledgeDraftPayload(suffix) {
  const topicCode = `postgres_projection_${suffix}`;
  return {
    seedKey: `t79-v1:vat:${topicCode}`,
    topicCode,
    domain: 'vat',
    title: '当前正式知识',
    summary: '通过真实 PostgreSQL 服务验证三人治理、版本冲突与回滚。',
    answer: '正式办理前必须由财税人员确认。',
    source: '中华人民共和国增值税法',
    sourceTitle: '中华人民共和国增值税法',
    sourceType: 'official_law',
    sourceUri: 'https://fgk.chinatax.gov.cn/zcfgk/c100009/c5237365/content.html',
    sourceLocator: '第三十条',
    category: '增值税',
    knowledgeType: 'business_rule',
    questionPatterns: ['增值税知识怎么查询', '增值税办理需要哪些资料'],
    keywords: ['增值税', '纳税人', '人工确认'],
    requiredMaterials: ['纳税人身份信息', '所属期间资料'],
    allowedOutputs: ['核对清单', '来源摘要'],
    prohibitedActions: ['直接提交申报', '把推测写成事实'],
    regions: ['全国'],
    taxTypes: ['增值税'],
    industries: ['通用'],
    enterpriseTypes: ['通用'],
    accountingFrameworks: ['通用'],
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    expiresAt: null,
    allowedCapabilityIds: ['customer_service'],
    humanConfirmationScenarios: ['涉及正式财税办理', '资料与适用范围不完整'],
    riskLevel: 'medium',
    responsibleRole: '申报会计',
    handoffRole: '审核会计／质控',
    sourceStatus: 'verified_current',
    sourceCheckedAt: '2026-01-01T00:00:00.000Z',
    reviewDueAt: '2099-12-31T23:59:59.000Z',
    conflictPriority: '现行中央规则优先，地区规则仅在明确适用时覆盖。',
    missingFactResponse: '列出缺失资料并转人工，不生成最终结论。',
    changeSummary: 'T79 PostgreSQL 第一版。'
  };
}
