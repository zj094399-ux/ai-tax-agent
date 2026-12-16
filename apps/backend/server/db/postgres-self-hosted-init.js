import { applyPostgresMigrations } from './postgres-schema.js';
import { hashPassword } from '../security/credentials.js';
import {
  CURRENT_PASSWORD_POLICY_VERSION,
  buildSecurityMetadata
} from '../security/password-policy.js';
import { ROLES } from './statuses.js';

const REQUIRED_ENVIRONMENT = [
  'SELF_HOSTED_TENANT_ID',
  'SELF_HOSTED_TENANT_NAME',
  'SELF_HOSTED_ENTERPRISE_ID',
  'SELF_HOSTED_ENTERPRISE_NAME',
  'SELF_HOSTED_ADMIN_USERNAME',
  'SELF_HOSTED_ADMIN_INITIAL_PASSWORD',
  'SELF_HOSTED_CUSTOMER_USERNAME',
  'SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD',
  'PLATFORM_ADMIN_USERNAME',
  'PLATFORM_ADMIN_INITIAL_PASSWORD'
];

export function parseSelfHostedConfig(environment = process.env) {
  for (const name of REQUIRED_ENVIRONMENT) {
    if (!String(environment[name] || '').trim()) throw new Error(`${name}_REQUIRED`);
  }
  const tenantId = safeId(environment.SELF_HOSTED_TENANT_ID, 'SELF_HOSTED_TENANT_ID');
  const enterpriseId = safeId(environment.SELF_HOSTED_ENTERPRISE_ID, 'SELF_HOSTED_ENTERPRISE_ID');
  const adminId = safeId(environment.SELF_HOSTED_ADMIN_ID || `user_${tenantId}_admin`, 'SELF_HOSTED_ADMIN_ID');
  const customerId = safeId(environment.SELF_HOSTED_CUSTOMER_ID || `user_${tenantId}_customer`, 'SELF_HOSTED_CUSTOMER_ID');
  const platformAdminId = safeId(environment.PLATFORM_ADMIN_ID || 'user_platform_admin', 'PLATFORM_ADMIN_ID');
  const sessionId = safeId(environment.SELF_HOSTED_SESSION_ID || `session_${tenantId}_wecom`, 'SELF_HOSTED_SESSION_ID');
  const adminPassword = strongPassword(environment.SELF_HOSTED_ADMIN_INITIAL_PASSWORD, 'SELF_HOSTED_ADMIN_INITIAL_PASSWORD', 10);
  const customerPassword = strongPassword(environment.SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD, 'SELF_HOSTED_CUSTOMER_INITIAL_PASSWORD', 6);
  const platformAdminPassword = strongPassword(environment.PLATFORM_ADMIN_INITIAL_PASSWORD, 'PLATFORM_ADMIN_INITIAL_PASSWORD', 10);
  return {
    tenantId,
    tenantName: String(environment.SELF_HOSTED_TENANT_NAME).trim(),
    enterpriseId,
    enterpriseName: String(environment.SELF_HOSTED_ENTERPRISE_NAME).trim(),
    taxpayerIdentifier: String(environment.SELF_HOSTED_ENTERPRISE_TAXPAYER_ID || '').trim(),
    creditCode: String(environment.SELF_HOSTED_ENTERPRISE_CREDIT_CODE || environment.SELF_HOSTED_ENTERPRISE_TAXPAYER_ID || '').trim(),
    adminId,
    adminUsername: username(environment.SELF_HOSTED_ADMIN_USERNAME, 'SELF_HOSTED_ADMIN_USERNAME'),
    adminPassword,
    adminName: String(environment.SELF_HOSTED_ADMIN_NAME || '自营管理员').trim(),
    customerId,
    customerUsername: username(environment.SELF_HOSTED_CUSTOMER_USERNAME, 'SELF_HOSTED_CUSTOMER_USERNAME'),
    customerPassword,
    customerName: String(environment.SELF_HOSTED_CUSTOMER_NAME || '自营客户').trim(),
    platformAdminId,
    platformAdminUsername: username(environment.PLATFORM_ADMIN_USERNAME, 'PLATFORM_ADMIN_USERNAME'),
    platformAdminPassword,
    platformAdminName: String(environment.PLATFORM_ADMIN_NAME || '平台管理员').trim(),
    sessionId
  };
}

