import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const checks = [];

const roleFiles = {
  customer: [
    'src/components/client/client-conversation-panel.tsx',
    'src/components/client/customer-workspace.tsx',
    'src/components/client/customer-workspace-panels.tsx',
    'src/lib/customer-api.ts',
    'src/components/task-os/task-os-shell.tsx'
  ],
  operator: [
    'src/components/workbench/operator-server-workspace.tsx',
    'src/lib/workflow-api.ts',
    'src/components/task-os/task-os-shell.tsx'
  ],
  admin: [
    'src/components/admin/agency-server-workspace.tsx',
    'src/components/admin/agency-settings-home.tsx',
    'src/components/admin/agency-settings-presentation.ts',
    'src/components/admin/agency-overview-workspace.tsx',
    'src/components/workspace/workspace-navigation.ts',
    'src/components/admin/admin-projection.tsx',
    'src/lib/org-operations-api.ts',
    'src/components/task-os/task-os-shell.tsx'
  ],
  platform: [
    'src/components/workspace/workspace-navigation.ts',
    'src/components/platform/platform-projection.tsx',
    'src/components/platform/platform-workspace-shell.tsx',
    'src/components/platform/platform-workspaces.tsx',
    'src/components/platform/platform-inspection-dialog.tsx',
    'src/components/platform/platform-inspection-view.tsx',
    'src/components/task-os/task-os-shell.tsx'
  ]
};

const forbiddenUserVisibleCopy = [
  '自动完成开票',
  '自动完成申报',
  '自动完成做账',
  '无需审核自动开票',
  '无需审核自动申报',
  '无需审核自动做账',
  '全流程无人化',
  'AI 替代会计',
  '允许真实执行：是',
  '已接入生产群',
  '自动写入账套',
  '自动提交税局',
  'production_enabled',
  'realExecutionAllowed'
];

const forbiddenOperatorEngineeringCopy = [
  'BusinessCommand',
  'ExecutionRecord',
  'directExecution',
  'Agent Runtime',
  'Workflow OS',
  'Task OS'
];

const forbiddenAccountingResultCopy = [
  '模拟入账成功',
  '前端入账成功',
  '前端模拟入账',
  '自动写入总账',
  '自动生成正式报表'
];

const roleSources = Object.fromEntries(
  await Promise.all(
    Object.entries(roleFiles).map(async ([role, files]) => [
      role,
      (await Promise.all(files.map((file) => readText(file)))).join('\n')
    ])
  )
);

const userVisibleSource = await collectSourceText(['app', 'src/components']);

checkRole('企业客户页回答提交事项', 'customer', ['输入咨询、开票要求或资料说明', '上传资料', '事项进度', '确认结果']);
checkRole('企业客户页回答咨询、上传和人工转接入口', 'customer', ['咨询与提交资料', '输入咨询', '上传资料', '转人工']);
checkRole('企业客户页回答补资料与进度', 'customer', ['待补充资料', '事项进度', '等待负责人复核']);
checkRole('企业客户页回答结果确认与异议', 'customer', ['确认结果', '提出异议', '异议原因']);

checkRole('财税人员页回答直接处理路径', 'operator', ['今日工作', '事项队列', '接单', '开始处理', '关闭工单']);
checkRole('财税人员页回答客户账套状态', 'operator', ['客户账套', '正式凭证', '总账', '报表']);
checkRole('财税人员页回答资料与补资料', 'operator', ['资料', '上传办理回执', '收集资料']);
checkRole('财税人员页回答凭证复核', 'operator', ['凭证草稿', '提交主管审核', '发起入账审批']);
checkRole('财税人员页回答今日核心指标', 'operator', ['待处理', 'AI 建议', '入账审批']);
checkRole('财税人员页回答 AI 审核完整动作', 'operator', ['AI 建议', '采纳建议', '修改后采纳', '提交主管审核']);
checkRole('财税人员页回答入账结果反馈', 'operator', ['正式凭证', '总账', '报表']);
checkRole('财税人员页回答客户反馈', 'operator', ['发送回复', '回复已发送给客户', '人工跟进']);
checkRole('财税人员页回答主管确认和回执', 'operator', ['主管审核', '驳回', '提交回执复核', '回执复核']);
checkRole('财税人员页回答账套数据处理', 'operator', ['客户账套', '凭证', '报表', '入账审批']);

