import { pathToFileURL } from 'node:url';

import { createPostgresPool } from '../server/db/postgres.js';
import { hashPassword } from '../server/security/credentials.js';
import {
  CURRENT_PASSWORD_POLICY_VERSION,
  buildSecurityMetadata
} from '../server/security/password-policy.js';

export function buildFourSpaceValidationOperator({ organizationId, enterpriseId, password, createdAt }) {
  if (!organizationId || !enterpriseId || String(password || '').length < 10) {
    throw new Error('FOUR_SPACE_OPERATOR_INPUT_INVALID');
  }
  const id = `user_${organizationId}_service`;
  return {
    id,
    username: 'service',
    organizationId,
    enterpriseId,
    displayName: '四空间验收会计',
    passwordHash: hashPassword(password),
    createdAt,
    roles: ['finance_operator', 'reviewer'],
    securityMetadata: buildSecurityMetadata({}, {
      passwordPolicyVersion: CURRENT_PASSWORD_POLICY_VERSION,
      mustChangePassword: false
    }),
    publicResult: { id, username: 'service', roles: ['finance_operator', 'reviewer'] }
  };
}

export async function seedFourSpaceValidation(environment = process.env) {
  if (environment.NODE_ENV !== 'test' || environment.ZHANGLING_DEPLOYMENT_TARGET !== 'four-space-validation') {
    throw new Error('FOUR_SPACE_FIXTURE_ENVIRONMENT_BLOCKED');
  }
  const organizationId = environment.SELF_HOSTED_TENANT_ID;
  const enterpriseId = environment.SELF_HOSTED_ENTERPRISE_ID;
  const createdAt = new Date().toISOString();
  const operationalAlertId = 'alert_t38_synthetic_runtime';
  const operator = buildFourSpaceValidationOperator({
    organizationId,
    enterpriseId,
    password: environment.SERVICE_INITIAL_PASSWORD,
    createdAt
  });
  const scopeOperator = {
    ...buildFourSpaceValidationOperator({ organizationId, enterpriseId, password: environment.SERVICE_INITIAL_PASSWORD, createdAt }),
    id: `user_${organizationId}_scope_operator`,
    username: 't38_scope_operator',
    displayName: '范围验收会计'
  };
  const pool = await createPostgresPool(environment);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.system_scope', 'migration', true)");
    await client.query(
      `UPDATE user_profiles
       SET password_changed_at=$2,metadata=$3
       WHERE organization_id=$1 AND user_id = ANY($4::text[])`,
      [organizationId, createdAt, JSON.stringify(operator.securityMetadata), [
        environment.SELF_HOSTED_ADMIN_ID || `user_${organizationId}_admin`,
        environment.SELF_HOSTED_CUSTOMER_ID || `user_${organizationId}_customer`,
        environment.PLATFORM_ADMIN_ID || 'user_platform_admin'
      ]]
    );
    await client.query(
      `UPDATE enterprises
       SET onboarding_status='INIT',updated_at=$3
       WHERE organization_id=$1 AND id=$2`,
      [organizationId, enterpriseId, createdAt]
    );
    for (const seededOperator of [operator, scopeOperator]) {
      await client.query(
        `INSERT INTO users (id,organization_id,username,password_hash,display_name,status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,'active',$6,$6)`,
        [seededOperator.id, organizationId, seededOperator.username, seededOperator.passwordHash, seededOperator.displayName, createdAt]
      );
      await client.query(
        `INSERT INTO user_profiles (
           user_id,organization_id,legacy_role,role_label,company,enterprise_id,password_changed_at,metadata
         ) VALUES ($1,$2,'operator','财税人员','四空间验收机构',$3,$4,$5)`,
        [
          seededOperator.id,
          organizationId,
          enterpriseId,
          createdAt,
          JSON.stringify(seededOperator.securityMetadata)
        ]
      );
      for (const role of seededOperator.roles) {
        const result = await client.query(
          `INSERT INTO rbac_user_roles (organization_id,user_id,role_id,created_at,created_by)
           SELECT $1,$2,id,$3,$2 FROM rbac_roles WHERE name=$4`,
          [organizationId, seededOperator.id, createdAt, role]
        );
        if (result.rowCount !== 1) throw new Error('FOUR_SPACE_ROLE_NOT_FOUND');
      }
    }
    await client.query(
      `INSERT INTO operational_alerts (
         id,organization_id,enterprise_id,rule_code,severity,status,summary,
         occurrence_count,first_seen_at,last_seen_at,acknowledged_by,
         acknowledged_at,closed_by,closed_at
       ) VALUES ($1,$2,NULL,'KILL_SWITCH_CHANGED','warning','open',$3,1,$4,$4,NULL,NULL,NULL,NULL)`,
      [operationalAlertId, organizationId, '四空间合成运行告警', createdAt]
    );
    await client.query(
      `INSERT INTO operational_alert_events (
         id,alert_id,organization_id,actor_user_id,action,details,created_at
       ) VALUES ($1,$2,$3,$4,'created',$5,$6)`,
      [
        'alert_event_t38_synthetic_runtime',
        operationalAlertId,
        organizationId,
        operator.id,
        JSON.stringify({ comment: '', workflowAction: 'created' }),
        createdAt
      ]
    );
    await client.query(
      `INSERT INTO user_enterprise_access (id,organization_id,user_id,enterprise_id,access_level,created_at,created_by)
       VALUES ($1,$2,$3,$4,'write',$5,$3)`,
      [`access_${operator.id}_${enterpriseId}`, organizationId, operator.id, enterpriseId, createdAt]
    );
    await client.query(
      `UPDATE enterprise_profiles
       SET metadata=(COALESCE(metadata,'{}')::jsonb || $3::jsonb)::text
       WHERE organization_id=$1 AND enterprise_id=$2`,
      [organizationId, enterpriseId, JSON.stringify({ responsibleUserId: operator.id, collaboratorUserIds: [], operationVersion: 1 })]
    );
    const customerUserId = environment.SELF_HOSTED_CUSTOMER_ID || `user_${organizationId}_customer`;
    const conversationId = environment.SELF_HOSTED_SESSION_ID || `session_${organizationId}_wecom`;
    const filingReceiptAttachment = {
      id: 'synthetic_attachment_t38_receipt',
      name: 't38-receipt.png',
      mimeType: 'image/png',
      size: 16,
      contentSha256: '0'.repeat(64),
      storageKey: `${organizationId}/${enterpriseId}/synthetic_attachment_t38_receipt.png`,
      ocrStatus: 'not_applicable'
    };
    const filingReceiptMessageId = 'message_t38_synthetic_receipt';
    const scopedConversation = await client.query(
      `SELECT id FROM conversations
       WHERE id=$1 AND organization_id=$2 AND enterprise_id=$3 AND created_by=$4`,
      [conversationId, organizationId, enterpriseId, customerUserId]
    );
    if (scopedConversation.rowCount !== 1) throw new Error('FOUR_SPACE_CONVERSATION_NOT_FOUND');
    await client.query(
      `INSERT INTO chat_attachments (
         id,organization_id,enterprise_id,conversation_id,uploaded_by,file_name,mime_type,
         size_bytes,content_sha256,storage_key,processing_status,created_at,updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'processed',$11,$11)`,
      [
        filingReceiptAttachment.id,
        organizationId,
        enterpriseId,
        conversationId,
        customerUserId,
        filingReceiptAttachment.name,
        filingReceiptAttachment.mimeType,
        filingReceiptAttachment.size,
        filingReceiptAttachment.contentSha256,
        filingReceiptAttachment.storageKey,
        createdAt
      ]
    );
    await client.query(
      `INSERT INTO messages (
         id,organization_id,enterprise_id,conversation_id,created_by,role,content,created_at
       ) VALUES ($1,$2,$3,$4,$5,'user','隔离验收合成申报回执',$6)`,
      [filingReceiptMessageId, organizationId, enterpriseId, conversationId, customerUserId, createdAt]
    );
    await client.query(
      `INSERT INTO message_metadata (message_id,organization_id,enterprise_id,metadata)
       VALUES ($1,$2,$3,$4)`,
      [
        filingReceiptMessageId,
        organizationId,
        enterpriseId,
        JSON.stringify({ messageType: 'attachment', attachment: filingReceiptAttachment })
      ]
    );
    const documentId = 'bookkeeping_document_t38_synthetic';
    const ocrResultId = 'bookkeeping_ocr_t38_synthetic';
    const voucherDraftId = 'voucher_draft_t38_synthetic';
    await client.query(
      `INSERT INTO bookkeeping_documents (
         id,organization_id,enterprise_id,conversation_id,attachment_id,file_name,mime_type,
         document_type,status,ocr_result_id,voucher_draft_id,created_by,created_at,updated_at
       ) VALUES ($1,$2,$3,NULL,'synthetic_attachment_t38','synthetic-receipt.png','image/png',
         'receipt','voucher_generated',NULL,NULL,$4,$5,$5)`,
      [documentId, organizationId, enterpriseId, operator.id, createdAt]
    );
    await client.query(
      `INSERT INTO bookkeeping_ocr_results (
         id,document_id,organization_id,enterprise_id,provider,status,confidence_basis_points,
         extracted_fields,line_items,error_code,created_at
       ) VALUES ($1,$2,$3,$4,'synthetic_four_space_fixture','succeeded',10000,$5,$6,NULL,$7)`,
      [
        ocrResultId,
        documentId,
        organizationId,
        enterpriseId,
        JSON.stringify({ documentType: 'receipt', amountCents: 10000, taxAmountCents: 0, occurredAt: '2026-07-11' }),
        JSON.stringify([{ summary: '四空间合成收款凭据', amountCents: 10000 }]),
        createdAt
      ]
    );
    await client.query(
      `INSERT INTO voucher_drafts (
         id,organization_id,enterprise_id,document_id,ocr_result_id,status,title,summary,
         debit_account,credit_account,amount_cents,tax_amount_cents,currency,occurred_at,
         reviewed_by,reviewed_at,review_comment,version,created_by,created_at,updated_at
       ) VALUES ($1,$2,$3,$4,$5,'draft','合成凭证建议','四空间合成收款凭据',
         '银行存款','主营业务收入',10000,0,'CNY','2026-07-11',NULL,NULL,'',1,$6,$7,$7)`,
      [voucherDraftId, organizationId, enterpriseId, documentId, ocrResultId, operator.id, createdAt]
    );
    await client.query(
      `UPDATE bookkeeping_documents
       SET ocr_result_id=$2,voucher_draft_id=$3,updated_at=$4
       WHERE id=$1 AND organization_id=$5 AND enterprise_id=$6`,
      [documentId, ocrResultId, voucherDraftId, createdAt, organizationId, enterpriseId]
    );
    await client.query('COMMIT');
    return {
      ok: true,
      operator: operator.publicResult,
      scopeOperator: { id: scopeOperator.id, username: scopeOperator.username },
      syntheticVoucherDraftId: voucherDraftId,
      syntheticOperationalAlertId: operationalAlertId,
      syntheticDataOnly: true
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  seedFourSpaceValidation().then((result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }).catch((error) => {
    process.stderr.write(`${error.code || error.message || 'FOUR_SPACE_FIXTURE_FAILED'}\n`);
    process.exitCode = 1;
  });
}