export async function initializeSelfHostedTenant({ pool, config, onlyIfEmpty = false, timestamp = new Date().toISOString() }) {
  if (!pool) throw new Error('POSTGRES_POOL_REQUIRED');
  await applyPostgresMigrations(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope', 'migration', true)");
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`self-hosted:${config.tenantId}`]);
    if (onlyIfEmpty) {
      await client.query('LOCK TABLE organizations IN SHARE ROW EXCLUSIVE MODE');
      const existing = await client.query('SELECT id FROM organizations LIMIT 1');
      if (existing.rows.length) {
        await client.query('ROLLBACK');
        return { ok: true, skipped: 'database-not-empty' };
      }
    }
    await upsertOrganization(client, config, timestamp);
    await upsertEnterprise(client, config, timestamp);
    await upsertUser(client, {
      id: config.adminId,
      organizationId: config.tenantId,
      username: config.adminUsername,
      password: config.adminPassword,
      displayName: config.adminName,
      legacyRole: 'admin',
      roleLabel: '主管理员',
      company: config.tenantName,
      enterpriseId: null,
      roles: [ROLES.ORGANIZATION_OWNER, ROLES.ORGANIZATION_ADMIN, ROLES.REVIEWER]
    }, timestamp);
    await upsertUser(client, {
      id: config.customerId,
      organizationId: config.tenantId,
      username: config.customerUsername,
      password: config.customerPassword,
      displayName: config.customerName,
      legacyRole: 'customer',
      roleLabel: '企业客户',
      company: config.enterpriseName,
      enterpriseId: config.enterpriseId,
      roles: [ROLES.ENTERPRISE_USER]
    }, timestamp);
    await upsertUser(client, {
      id: config.platformAdminId,
      organizationId: config.tenantId,
      username: config.platformAdminUsername,
      password: config.platformAdminPassword,
      displayName: config.platformAdminName,
      legacyRole: 'platform',
      roleLabel: '平台管理员',
      company: config.tenantName,
      enterpriseId: null,
      roles: [ROLES.SYSTEM_ADMIN]
    }, timestamp);
    await upsertEnterpriseAccess(client, config.tenantId, config.adminId, config.enterpriseId, 'admin', config.adminId, timestamp);
    await upsertEnterpriseAccess(client, config.tenantId, config.customerId, config.enterpriseId, 'write', config.adminId, timestamp);
    await upsertConversation(client, config, timestamp);
    const seeds = selfHostedKnowledgeSeeds(config, timestamp);
    for (const seed of seeds) await upsertKnowledge(client, seed);
    await client.query(
      `INSERT INTO audit_logs (
        id,organization_id,enterprise_id,actor_user_id,action,resource_type,resource_id,result,details,created_at
      ) VALUES ($1,$2,$3,$4,'self_hosted:init','organization',$2,'success',$5,$6)
      ON CONFLICT (id) DO NOTHING`,
      [`audit_self_hosted_${config.tenantId}_initialized`, config.tenantId, config.enterpriseId, config.adminId,
        JSON.stringify({ detail: '初始化自营租户、账号、会话和知识库种子' }), timestamp]
    );
    await client.query('COMMIT');
    const wecomGroupCompanyMapSnippet = {
      '<REPLACE_WITH_CHATID>': {
        tenantId: config.tenantId,
        enterpriseId: config.enterpriseId,
        sessionId: config.sessionId,
        customerUserId: config.customerId
      }
    };
    return {
      ok: true,
      tenantId: config.tenantId,
      enterpriseId: config.enterpriseId,
      adminId: config.adminId,
      customerUserId: config.customerId,
      platformAdminId: config.platformAdminId,
      sessionId: config.sessionId,
      knowledgeSeedCount: seeds.length,
      wecomGroupCompanyMapSnippet,
      wecomGroupCompanyMapEnvValue: JSON.stringify(wecomGroupCompanyMapSnippet)
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function upsertOrganization(client, config, timestamp) {
  await client.query(
    `INSERT INTO organizations (id,name,status,created_at,updated_at)
     VALUES ($1,$2,'active',$3,$3)
     ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name,status='active',updated_at=EXCLUDED.updated_at,deleted_at=NULL`,
    [config.tenantId, config.tenantName, timestamp]
  );
}

async function upsertEnterprise(client, config, timestamp) {
  await client.query(
    `INSERT INTO enterprises (id,organization_id,name,taxpayer_identifier,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'active',$5,$5)
     ON CONFLICT (id) DO UPDATE SET
       name=EXCLUDED.name,taxpayer_identifier=EXCLUDED.taxpayer_identifier,status='active',updated_at=EXCLUDED.updated_at,deleted_at=NULL
     WHERE enterprises.organization_id=EXCLUDED.organization_id`,
    [config.enterpriseId, config.tenantId, config.enterpriseName, config.taxpayerIdentifier, timestamp]
  );
  await client.query(
    `INSERT INTO enterprise_profiles (enterprise_id,organization_id,metadata)
     VALUES ($1,$2,$3)
     ON CONFLICT (enterprise_id) DO UPDATE SET metadata=EXCLUDED.metadata
     WHERE enterprise_profiles.organization_id=EXCLUDED.organization_id`,
    [config.enterpriseId, config.tenantId, JSON.stringify({
      creditCode: config.creditCode,
      enterpriseType: 'self_hosted',
      industry: '代理记账',
      hasAgent: true,
      onboardingStatus: 'CONFIRMED',
      taxConfig: {}
    })]
  );
}

async function upsertUser(client, user, timestamp) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`username:${user.username}`]);
  const duplicate = await client.query('SELECT id FROM users WHERE username=$1 AND deleted_at IS NULL LIMIT 1', [user.username]);
  if (duplicate.rows.length && duplicate.rows[0].id !== user.id) throw codedError('USERNAME_ALREADY_EXISTS', 409);
  const byId = await client.query('SELECT username,organization_id FROM users WHERE id=$1 LIMIT 1', [user.id]);
  if (byId.rows.length && (byId.rows[0].username !== user.username || byId.rows[0].organization_id !== user.organizationId)) {
    throw codedError('USER_ID_ALREADY_EXISTS', 409);
  }
  await client.query(
    `INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,'active',$6,$6)
     ON CONFLICT (id) DO UPDATE SET display_name=EXCLUDED.display_name,status='active',updated_at=EXCLUDED.updated_at,deleted_at=NULL`,
    [user.id, user.organizationId, user.username, hashPassword(user.password), user.displayName, timestamp]
  );
  await client.query(
    `INSERT INTO user_profiles (user_id,organization_id,legacy_role,role_label,company,enterprise_id,password_changed_at,metadata)
     VALUES ($1,$2,$3,$4,$5,$6,NULL,$7)
     ON CONFLICT (user_id) DO UPDATE SET
       legacy_role=EXCLUDED.legacy_role,role_label=EXCLUDED.role_label,company=EXCLUDED.company,
       enterprise_id=EXCLUDED.enterprise_id,metadata=EXCLUDED.metadata
     WHERE user_profiles.organization_id=EXCLUDED.organization_id`,
    [user.id, user.organizationId, user.legacyRole, user.roleLabel, user.company, user.enterpriseId,
      JSON.stringify(buildSecurityMetadata({}, {
        passwordPolicyVersion: CURRENT_PASSWORD_POLICY_VERSION,
        mustChangePassword: false
      }))]
  );
  for (const role of user.roles) {
    const inserted = await client.query(
      `INSERT INTO rbac_user_roles (organization_id,user_id,role_id,created_at,created_by)
       SELECT $1,$2,id,$3,$2 FROM rbac_roles WHERE name=$4
       ON CONFLICT (organization_id,user_id,role_id) DO NOTHING`,
      [user.organizationId, user.id, timestamp, role]
    );
    if (inserted.rowCount !== 1) {
      const exists = await client.query(
        `SELECT 1 FROM rbac_user_roles ur JOIN rbac_roles role ON role.id=ur.role_id
         WHERE ur.organization_id=$1 AND ur.user_id=$2 AND role.name=$3`,
        [user.organizationId, user.id, role]
      );
      if (!exists.rowCount) throw codedError('RBAC_ROLE_NOT_CONFIGURED', 500);
    }
  }
}

