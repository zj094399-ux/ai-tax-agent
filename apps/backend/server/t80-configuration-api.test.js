import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withLoginCaptcha } from '../tests/helpers/login-captcha.js';
import { createInitialStore } from './logic.js';
import { PostgresConfigurationService } from './configuration/postgres-service.js';

const passwords = {
  customer: 'CustomerT80ApiTest!',
  service: 'ServiceT80ApiTest!',
  admin: 'AdminT80ApiTest!'
};
const backendRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);

test('T80 configuration HTTP API enforces tenant scope, permissions, version conflicts, publish and rollback', async () => {
  const fixture = await startServer();
  try {
    const service = await login(fixture.baseUrl, 'service');
    const admin = await login(fixture.baseUrl, 'admin');
    const customer = await login(fixture.baseUrl, 'customer');

    const company = await api(fixture.baseUrl, '/api/chat/messages', {
      token: customer.token,
      body: { message: '杭州云帆科技有限公司' }
    });
    assert.equal(company.response.status, 200);
    const profile = await api(fixture.baseUrl, '/api/chat/messages', {
      token: customer.token,
      body: { message: '小规模，主要业务是服务，目前已有代账公司' }
    });
    assert.equal(profile.response.status, 200);
    const taskBootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      token: admin.token,
      method: 'GET'
    });
    assert.equal(taskBootstrap.response.status, 200);
    const bookkeepingTask = taskBootstrap.body.taxTasks.find(
      (item) => item.configurationSnapshot?.workflowId === 'filing_authorization_receipt'
    );
    assert.ok(bookkeepingTask?.t80Execution);
    const customerEscalation = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: customer.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: bookkeepingTask.version,
          action: 'assign',
          actorRole: 'accounting_operator',
          reason: '企业用户不得伪造责任角色'
        }
      }
    );
    assert.equal(customerEscalation.response.status, 403);
    assert.equal(customerEscalation.body.error, 'PERMISSION_DENIED');
    const illegalStart = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: service.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: bookkeepingTask.version,
          action: 'start',
          actorRole: 'accounting_operator',
          reason: '未分配任务不得开始'
        }
      }
    );
    assert.equal(illegalStart.response.status, 400);
    assert.equal(illegalStart.body.error, 'T80_OWNER_REQUIRED');
    const assignedRuntime = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: service.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: bookkeepingTask.version,
          action: 'assign',
          actorRole: 'accounting_operator',
          actorUserId: 'forged-actor',
          organizationId: 'forged-organization',
          reason: '真实 HTTP 路径按可信身份分配任务',
          now: '2099-12-31T23:59:59.000Z'
        }
      }
    );
    assert.equal(assignedRuntime.response.status, 200);
    assert.equal(assignedRuntime.body.task.version, bookkeepingTask.version + 1);
    assert.equal(assignedRuntime.body.execution.state.mainStatus, 'assigned');
    assert.equal(
      assignedRuntime.body.execution.state.owner.userId,
      'user_service'
    );
    assert.notEqual(
      assignedRuntime.body.execution.updatedAt,
      '2099-12-31T23:59:59.000Z'
    );
    const startedRuntime = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: service.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: assignedRuntime.body.task.version,
          action: 'start',
          actorRole: 'accounting_operator',
          reason: '责任人开始办理'
        }
      }
    );
    assert.equal(startedRuntime.response.status, 200);
    const submittedRuntime = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: service.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: startedRuntime.body.task.version,
          action: 'submit_review',
          actorRole: 'accounting_operator',
          reason: '提交独立审核'
        }
      }
    );
    assert.equal(submittedRuntime.response.status, 200);
    const reviewedRuntime = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: admin.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: submittedRuntime.body.task.version,
          action: 'approve_review',
          actorRole: 'reviewer',
          reason: '审核角色独立复核通过'
        }
      }
    );
    assert.equal(reviewedRuntime.response.status, 200);
    assert.equal(reviewedRuntime.body.execution.state.reviewStatus, 'approved');
    assert.equal(
      reviewedRuntime.body.execution.state.review.reviewedBy.role,
      'reviewer'
    );
    const authorizedRuntime = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: admin.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: reviewedRuntime.body.task.version,
          action: 'authorize_external',
          actorRole: 'reviewer',
          reason: '首次记录外部授权',
          authorizationId: 'authorization_http_first'
        }
      }
    );
    assert.equal(authorizedRuntime.response.status, 200);
    const authorizationReplay = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: admin.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: authorizedRuntime.body.task.version,
          action: 'authorize_external',
          actorRole: 'reviewer',
          reason: '相同授权幂等重放',
          authorizationId: 'authorization_http_first'
        }
      }
    );
    assert.equal(authorizationReplay.response.status, 200);
    assert.equal(authorizationReplay.body.replayed, true);
    assert.equal(
      authorizationReplay.body.task.version,
      authorizedRuntime.body.task.version
    );
    const authorizationConflict = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: admin.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: authorizedRuntime.body.task.version,
          action: 'authorize_external',
          actorRole: 'reviewer',
          reason: '试图替换首次授权',
          authorizationId: 'authorization_http_replacement'
        }
      }
    );
    assert.equal(authorizationConflict.response.status, 409);
    assert.equal(
      authorizationConflict.body.error,
      'T80_EXTERNAL_AUTHORIZATION_CONFLICT'
    );
    const unbackedReceipt = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: service.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: authorizedRuntime.body.task.version,
          action: 'record_receipt',
          actorRole: 'accounting_operator',
          reason: '不得用原始编号伪造回执证据',
          receiptId: 'execution_evidence_missing_http'
        }
      }
    );
    assert.equal(unbackedReceipt.response.status, 409);
    assert.equal(
      unbackedReceipt.body.error,
      'T80_RECEIPT_EVIDENCE_NOT_FOUND'
    );
    const terminatedRuntime = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: admin.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: authorizedRuntime.body.task.version,
          action: 'terminate',
          actorRole: 'reviewer',
          reason: '终止 HTTP 验证任务'
        }
      }
    );
    assert.equal(terminatedRuntime.response.status, 200);
    const terminalAuthorizationReplay = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: admin.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: terminatedRuntime.body.task.version,
          action: 'authorize_external',
          actorRole: 'reviewer',
          reason: '终态相同授权幂等重放',
          authorizationId: 'authorization_http_first'
        }
      }
    );
    assert.equal(terminalAuthorizationReplay.response.status, 200);
    assert.equal(terminalAuthorizationReplay.body.replayed, true);
    assert.equal(
      terminalAuthorizationReplay.body.task.version,
      terminatedRuntime.body.task.version
    );
    const terminalReceipt = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: service.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: terminatedRuntime.body.task.version,
          action: 'record_receipt',
          actorRole: 'accounting_operator',
          reason: '终态不得首次记录回执',
          receiptId: 'receipt_after_termination'
        }
      }
    );
    assert.equal(terminalReceipt.response.status, 409);
    assert.equal(
      terminalReceipt.body.error,
      'T80_PROTECTED_ACTION_STATUS_CONFLICT'
    );
    const terminalCompletion = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: admin.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: terminatedRuntime.body.task.version,
          action: 'complete',
          actorRole: 'reviewer',
          reason: '终态不得重复完成'
        }
      }
    );
    assert.equal(terminalCompletion.response.status, 409);
    assert.equal(
      terminalCompletion.body.error,
      'T80_COMPLETION_STATUS_CONFLICT'
    );
    const staleRuntime = await api(
      fixture.baseUrl,
      '/api/t80/workflow-executions/transition',
      {
        token: service.token,
        body: {
          taskId: bookkeepingTask.id,
          expectedVersion: bookkeepingTask.version,
          action: 'start',
          actorRole: 'accounting_operator',
          reason: '陈旧版本必须失败'
        }
      }
    );
    assert.equal(staleRuntime.response.status, 409);
    assert.equal(
      staleRuntime.body.error,
      'T80_WORKFLOW_EXECUTION_VERSION_CONFLICT'
    );
    const auditBootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      token: admin.token,
      method: 'GET'
    });
    const runtimeAudit = auditBootstrap.body.auditLogs.find(
      (item) => item.action === 't80:workflow_execution:transitioned'
        && item.resourceId === bookkeepingTask.id
        && item.details?.action === 'assign'
    );
    assert.ok(runtimeAudit);
    assert.ok(runtimeAudit.requestId);
    assert.equal(runtimeAudit.details.beforeState.mainStatus, 'created');
    assert.equal(runtimeAudit.details.afterState.mainStatus, 'assigned');

    for (const requestPath of [
      '/api/t80/configuration/list',
      '/api/t80/configuration/save-draft',
      '/api/t80/configuration/publish',
      '/api/t80/configuration/rollback'
    ]) {
      const denied = await api(fixture.baseUrl, requestPath, {
        token: service.token,
        body: {
          organizationId: 'forged-organization',
          expectedVersion: 1,
          reason: '无权限请求不得生效',
          targetVersionId: 't80:forged-organization:v1'
        }
      });
      assert.equal(denied.response.status, 403, requestPath);
      assert.equal(denied.body.error, 'PERMISSION_DENIED', requestPath);
      assert.equal(denied.body.message, '当前账号缺少执行该操作的权限', requestPath);
    }

    const inherited = await api(fixture.baseUrl, '/api/t80/configuration/list', {
      token: admin.token,
      body: {
        organizationId: 'forged-organization',
        actorUserId: 'forged-actor'
      }
    });
    assert.equal(inherited.response.status, 200);
    assert.equal(inherited.body.ok, true);
    assert.equal(inherited.body.configuration.organizationId, 'tenant_demo');
    assert.equal(inherited.body.configuration.version, 1);
    assert.equal(inherited.body.configuration.workflows.length, 8);
    assert.equal(inherited.body.configuration.agents.length, 8);

    const protectedField = await api(
      fixture.baseUrl,
      '/api/t80/configuration/save-draft',
      {
        token: admin.token,
        body: {
          expectedVersion: inherited.body.configuration.version,
          workflowOverrides: {
            monthly_service_materials: {
              protectedControls: { independentReview: false }
            }
          }
        }
      }
    );
    assert.equal(protectedField.response.status, 400);
    assert.equal(protectedField.body.error, 'T80_PROTECTED_CONFIGURATION_FIELD');
    assert.equal(protectedField.body.message, '受保护配置不能修改');

    const firstDraft = await api(fixture.baseUrl, '/api/t80/configuration/save-draft', {
      token: admin.token,
      body: {
        organizationId: 'forged-organization',
        expectedVersion: inherited.body.configuration.version,
        workflowOverrides: {
          monthly_service_materials: {
            reminderFrequency: 'daily',
            notificationChannels: ['in_app']
          }
        }
      }
    });
    assert.equal(firstDraft.response.status, 200);
    assert.equal(firstDraft.body.configuration.organizationId, 'tenant_demo');
    assert.equal(firstDraft.body.configuration.version, 2);

    const stale = await api(fixture.baseUrl, '/api/t80/configuration/save-draft', {
      token: admin.token,
      body: {
        expectedVersion: inherited.body.configuration.version,
        workflowOverrides: {
          monthly_service_materials: { reminderFrequency: 'weekly' }
        }
      }
    });
    assert.equal(stale.response.status, 409);
    assert.equal(stale.body.error, 'T80_CONFIGURATION_VERSION_CONFLICT');
    assert.equal(stale.body.message, '配置已由其他人员更新，请刷新后重试');

    const firstPublished = await api(fixture.baseUrl, '/api/t80/configuration/publish', {
      token: admin.token,
      body: {
        expectedVersion: firstDraft.body.configuration.version,
        reason: '发布首个机构配置版本'
      }
    });
    assert.equal(firstPublished.response.status, 200);
    assert.equal(firstPublished.body.configuration.status, 'published');
    assert.equal(firstPublished.body.configuration.configurationVersionId, 't80:tenant_demo:v1');

    const unknownRollbackTarget = await api(
      fixture.baseUrl,
      '/api/t80/configuration/rollback',
      {
        token: admin.token,
        body: {
          expectedVersion: firstPublished.body.configuration.version,
          targetVersionId: 't80:tenant_demo:v999',
          reason: '不存在的回滚目标必须保持双存储 400 合同'
        }
      }
    );
    assert.equal(unknownRollbackTarget.response.status, 400);
    assert.equal(
      unknownRollbackTarget.body.error,
      'T80_CONFIGURATION_ROLLBACK_TARGET_NOT_FOUND'
    );
    assert.equal(
      unknownRollbackTarget.body.message,
      '回滚目标不存在或不属于当前机构'
    );

    const secondDraft = await api(fixture.baseUrl, '/api/t80/configuration/save-draft', {
      token: admin.token,
      body: {
        expectedVersion: firstPublished.body.configuration.version,
        workflowOverrides: {
          monthly_service_materials: { serviceDeadlineDays: 5 }
        }
      }
    });
    assert.equal(secondDraft.response.status, 200);

    const secondPublished = await api(fixture.baseUrl, '/api/t80/configuration/publish', {
      token: admin.token,
      body: {
        expectedVersion: secondDraft.body.configuration.version,
        reason: '发布第二个机构配置版本'
      }
    });
    assert.equal(secondPublished.response.status, 200);
    assert.equal(secondPublished.body.configuration.configurationVersionId, 't80:tenant_demo:v2');

    const rolledBack = await api(fixture.baseUrl, '/api/t80/configuration/rollback', {
      token: admin.token,
      body: {
        expectedVersion: secondPublished.body.configuration.version,
        targetVersionId: firstPublished.body.configuration.configurationVersionId,
        reason: '回滚到首个机构配置版本'
      }
    });
    assert.equal(rolledBack.response.status, 200);
    assert.equal(rolledBack.body.configuration.configurationVersionId, 't80:tenant_demo:v3');
    assert.equal(
      rolledBack.body.configuration.rolledBackFromVersionId,
      secondPublished.body.configuration.configurationVersionId
    );
    assert.equal(
      rolledBack.body.configuration.rolledBackToVersionId,
      firstPublished.body.configuration.configurationVersionId
    );

    const concurrentDrafts = await Promise.all([
      api(fixture.baseUrl, '/api/t80/configuration/save-draft', {
        token: admin.token,
        body: {
          expectedVersion: rolledBack.body.configuration.version,
          workflowOverrides: {
            monthly_service_materials: { reminderFrequency: 'daily' }
          }
        }
      }),
      api(fixture.baseUrl, '/api/t80/configuration/save-draft', {
        token: admin.token,
        body: {
          expectedVersion: rolledBack.body.configuration.version,
          workflowOverrides: {
            monthly_service_materials: { reminderFrequency: 'every_2_days' }
          }
        }
      })
    ]);
    assert.deepEqual(
      concurrentDrafts.map(({ response }) => response.status).sort(),
      [200, 409]
    );
    const concurrentConflict = concurrentDrafts.find(
      ({ response }) => response.status === 409
    );
    assert.equal(concurrentConflict.body.error, 'T80_CONFIGURATION_VERSION_CONFLICT');
    assert.equal(concurrentConflict.body.message, '配置已由其他人员更新，请刷新后重试');
  } finally {
    await fixture.stop();
  }
});