checkRole('机构管理员页回答经营首页', 'admin', ['机构管理后台', "label: '首页'", '服务客户', '待处理事项', '待审批']);
checkRole('机构管理员页回答客户关注状态', 'admin', ['客户管理', '客户列表', '负责人', '进度', '新增客户']);
checkRole('机构管理员页回答人员调度', 'admin', ["label: '人员'", '团队负荷', '客户', '待办', '风险']);
checkRole('机构管理员页回答风险确认交付', 'admin', ["label: '待确认'", '风险中心', '异常事项', '确认处理结果', '统一审批入口', '核对证据和审批仍在对应业务详情中完成']);
checkRole('机构管理员页回答业务服务管理', 'admin', ["label: '设置'", '配置向导', '选择 AI 协助范围', 'AI 先准备', '改为人工办理', '使用 AI 协助']);
checkRole('机构管理员页回答审批来源', 'admin', ['正式账务办理', '业务办理']);
check(
  '机构管理员页隐藏配置审计型内容',
  [
    '服务保障',
    '交付准备完成度',
    '操作留痕',
    '最近经营动作',
    '风险交付',
    '入口待补齐',
    '暂停接待',
    '暂停触达',
    '健康度',
    '兼职',
    '今日经营概览',
    '老板操作台',
    '今日必须决策',
    '需要老板拍板',
    '未生成',
    'AI帮助团队释放产能',
    '费用口径'
  ].every((phrase) => !roleSources.admin.includes(phrase))
);

checkRole('平台页使用经营运营导向的核心工作区', 'platform', [
  "label: '首页'", "label: '机构'", "label: '套餐与额度'", "label: '风险'", "label: '平台设置'",
  '今日经营', '服务质量', '外部服务与政策', '通知'
]);
checkRole('平台页按 T84 五个业务入口分组', 'platform', ['首页', '机构', '套餐与额度', '风险', '平台设置']);
checkRole('平台今日经营回答经营、服务、风险和审批重点', 'platform', [
  '机构总数', '企业客户', '待跟进机构', '运营待办',
  '平台行动队列', '运行概况'
]);
checkRole('平台页提供受控正式界面预览', 'platform', ['只读查看机构', '预览工作界面', '访问原因', '机构经营', '财税工作台', '企业客户']);
checkRole('平台页保留机构生命周期动作', 'platform', ['transitionOrganizationLifecycle', '冻结机构', '恢复机构']);
checkRole('平台设置保留操作记录筛选', 'platform', ['影响范围', '从哪天开始']);
check(
  '平台运营页不暴露模型探针和跨机构账务导入',
  ['运行探针', '模型可用性', '期初余额', '创建导入任务'].every((phrase) => !roleSources.platform.includes(phrase))
);
check('平台页移除旧长页面渲染', !roleSources.platform.includes('<PlatformOperationsOverview'));

check(
  'P7 禁止用户可见误导文案',
  forbiddenUserVisibleCopy.every((phrase) => !containsUserVisibleCopy(userVisibleSource, phrase))
);

check(
  'P7 财税人员页面禁止工程术语',
  forbiddenOperatorEngineeringCopy.every((phrase) => !containsUserVisibleCopy(roleSources.operator, phrase))
);

check(
  'P7 禁止前端模拟入账结果文案',
  forbiddenAccountingResultCopy.every((phrase) => !containsUserVisibleCopy(roleSources.operator, phrase))
);

check(
  'P7 外部真实执行只表达为否',
  userVisibleSource.includes('外部服务状态')
  && userVisibleSource.includes('安全禁用')
  && userVisibleSource.includes('不开放真实调用')
  && !userVisibleSource.includes('是否允许真实执行：是')
);

const failed = checks.filter((item) => !item.passed);

if (failed.length > 0) {
  console.error('P7 UX acceptance guard failed:');
  for (const item of failed) console.error(`- ${item.name}`);
  process.exit(1);
}

console.log(`P7 UX acceptance guard passed: ${checks.length}/${checks.length}`);

function checkRole(name, role, tokens) {
  const source = roleSources[role] ?? '';
  check(name, tokens.every((token) => source.includes(token)));
}

function check(name, passed) {
  checks.push({ name, passed: Boolean(passed) });
}

async function readText(relativePath) {
  return fs.readFile(path.join(root, relativePath), 'utf8');
}

async function collectSourceText(relativeRoots) {
  const chunks = [];
  for (const relativeRoot of relativeRoots) {
    await walk(path.join(root, relativeRoot), chunks);
  }
  return chunks.join('\n');
}

async function walk(directory, chunks) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await walk(fullPath, chunks);
      continue;
    }

    if (!entry.isFile() || !['.ts', '.tsx', '.js', '.jsx'].includes(path.extname(entry.name))) continue;
    chunks.push(await fs.readFile(fullPath, 'utf8'));
  }
}

function containsUserVisibleCopy(source, phrase) {
  if (/^[A-Za-z0-9_]+$/.test(phrase)) {
    return extractStringLiterals(source).some((literal) => literal.includes(phrase));
  }
  return source.includes(phrase);
}

function extractStringLiterals(source) {
  const literals = [];
  const pattern = /(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
  for (const match of source.matchAll(pattern)) {
    literals.push(match[2]);
  }
  return literals;
}