async function upsertEnterpriseAccess(client, organizationId, userId, enterpriseId, accessLevel, createdBy, timestamp) {
  await client.query(
    `INSERT INTO user_enterprise_access (id,organization_id,user_id,enterprise_id,access_level,created_at,created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (organization_id,user_id,enterprise_id) DO UPDATE SET access_level=EXCLUDED.access_level`,
    [`access_${userId}_${enterpriseId}`, organizationId, userId, enterpriseId, accessLevel, timestamp, createdBy]
  );
}

async function upsertConversation(client, config, timestamp) {
  await client.query(
    `INSERT INTO conversations (id,organization_id,enterprise_id,created_by,status,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'active',$5,$5)
     ON CONFLICT (id) DO UPDATE SET status='active',updated_at=EXCLUDED.updated_at
     WHERE conversations.organization_id=EXCLUDED.organization_id AND conversations.enterprise_id=EXCLUDED.enterprise_id`,
    [config.sessionId, config.tenantId, config.enterpriseId, config.customerId, timestamp]
  );
  await client.query(
    `INSERT INTO conversation_profiles (
      conversation_id,organization_id,enterprise_id,customer_user_id,customer_snapshot,current_intent,workflow_state,metadata
    ) VALUES ($1,$2,$3,$4,$5,'idle','等待客户输入','{}')
    ON CONFLICT (conversation_id) DO UPDATE SET customer_snapshot=EXCLUDED.customer_snapshot
    WHERE conversation_profiles.organization_id=EXCLUDED.organization_id`,
    [config.sessionId, config.tenantId, config.enterpriseId, config.customerId,
      JSON.stringify({ name: config.customerName, company: config.enterpriseName })]
  );
}