test('T80 HTTP runs trusted attachment, receipt, independent evidence review and customer-confirming persistence', async () => {
  const fixture = await startServer();
  try {
    const customer = await login(fixture.baseUrl, 'customer');
    const service = await login(fixture.baseUrl, 'service');
    const admin = await login(fixture.baseUrl, 'admin');
    await api(fixture.baseUrl, '/api/chat/messages', {
      token: customer.token,
      body: { message: '杭州云帆科技有限公司' }
    });
    await api(fixture.baseUrl, '/api/chat/messages', {
      token: customer.token,
      body: { message: '小规模，主要业务是服务，目前已有代账公司' }
    });
    const bootstrap = await api(fixture.baseUrl, '/api/bootstrap', {
      token: admin.token,
      method: 'GET'
    });
    const task = bootstrap.body.taxTasks.find(
      (item) => item.t80Execution?.workflowId === 'invoice_application_review'
    );
    assert.ok(task?.t80Execution);

    let taskVersion = task.version;
    const transition = async (token, action, actorRole, extra = {}) => {
      const result = await api(
        fixture.baseUrl,
        '/api/t80/workflow-executions/transition',
        {
          token,
          body: {
            taskId: task.id,
            expectedVersion: taskVersion,
            action,
            actorRole,
            reason: `${action} HTTP 真实链路验证`,
            ...extra
          }
        }
      );
      assert.equal(result.response.status, 200, `${action}: ${JSON.stringify(result.body)}`);
      taskVersion = result.body.task.version;
      return result.body;
    };

    await transition(service.token, 'assign', 'invoice_operator');
    await transition(service.token, 'start', 'invoice_operator');
    await transition(service.token, 'submit_review', 'invoice_operator');
    await transition(admin.token, 'approve_review', 'reviewer');
    await transition(admin.token, 'authorize_external', 'reviewer', {
      authorizationId: 'authorization_http_receipt_chain'
    });

    const concurrentUploads = await Promise.all(
      Array.from({ length: 12 }, (_, index) => api(
        fixture.baseUrl,
        '/api/chat/attachments',
        {
          token: service.token,
          body: {
            purpose: 'execution_receipt',
            taskId: task.id,
            idempotencyKey: `t80-http-concurrent-receipt:${task.id}:${index}`,
            name: `concurrent-receipt-${index}.pdf`,
            mimeType: 'application/pdf',
            contentBase64: Buffer.from(
              `%PDF-1.4 concurrent T80 receipt ${index}`
            ).toString('base64')
          }
        }
      ))
    );
    const successfulConcurrentUploads = concurrentUploads.filter(
      (item) => item.response.status === 200
    );
    assert.equal(successfulConcurrentUploads.length, concurrentUploads.length);
    assert.equal(
      (await listFiles(fixture.uploadRoot)).length,
      successfulConcurrentUploads.length,
      'the SQLite mutation queue must retain every accepted receipt file'
    );
    const retryIndex = 0;
    const replayedUpload = await api(fixture.baseUrl, '/api/chat/attachments', {
      token: service.token,
      body: {
        purpose: 'execution_receipt',
        taskId: task.id,
        idempotencyKey: `t80-http-concurrent-receipt:${task.id}:${retryIndex}`,
        name: `concurrent-receipt-${retryIndex}.pdf`,
        mimeType: 'application/pdf',
        contentBase64: Buffer.from(
          `%PDF-1.4 concurrent T80 receipt ${retryIndex}`
        ).toString('base64')
      }
    });
    assert.equal(replayedUpload.response.status, 200, JSON.stringify(replayedUpload.body));
    assert.equal(
      replayedUpload.body.attachment.id,
      successfulConcurrentUploads[retryIndex].body.attachment.id
    );
    assert.equal(
      (await listFiles(fixture.uploadRoot)).length,
      successfulConcurrentUploads.length,
      'an accepted idempotent upload replay must not create another file'
    );

    const attachment = await api(fixture.baseUrl, '/api/chat/attachments', {
      token: service.token,
      body: {
        purpose: 'execution_receipt',
        taskId: task.id,
        idempotencyKey: `t80-http-receipt-file:${task.id}`,
        name: 'invoice-receipt.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('%PDF-1.4 fictional T80 receipt').toString('base64')
      }
    });
    assert.equal(attachment.response.status, 200);
    assert.equal(attachment.body.taskId, task.id);
    assert.match(attachment.body.sessionId, /^session_t80_receipt_[a-f0-9]{40}$/);
    assert.ok(attachment.body.attachment.id);

    const receipt = await api(fixture.baseUrl, '/api/manual-executions/receipt', {
      token: service.token,
      body: {
        taskId: task.id,
        version: taskVersion,
        businessType: 'forged_business_type',
        businessId: 'forged_business_id',
        externalSystem: '受控开票系统',
        externalTaskId: 'invoice-http-result-001',
        businessResult: 'succeeded',
        legalEffect: true,
        executedAt: new Date().toISOString(),
        receiptSummary: {
          invoice_number: 'INV-HTTP-T80-001',
          invoice_date: '2026-08-01',
          buyer_name: '虚构测试企业',
          amount_cents: 10000,
          tax_cents: 600,
          authorizationId: 'forged_authorization'
        },
        receiptFileRefs: [attachment.body.attachment.id],
        idempotencyKey: `t80-http-receipt:${task.id}`
      }
    });
    assert.equal(receipt.response.status, 200, JSON.stringify(receipt.body));
    assert.equal(receipt.body.evidence.businessType, 'invoice');
    assert.equal(receipt.body.evidence.businessId, task.id);
    assert.equal(
      receipt.body.evidence.receiptSummary.authorizationId,
      'authorization_http_receipt_chain'
    );
    assert.deepEqual(
      receipt.body.evidence.receiptFileRefs,
      [attachment.body.attachment.id]
    );
    taskVersion = receipt.body.rawTask.version;

    const reviewWithoutInspection = await api(
      fixture.baseUrl,
      '/api/manual-executions/review',
      {
        token: admin.token,
        body: {
          taskId: task.id,
          version: taskVersion,
          evidenceId: receipt.body.evidence.id,
          decision: 'approve',
          comment: '尚未下载附件即尝试复核',
          idempotencyKey: `t80-http-review-without-inspection:${receipt.body.evidence.id}`
        }
      }
    );
    assert.equal(reviewWithoutInspection.response.status, 409);
    assert.equal(
      reviewWithoutInspection.body.error,
      'T80_RECEIPT_ATTACHMENT_INSPECTION_REQUIRED'
    );

    const downloadAuthorization = await api(
      fixture.baseUrl,
      `/api/chat/attachments/${attachment.body.attachment.id}/download-authorization`,
      { token: admin.token, body: {} }
    );
    assert.equal(downloadAuthorization.response.status, 200);
    const downloaded = await fetch(
      `${fixture.baseUrl}${downloadAuthorization.body.downloadUrl}`,
      {
        signal: AbortSignal.timeout(10_000),
        headers: {
          authorization: `Bearer ${admin.token}`,
          'x-attachment-download-grant': downloadAuthorization.body.downloadGrant
        }
      }
    );
    assert.equal(downloaded.status, 200);
    assert.match(await downloaded.text(), /^%PDF-1\.4 fictional T80 receipt/);

    const review = await api(fixture.baseUrl, '/api/manual-executions/review', {
      token: admin.token,
      body: {
        taskId: task.id,
        version: taskVersion,
        evidenceId: receipt.body.evidence.id,
        decision: 'approve',
        comment: '已查看回执摘要并下载核对附件',
        idempotencyKey: `t80-http-review:${receipt.body.evidence.id}`
      }
    });
    assert.equal(review.response.status, 200, JSON.stringify(review.body));
    assert.equal(review.body.evidence.reviewStatus, 'approved');
    assert.equal(review.body.task.t80Execution.state.mainStatus, 'completed');
    assert.equal(review.body.businessObject.status, 'customer_confirming');
    assert.equal(review.body.businessCase.status, 'customer_confirming');

    const reloaded = await api(fixture.baseUrl, '/api/bootstrap', {
      token: admin.token,
      method: 'GET'
    });
    const reloadedTask = reloaded.body.taxTasks.find((item) => item.id === task.id);
    const reloadedEvidence = reloaded.body.executionEvidenceRecords.find(
      (item) => item.id === receipt.body.evidence.id
    );
    assert.equal(reloadedTask.t80Execution.state.mainStatus, 'completed');
    assert.equal(reloadedEvidence.reviewStatus, 'approved');
    assert.deepEqual(reloadedEvidence.receiptFileRefs, [attachment.body.attachment.id]);

    taskVersion = reloadedTask.version;
    const reopened = await transition(
      service.token,
      'reopen',
      'invoice_operator'
    );
    assert.equal(reopened.task.t80Execution.state.mainStatus, 'processing');
    assert.equal(reopened.businessObject.status, 'generated');
    assert.equal(reopened.businessCase.status, 'created');
    const staleCustomerConfirmation = await api(
      fixture.baseUrl,
      `/api/business-cases/${review.body.businessObject.id}/customer-confirm`,
      {
        token: customer.token,
        body: { comment: '尝试确认已重开的旧周期结果' }
      }
    );
    assert.equal(staleCustomerConfirmation.response.status, 409);
    assert.equal(
      staleCustomerConfirmation.body.error,
      'BUSINESS_CASE_CONFIRMATION_STATE_INVALID'
    );
  } finally {
    await fixture.stop();
  }
});

