import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const api = fs.readFileSync(path.join(frontendRoot, 'src/lib/agency-api.ts'), 'utf8');
const workspace = fs.readFileSync(
  path.join(frontendRoot, 'src/components/admin/agency-server-workspace.tsx'),
  'utf8'
);
const importer = fs.readFileSync(
  path.join(frontendRoot, 'src/components/admin/customer-batch-import-workspace.tsx'),
  'utf8'
);
const csv = fs.readFileSync(path.join(frontendRoot, 'src/lib/customer-import-csv.ts'), 'utf8');

for (const required of [
  "'/api/org/imports/preflight'",
  "'/api/org/imports/commit'",
  "'/api/org/imports/list'",
  'confirmationText',
  'idempotencyKey',
  'preflightHash',
  'CustomerImportPreflight'
]) {
  assert.ok(api.includes(required), `customer import API contract is missing: ${required}`);
}

for (const required of [
  'CustomerBatchImportWorkspace',
  '批量导入',
  'showImport',
  'onImported'
]) {
  assert.ok(workspace.includes(required), `customer management integration is missing: ${required}`);
}

for (const required of [
  '下载导入模板',
  '选择 CSV 文件',
  '选择统一负责人',
  '检查导入内容',
  '确认导入',
  '只显示一次',
  '下载账号清单',
  '第',
  '页'
]) {
  assert.ok(importer.includes(required), `customer import workflow is missing: ${required}`);
}

assert.match(importer, /confirmationText\s*!==\s*'确认导入'/, 'commit must require the explicit confirmation phrase');
assert.ok(importer.includes('accept=".csv,text/csv"'), 'the file input must only advertise the supported CSV format');
assert.ok(importer.includes('密码不会显示在预检表格中'), 'the optional password column must remain hidden during preflight');
assert.ok(!importer.includes('localStorage'), 'one-time credentials must never be persisted in localStorage');
assert.ok(!importer.includes('sessionStorage'), 'one-time credentials must never be persisted in sessionStorage');
assert.ok(!importer.includes('导入成功，请稍后查看'), 'the UI must not claim asynchronous placeholder success');

for (const required of [
  '企业名称',
  '联系人',
  '登录账号',
  '初始密码',
  'parseCustomerImportCsv',
  'buildCustomerImportTemplate'
]) {
  assert.ok(csv.includes(required), `CSV contract is missing: ${required}`);
}

console.log('T74-A customer import validation passed: API, CSV, preflight, confirmation, pagination and one-time credentials are present.');
