import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const api = read('src/lib/platform-api.ts');
const rollout = read('src/components/platform/platform-rollout-center.tsx');
const pilot = read('src/components/platform/platform-task-state-pilot.tsx');
const e2e = read('e2e/t53-controlled-v2-pilot-e2e.mjs');
const packageJson = JSON.parse(read('package.json'));

const checks = [
  {
    name: 'API 类型识别 V2 试点能力和单机构启用状态',
    run() {
      assert.match(api, /taskStateV2CapabilityId\?: PlatformTaskStatePilotCapability/);
      assert.match(api, /internalPilotEnrollment: 'active' \| 'inactive'/);
      assert.match(api, /'internal_pilot'/);
    }
  },
  {
    name: 'V2 试点能力强制使用单机构模式',
    run() {
      assert.match(rollout, /isTaskStateV2PilotFeature/);
      assert.match(rollout, /type="radio"/);
      assert.match(rollout, /内部试点必须且只能选择一个机构/);
    }
  },
  {
    name: '发布确认明确双人审批和新任务边界',
    run() {
      assert.match(rollout, /必须由另一名平台管理员完成发布/);
      assert.match(rollout, /只影响发布后新创建的任务/);
      assert.match(rollout, /不会启用外部服务/);
    }
  },
  {
    name: '内部试点观察页显示受控启用状态',
    run() {
      assert.match(pilot, /内部试点已启用/);
      assert.match(pilot, /尚未启用内部试点/);
      assert.match(pilot, /不代表允许生产办理/);
    }
  },
  {
    name: '真实浏览器覆盖草稿、提交和自审入口禁用',
    run() {
      assert.match(e2e, /保存草稿/);
      assert.match(e2e, /提交审核/);
      assert.match(e2e, /等待另一名管理员/);
      assert.match(e2e, /isDisabled/);
      assert.match(e2e, /另一名管理员/);
      assert.doesNotMatch(e2e, /productionSuccessSimulated:\s*true/);
    }
  },
  {
    name: '前端完整检查与专项 E2E 包含 T53',
    run() {
      assert.match(packageJson.scripts.check, /validate:t53-controlled-v2-pilot/);
      assert.equal(packageJson.scripts['e2e:t53'], 'node e2e/t53-controlled-v2-pilot-e2e.mjs');
    }
  }
];

const failures = [];
for (const check of checks) {
  try {
    check.run();
  } catch (error) {
    failures.push(`${check.name}: ${error.message}`);
  }
}

if (failures.length) {
  console.error(`T53 controlled V2 pilot validation failed: ${failures.length}/${checks.length}`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`T53 controlled V2 pilot validation passed: ${checks.length}/${checks.length}`);
}