test('T80 pinned-version failures retain stable HTTP 409 and fail-closed messages', async () => {
  const source = await fs.readFile(path.join(backendRoot, 'server/index.js'), 'utf8');
  const workflowStatus = sourceFunction(source, 't80WorkflowHttpStatus');
  const workflowMessage = sourceFunction(source, 't80WorkflowErrorMessage');
  const versionErrors = [
    'T80_CONFIGURATION_SNAPSHOT_REQUIRED',
    'T80_WORKFLOW_VERSION_NOT_SUPPORTED',
    'T80_AGENT_CONFIG_VERSION_NOT_SUPPORTED',
    'T80_PLATFORM_TEMPLATE_VERSION_NOT_SUPPORTED',
    'T80_WORKFLOW_VERSION_MISMATCH',
    'T80_AGENT_CONFIG_VERSION_MISMATCH',
    'T80_TASK_EXECUTION_SNAPSHOT_MISMATCH'
  ];
  for (const code of versionErrors) {
    assert.equal(workflowStatus(code), 409, code);
    assert.match(workflowMessage(code), /已停止办理/, code);
  }

  const conflictStart = source.indexOf('const conflictErrors = new Set([');
  const conflictEnd = source.indexOf('const requestErrorCode =', conflictStart);
  const conflictMapping = source.slice(conflictStart, conflictEnd);
  for (const code of [
    'T80_WORKFLOW_VERSION_NOT_SUPPORTED',
    'T80_AGENT_CONFIG_VERSION_NOT_SUPPORTED',
    'T80_PLATFORM_TEMPLATE_VERSION_NOT_SUPPORTED'
  ]) assert.match(conflictMapping, new RegExp(`"${code}"`), code);
});

