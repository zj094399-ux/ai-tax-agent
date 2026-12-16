import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => {
  const target = path.join(root, relative);
  return fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
};

const api = read('src/lib/t80-configuration-api.ts');
const view = read('src/components/admin/agency-standard-configuration-center.tsx');
const workspace = read('src/components/admin/agency-server-workspace.tsx');
const knowledgeAndRulesWorkspace = read('src/components/admin/agency-knowledge-and-rules-workspace.tsx');
const agencyApi = read('src/lib/agency-api.ts');
const operatorWorkspace = read('src/components/workbench/operator-server-workspace.tsx');
const packageJson = JSON.parse(read('package.json'));

const workflowEditableFields = [
  'responsibilityRoles',
  'reminderFrequency',
  'serviceDeadlineDays',
  'notificationChannels',
  'lowRiskNodes'
];
const agentEditableFields = [
  'organizationKnowledgeIds',
  'callQuota'
];
const protectedFields = [
  'protectedControls',
  'humanReviewPoints',
  'independentReviewPoints',
  'externalAuthorization',
  'receiptRequirements',
  'auditFields',
  'accountingServiceOnly',
  'noSelfReview',
  'tenantIsolation'
];

const checks = [
  ['独立 typed client 覆盖 T80 配置契约', () => {
    for (const typeName of [
      'T80TenantConfiguration',
      'T80WorkflowConfiguration',
      'T80AgentConfiguration',
      'T80WorkflowOverride',
      'T80AgentOverride',
      'T80ConfigurationApiError'
    ]) {
      assert.match(api, new RegExp(`(?:type|class) ${typeName}\\b`));
    }
    for (const endpoint of [
      '/api/t80/configuration/list',
      '/api/t80/configuration/save-draft',
      '/api/t80/configuration/publish',
      '/api/t80/configuration/rollback'
    ]) {
      assert.match(api, new RegExp(endpoint.replaceAll('/', '\\/')));
    }
  }],
  ['日常界面只保留保存与应用，且均携带 expectedVersion', () => {
    assert.match(api, /saveT80ConfigurationDraft[\s\S]*expectedVersion: number/);
    assert.match(api, /publishT80Configuration[\s\S]*expectedVersion: number/);
    assert.match(api, /rollbackT80Configuration[\s\S]*expectedVersion: number/);
    assert.match(view, /saveT80ConfigurationDraft\([\s\S]*expectedVersion: configuration\.version/);
    assert.match(view, /publishT80Configuration\([\s\S]*expectedVersion: configuration\.version/);
    assert.doesNotMatch(view, /rollbackT80Configuration\(/);
  }],
  ['草稿构建仅输出机构白名单字段', () => {
    assert.match(view, /function buildT80DraftPayload\(/);
    for (const field of [...workflowEditableFields, ...agentEditableFields]) {
      assert.match(view, new RegExp(`\\b${field}\\b`));
    }
    assert.match(view, /T80_WORKFLOW_EDITABLE_FIELDS/);
    assert.match(view, /T80_AGENT_EDITABLE_FIELDS/);
  }],
  ['受保护字段有稳定只读呈现', () => {
    assert.match(view, /function ProtectedConfigurationPanel\(/);
    assert.match(view, /aria-readonly="true"/);
    assert.match(view, /固定执行规则/);
    for (const field of protectedFields) {
      assert.match(view, new RegExp(`\\b${field}\\b`));
    }
  }],
  ['八条流程和八类 Agent 均从真实配置呈现', () => {
    assert.match(view, /configuration\.workflows\.map/);
    assert.match(view, /configuration\.agents\.map/);
    assert.match(view, /标准服务流程/);
    assert.match(view, /智能服务/);
    assert.doesNotMatch(view, /mock|fixture|demoData/i);
  }],
  ['完整处理加载、空、失败重试与无权限', () => {
    for (const text of [
      '正在加载标准服务流程',
      '尚未提供标准服务流程',
      '标准配置暂时无法加载',
      '重新加载',
      '当前账号无权管理标准配置'
    ]) {
      assert.match(view, new RegExp(text));
    }
    assert.match(api, /isT80ConfigurationForbidden/);
  }],
  ['智能服务对知识、额度和外部服务费用给出准确安全禁用原因', () => {
    for (const readiness of [
      'safely_disabled_pending_published_knowledge',
      'safely_disabled_pending_call_quota',
      'safely_disabled_pending_supplier_budget',
      'available_for_safe_preparation'
    ]) {
      assert.match(api, new RegExp(readiness));
    }
    assert.match(view, /当前智能服务不可用/);
    assert.match(view, /暂无已发布知识/);
    assert.match(view, /可用次数为 0/);
    assert.match(view, /外部服务费用上限为 0/);
    assert.match(view, /费用上限由平台维护/);
    assert.match(view, /data-readiness=/);
    assert.doesNotMatch(view, /disabled=\{safelyDisabled\}/);
  }],
  ['409 冲突会刷新后端最新配置', () => {
    assert.match(api, /T80_CONFIGURATION_VERSION_CONFLICT/);
    assert.match(api, /status === 409/);
    assert.match(api, /isT80ConfigurationConflict/);
    assert.match(view, /await load\('conflict'\)/);
    assert.match(view, /其他管理员刚刚更新了设置，已刷新为最新内容/);
  }],
  ['应用确认明确不改写已开始任务，历史仅在高级审计只读呈现', () => {
    assert.match(view, /确认将当前设置应用到后续新任务[\s\S]*已开始任务和历史记录不会改写/);
    assert.match(view, /releaseHistory/);
    assert.match(view, /data-governance-level="advanced-readonly"/);
    assert.match(view, /aria-readonly="true"/);
  }],
  ['机构工作规则入口切换到 T80 专用组件', () => {
    assert.match(workspace, /AgencyKnowledgeAndRulesWorkspace/);
    assert.match(knowledgeAndRulesWorkspace, /AgencyStandardConfigurationCenter/);
    assert.doesNotMatch(workspace, /AgencyWorkRuleStudio/);
    assert.match(workspace, /workspace === 'rules'[\s\S]*<AgencyKnowledgeAndRulesWorkspace/);
  }],
  ['T80 真实回执入口受权威执行状态和当前责任人约束', () => {
    assert.match(agencyApi, /export type BackendT80WorkflowExecution\b/);
    assert.match(agencyApi, /configurationSnapshot\?: BackendT80ConfigurationSnapshot/);
    assert.match(agencyApi, /t80Execution\?: BackendT80WorkflowExecution/);
    assert.match(operatorWorkspace, /function isT80ReceiptReady\(/);
    for (const expression of [
      /state\.mainStatus === 'processing'/,
      /state\.reviewStatus === 'approved'/,
      /state\.owner\?\.userId === currentUserId/,
      /!state\.receiptId/,
      /state\?\.authorizationStatus === 'approved'/,
      /state\.externalAuthorizationId/,
      /state\?\.accountingServiceWriteId/,
      /entry\.id === t80ReceiptId/
    ]) assert.match(operatorWorkspace, expression);
  }],
  ['T80 六条回执流程从 workflowId 派生业务类型和完整字段', () => {
    const workflowMappings = {
      customer_acceptance_handover: 'customer_handover',
      invoice_application_review: 'invoice',
      bookkeeping_review_posting: 'bookkeeping',
      filing_authorization_receipt: 'tax_filing',
      employee_departure_transfer: 'responsibility_transfer',
      customer_pause_termination_archive: 'service_archive'
    };
    for (const [workflowId, businessType] of Object.entries(workflowMappings)) {
      assert.match(operatorWorkspace, new RegExp(`${workflowId}: '${businessType}'`));
    }
    assert.match(operatorWorkspace, /receiptBusinessType\(task\)/);
    assert.match(operatorWorkspace, /task\.t80Execution\?\.workflowId/);
    assert.match(
      operatorWorkspace,
      /if \(workflowId\) return T80_RECEIPT_BUSINESS_TYPE_BY_WORKFLOW\[workflowId\] \|\| '';/
    );
    for (const field of [
      'invoice_number',
      'period',
      'ledger_balanced',
      'handover_record_ref',
      'confirmed_parties',
      'responsibility_inventory_ref',
      'outgoing_owner',
      'incoming_owner',
      'service_decision_ref',
      'effective_date',
      'open_items_ref',
      'archive_record_ref'
    ]) assert.match(operatorWorkspace, new RegExp(`\\b${field}\\b`));
  }],
  ['T80 回执强制真实附件与法律业务效果人工确认', () => {
    assert.match(operatorWorkspace, /\(\(isT80Task \|\| businessType !== 'bookkeeping'\) && !receiptFile\)/);
    assert.match(operatorWorkspace, /已核对并确认该回执产生真实法律\/业务效果/);
    assert.match(operatorWorkspace, /legalEffect: isT80Task \? legalEffectConfirmed : false/);
    assert.match(operatorWorkspace, /isT80Task && !legalEffectConfirmed/);
    assert.match(operatorWorkspace, /!effectiveExternalSystem/);
    assert.match(operatorWorkspace, /!externalTaskId/);
    assert.match(operatorWorkspace, /externalSystem: effectiveExternalSystem/);
    assert.match(operatorWorkspace, /externalTaskId,/);
  }],
  ['T80 回执确认只提供通过并支持单人或多人机构', () => {
    assert.match(operatorWorkspace, /const reviewDecisionForSubmission = isT80Task \? 'approve' : reviewDecision/);
    assert.match(operatorWorkspace, /单人机构可由当前负责人确认/);
    assert.match(operatorWorkspace, /确认回执/);
    assert.match(operatorWorkspace, /!isT80Task[\s\S]*setReviewDecision\('reject'\)/);
    assert.match(operatorWorkspace, /evidence\.receiptSummary/);
    assert.match(operatorWorkspace, /evidence\.externalSystem/);
    assert.match(operatorWorkspace, /evidence\.externalTaskId/);
    assert.match(operatorWorkspace, /evidenceReceiptFileRefs/);
    assert.match(operatorWorkspace, /downloadCustomerAttachment/);
    assert.match(operatorWorkspace, /allT80ReceiptAttachmentsInspected/);
  }],
  ['T80 静态验收纳入前端总检查', () => {
    assert.equal(
      packageJson.scripts['validate:t80-standard-configuration'],
      'node scripts/validate-t80-standard-configuration.mjs'
    );
    assert.match(packageJson.scripts.check, /validate:t80-standard-configuration/);
  }]
];

const failures = [];
for (const [name, run] of checks) {
  try {
    run();
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
  }
}

if (failures.length) {
  console.error(`T80 standard configuration validation failed: ${failures.length}/${checks.length}`);
  failures.forEach((failure) => console.error(`- ${failure}`));
  process.exitCode = 1;
} else {
  console.log(`T80 standard configuration validation passed: ${checks.length}/${checks.length}`);
}