async function upsertKnowledge(client, seed) {
  await client.query(
    `INSERT INTO knowledge_entries (
      id,organization_id,enterprise_id,title,answer,source,created_by,created_at,updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8)
    ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title,answer=EXCLUDED.answer,source=EXCLUDED.source,updated_at=EXCLUDED.updated_at
    WHERE knowledge_entries.organization_id=EXCLUDED.organization_id`,
    [seed.id, seed.organizationId, seed.enterpriseId, seed.title, seed.answer, seed.source, seed.createdBy, seed.timestamp]
  );
  await client.query(
    `INSERT INTO knowledge_entry_profiles (
      knowledge_entry_id,organization_id,enterprise_id,status,version,keywords,confidence_basis_points,metadata,published_by,published_at,category,scope
    ) VALUES ($1,$2,$3,'published',1,$4,9000,'{}',$5,$6,$7,'tenant')
    ON CONFLICT (knowledge_entry_id) DO UPDATE SET
      status='published',keywords=EXCLUDED.keywords,confidence_basis_points=9000,published_by=EXCLUDED.published_by,
      published_at=EXCLUDED.published_at,category=EXCLUDED.category,scope='tenant'
    WHERE knowledge_entry_profiles.organization_id=EXCLUDED.organization_id`,
    [seed.id, seed.organizationId, seed.enterpriseId, JSON.stringify(seed.keywords), seed.createdBy, seed.timestamp, seed.category]
  );
}

function selfHostedKnowledgeSeeds(config, timestamp) {
  const base = { organizationId: config.tenantId, enterpriseId: config.enterpriseId, createdBy: config.adminId, timestamp };
  return [
    { ...base, id: `self_hosted_${config.tenantId}_handoff_policy`, title: '自营灰度人工接管口径', answer: 'AI 对税负异常、税局凭证、申报执行、金额不一致等高风险事项只登记任务和给出建议，必须由财税运营人员复核后处理。', source: '自营灰度 SOP', category: '自营SOP', keywords: ['人工接管', '高风险', '复核', '灰度'] },
    { ...base, id: `self_hosted_${config.tenantId}_wecom_scope`, title: '自营企微接入范围', answer: '企微机器人只接入已绑定的自营测试群。corpid、群 chatid 和企业映射必须在环境变量中配置，未绑定群一律拒绝。', source: '自营灰度 SOP', category: '企微接入', keywords: ['企微', 'corpid', '群绑定', '自营'] },
    { ...base, id: `self_hosted_${config.tenantId}_data_boundary`, title: '香港灰度数据边界', answer: '香港灰度阶段只放自营真实数据。外部客户、未授权税局凭证、无关企业资料不得进入系统；日志和审计不得记录明文凭证。', source: '自营灰度合规边界', category: '合规边界', keywords: ['香港灰度', '自营数据', '凭证安全', '日志脱敏'] }
  ];
}

function safeId(value, field) {
  const result = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]{3,100}$/.test(result)) throw new Error(`${field}_INVALID`);
  return result;
}

function username(value, field) {
  const result = String(value || '').trim();
  if (!/^[A-Za-z0-9._-]{3,80}$/.test(result)) throw new Error(`${field}_INVALID`);
  return result;
}

function strongPassword(value, field, minimumLength) {
  const result = String(value || '');
  if (result === '123456' || result.length < minimumLength || !/[A-Za-z]/.test(result) || !/\d/.test(result)) {
    throw new Error(`${field}_WEAK`);
  }
  return result;
}

function codedError(code, httpStatus) {
  const error = new Error(code);
  error.code = code;
  error.httpStatus = httpStatus;
  return error;
}