test('PostgreSQL T80 configuration service matches read/write permissions and optimistic locking', async () => {
  const initial = createInitialStore();
  let persisted = structuredClone(initial);
  let persistenceCount = 0;
  const loadedOrganizationIds = [];
  const repository = {
    async loadControlPlane(organizationId) {
      loadedOrganizationIds.push(organizationId);
      return structuredClone(persisted);
    },
    async persistControlPlane(_before, after) {
      assert.equal(after.settingsOwnerOrganizationId, 'tenant_demo');
      persisted = structuredClone(after);
      persistenceCount += 1;
    },
    async appendAudits() {}
  };
  const actors = {
    auditor: {
      id: 't80_auditor',
      organizationId: 'tenant_demo',
      roles: ['auditor'],
      status: 'active'
    },
    admin: {
      id: 't80_admin',
      organizationId: 'tenant_demo',
      roles: ['organization_admin'],
      status: 'active'
    }
  };
  const authService = {
    async authenticate(token) {
      const actor = actors[token];
      if (!actor) return null;
      return {
        actor,
        session: {
          id: `session_${token}`,
          organizationId: actor.organizationId,
          authenticationLevel: 'full'
        }
      };
    }
  };
  const service = new PostgresConfigurationService(repository, authService);

  const inherited = await service.execute('auditor', 'listT80Configuration', {
    organizationId: 'forged-organization'
  });
  assert.equal(inherited.ok, true);
  assert.equal(inherited.configuration.organizationId, 'tenant_demo');
  assert.equal(inherited.configuration.workflows.length, 8);
  assert.equal(inherited.configuration.agents.length, 8);
  assert.equal(persistenceCount, 1);
  assert.deepEqual(loadedOrganizationIds, ['tenant_demo']);

  const repeatedRead = await service.execute('auditor', 'listT80Configuration');
  assert.equal(repeatedRead.ok, true);
  assert.equal(repeatedRead.configuration.version, inherited.configuration.version);
  assert.equal(persistenceCount, 1);
  assert.deepEqual(loadedOrganizationIds, ['tenant_demo', 'tenant_demo']);

  await assert.rejects(
    () => service.execute('auditor', 'saveT80ConfigurationDraft', {
      expectedVersion: inherited.configuration.version
    }),
    (error) => error.code === 'PERMISSION_DENIED' && error.httpStatus === 403
  );

  const draft = await service.execute('admin', 'saveT80ConfigurationDraft', {
    expectedVersion: inherited.configuration.version,
    workflowOverrides: {
      monthly_service_materials: { reminderFrequency: 'daily' }
    }
  });
  assert.equal(draft.configuration.version, 2);

  await assert.rejects(
    () => service.execute('admin', 'saveT80ConfigurationDraft', {
      expectedVersion: inherited.configuration.version
    }),
    (error) => (
      error.code === 'T80_CONFIGURATION_VERSION_CONFLICT'
      && error.httpStatus === 409
    )
  );
});

