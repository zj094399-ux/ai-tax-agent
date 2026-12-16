export type WorkspaceNavigationGroup<T extends string> = {
  id: string;
  label: string;
  targets: readonly T[];
  targetLabels?: Partial<Record<T, string>>;
};

export type OperatorNavigationTarget = 'today' | 'all' | 'ai_review' | 'posting' | 'books' | 'results' | 'exceptions' | 'records';
export type AgencyNavigationTarget = 'overview' | 'customers' | 'team' | 'data' | 'risk' | 'approvals' | 'billing' | 'settings_home' | 'ai' | 'rules' | 'knowledge' | 'memory' | 'wecom';
export type PlatformNavigationTarget = 'overview' | 'tenants' | 'billing' | 'ai' | 'channels' | 'pilot' | 'imports' | 'tenant_config' | 'templates' | 'knowledge' | 'lifecycle' | 'health' | 'audit';

const targetLabels: Record<OperatorNavigationTarget | AgencyNavigationTarget | PlatformNavigationTarget, string> = {
  today: '今日任务',
  ai_review: '待复核',
  exceptions: '异常',
  all: '全部任务',
  books: '客户账套',
  results: '交付结果',
  posting: '待执行事项',
  records: '操作记录',
  overview: '首页',
  customers: '企业客户',
  team: '人员',
  data: '数据与收费',
  risk: '风险中心',
  approvals: '待确认',
  billing: '套餐与额度',
  settings_home: '配置向导',
  ai: '服务配置',
  rules: '服务内容',
  knowledge: '财税知识',
  memory: '沟通偏好',
  wecom: '企业微信',
  tenants: '机构管理',
  channels: '连接与风险',
  pilot: '内部演练记录',
  imports: '外部服务与政策',
  tenant_config: '机构页面',
  templates: '服务标准',
  lifecycle: '数据保存与清理',
  health: '通知',
  audit: '设置概览'
};

export const operatorPrimaryNavigation: readonly WorkspaceNavigationGroup<OperatorNavigationTarget>[] = [
  { id: 'today', label: '今日任务', targets: ['today'] },
  { id: 'review', label: '待复核', targets: ['ai_review'] },
  { id: 'exception', label: '异常', targets: ['exceptions'] },
  { id: 'all', label: '全部', targets: ['all'] }
];

export const agencyPrimaryNavigation: readonly WorkspaceNavigationGroup<AgencyNavigationTarget>[] = [
  { id: 'home', label: '首页', targets: ['overview'] },
  { id: 'customers', label: '企业客户', targets: ['customers'] },
  { id: 'approval', label: '待确认', targets: ['approvals', 'risk'] },
  { id: 'team', label: '人员', targets: ['team'] },
  {
    id: 'settings',
    label: '设置',
    targets: ['settings_home', 'ai', 'rules', 'knowledge', 'wecom', 'data'],
    targetLabels: { settings_home: '配置向导', ai: '服务配置', rules: '服务内容', knowledge: '专业知识', data: '数据与收费' }
  }
];

export const platformPrimaryNavigation: readonly WorkspaceNavigationGroup<PlatformNavigationTarget>[] = [
  { id: 'home', label: '首页', targets: ['overview'] },
  { id: 'organizations', label: '机构', targets: ['tenants'] },
  { id: 'plans', label: '套餐与额度', targets: ['billing'] },
  { id: 'risk', label: '风险', targets: ['channels'] },
  {
    id: 'settings',
    label: '平台设置',
    targets: ['audit', 'tenant_config', 'templates', 'knowledge', 'health'],
    targetLabels: {
      audit: '设置概览',
      tenant_config: '机构页面',
      templates: '服务标准',
      knowledge: '财税知识',
      health: '通知'
    }
  }
];

export function workspaceTargetLabel(target: string): string {
  return targetLabels[target as keyof typeof targetLabels] || target;
}
