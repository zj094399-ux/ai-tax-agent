import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const [workspace, api, backend, contract] = await Promise.all([
  read('src/components/admin/agency-server-workspace.tsx'),
  read('src/lib/org-operations-api.ts'),
  read('../backend/server/org-operations/service.js'),
  read('../../packages/api-contract/openapi.yaml')
]);

const checks = [];
check('客户承接与交接使用正式后端状态机', [
  'transitionEnterpriseCustomerLifecycle',
  '资料与交接',
  '服务启动确认',
  '交接清单',
  '确认服务启动'
].every((token) => workspace.includes(token)));
check('客户详情按服务概况、资料与交接、进度、合同与收费组织', [
  '服务概况',
  '资料与交接',
  '进度',
  '合同与收费',
  '<BillingPanel {...props} customer={props.customer} />'
].every((token) => workspace.includes(token))
  && !['承接交接', '服务分配', '周期资料'].some((token) => workspace.includes(`>${token}</Tab>`)));
check('服务启动必须满足负责人、五项确认和必需资料核验',
  workspace.includes('Object.values(confirmations).every(Boolean)')
  && workspace.includes("['verified', 'not_required'].includes(item.status)")
  && backend.includes('assertCustomerReadyForService'));
check('周期计划不再假设所有客户均按月申报', [
  'serviceCadence',
  'filingRequired',
  '本期需要申报',
  'quarterly',
  'ad_hoc'
].every((token) => workspace.includes(token)));
check('资料状态覆盖待核验、退回补充和归档', [
  'pending_verification',
  '退回补充',
  'archived',
  '已归档'
].every((token) => `${workspace}\n${api}`.includes(token)));
check('异常事项支持完整确认生命周期', [
  'actOnEnterpriseServiceException',
  '登记异常',
  '分配负责人',
  '等待客户',
  '提交处理结果',
  '确认处理结果',
  '关闭异常',
  '重新打开'
].every((token) => workspace.includes(token)));
check('异常登记、处理结果和重新打开均要求证据',
  workspace.includes('操作证据编号')
  && workspace.includes("!actionEvidenceRef.trim()")
  && backend.includes('SERVICE_EXCEPTION_EVIDENCE_REQUIRED'));
check('高风险异常与危险客户状态使用明确二次确认',
  workspace.includes("window.confirm(`${action.label}后将影响该客户后续服务")
  && workspace.includes("window.confirm(action === 'close'"));
check('页面不显示截止时间或倒计时',
  !/完成截止|到期时间|倒计时/.test(workspace));
check('前端只消费后端事实且处理版本冲突', [
  "'/api/org/customers/lifecycle/transition'",
  "'/api/org/customers/exceptions/action'",
  'STORE_VERSION_CONFLICT',
  'credentials:'
].every((token) => api.includes(token)));
check('OpenAPI 声明 V2 P1 新接口', [
  '/api/org/customers/lifecycle/transition:',
  '/api/org/customers/exceptions/action:'
].every((token) => contract.includes(token)));
check('前端没有新增正式账务写入或外部执行',
  !workspace.includes('/api/accounting/')
  && !workspace.includes('external.execute'));

const failed = checks.filter((item) => !item.passed);
if (failed.length) {
  console.error('V2 P1 main-chain frontend validation failed:');
  failed.forEach((item) => console.error(`- ${item.name}`));
  process.exit(1);
}
console.log(`V2 P1 main-chain frontend validation passed: ${checks.length}/${checks.length}`);

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}

async function read(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}