test('PostgreSQL T80 writes translate application_settings CAS conflicts to the stable T80 conflict', async () => {
  const store = createInitialStore();
  const repository = {
    async loadControlPlane(organizationId) {
      assert.equal(organizationId, 'tenant_demo');
      return structuredClone(store);
    },
    async persistControlPlane(_before, after) {
      assert.equal(after.settingsOwnerOrganizationId, 'tenant_demo');
      const error = new Error('STORE_VERSION_CONFLICT');
      error.code = 'STORE_VERSION_CONFLICT';
      error.httpStatus = 409;
      throw error;
    },
    async appendAudits() {}
  };
  const service = new PostgresConfigurationService(repository, {
    async authenticate() {
      return {
        actor: {
          id: 't80_admin',
          organizationId: 'tenant_demo',
          roles: ['organization_admin'],
          status: 'active'
        },
        session: {
          id: 'session_admin',
          organizationId: 'tenant_demo',
          authenticationLevel: 'full'
        }
      };
    }
  });

  await assert.rejects(
    () => service.execute('admin', 'saveT80ConfigurationDraft', {
      expectedVersion: 1,
      workflowOverrides: {
        monthly_service_materials: { reminderFrequency: 'daily' }
      }
    }),
    (error) => (
      error.code === 'T80_CONFIGURATION_VERSION_CONFLICT'
      && error.httpStatus === 409
    )
  );
});

async function login(baseUrl, username) {
  const result = await api(baseUrl, '/api/auth/login', {
    body: await withLoginCaptcha(baseUrl, {
      username,
      password: passwords[username]
    })
  });
  assert.equal(result.response.status, 200);
  assert.equal(result.body.ok, true);
  return result.body.user;
}

async function api(baseUrl, requestPath, {
  token,
  method = 'POST',
  body
} = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  let response;
  try {
    response = await fetch(`${baseUrl}${requestPath}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000)
    });
  } catch (error) {
    throw new Error(`${method} ${requestPath} failed: ${error.message}`, {
      cause: error
    });
  }
  return { response, body: await response.json() };
}

async function startServer() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 't80-configuration-api-'));
  const uploadRoot = path.join(tempDir, 'uploads');
  const port = await reserveFreePort();
  const stderr = [];
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: backendRoot,
    env: {
      ...process.env,
      PORT: String(port),
      SQLITE_DATABASE_PATH: path.join(tempDir, 't80.sqlite'),
      UPLOAD_ROOT: uploadRoot,
      CUSTOMER_INITIAL_PASSWORD: passwords.customer,
      SERVICE_INITIAL_PASSWORD: passwords.service,
      ADMIN_INITIAL_PASSWORD: passwords.admin,
      TOKEN_SECRET: 't80-api-test-secret-not-for-production',
      LOCAL_ATTACHMENT_DOWNLOAD_SIGNING_KEY: 't80-local-download-test-key-1234567890',
      API_EXECUTION_ENABLED: 'false',
      PROVIDER_EXECUTION_ENV: 'sandbox',
      MODEL_PROVIDER: 'disabled',
      MODEL_GATEWAY_ENABLED: 'false',
      DEEPSEEK_API_KEY: '',
      LOG_LEVEL: 'info'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stderr.on('data', (chunk) => stderr.push(chunk.toString()));
  try {
    await waitForServer(port, child, stderr);
  } catch (error) {
    await terminateChild(child);
    await fs.rm(tempDir, { recursive: true, force: true });
    throw error;
  }
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    uploadRoot,
    async stop() {
      await terminateChild(child);
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  };
}

async function listFiles(root) {
  const files = [];
  async function visit(directory) {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(target);
      else if (entry.isFile()) files.push(target);
    }
  }
  await visit(root);
  return files;
}

function sourceFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, name);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) {
      const declaration = source.slice(start, index + 1);
      return Function(`return (${declaration});`)();
    }
  }
  throw new Error(`FUNCTION_SOURCE_INCOMPLETE:${name}`);
}

async function terminateChild(child) {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const forceTimer = setTimeout(() => child.kill('SIGKILL'), 12000);
  forceTimer.unref();
  await exited;
  clearTimeout(forceTimer);
}

async function waitForServer(port, child, stderr) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(
        `server exited before startup with code ${child.exitCode}: ${stderr.join('').slice(-1000)}`
      );
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health/live`);
      if (response.ok) return;
    } catch {
      // Wait for the isolated server to finish starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server did not start in time: ${stderr.join('').slice(-1000)}`);
}

async function reserveFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}
