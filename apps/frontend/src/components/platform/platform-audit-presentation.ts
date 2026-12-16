const exactActionLabels: Record<string, string> = {
  'platform:inspection_started': '开始检查机构',
  'platform:inspection_read': '查看机构检查结果',
  'platform:inspection_ended': '结束机构检查',
  'platform:tenant:status_updated': '修改机构状态',
  'platform:tenant:plan_bound': '修改机构套餐',
  'platform:entry_mapping:upsert': '保存服务入口',
  'platform:policies:upsert': '恢复平台规则',
  'platform:rollout:self_publish_denied': '阻止本人发布开放计划'
};

const actionSubjects: Array<[string, string]> = [
  ['service_template', '服务标准'],
  ['global_knowledge', '财税知识'],
  ['external_admission', '外部服务准入'],
  ['external_pilot', '外部服务试用'],
  ['policy_distribution', '政策更新'],
  ['policy_package', '政策内容'],
  ['task_state_pilot', '内部检查'],
  ['model_cost_rule', '服务成本规则'],
  ['entry_mapping', '服务入口'],
  ['agent_config', '服务能力'],
  ['agent_quality', '服务质量'],
  ['professional_quality', '专业质量'],
  ['announcement', '通知'],
  ['rollout', '开放计划'],
  ['supplier_cost', '服务成本'],
  ['supplier', '服务方'],
  ['branding', '机构页面'],
  ['billing', '账单'],
  ['tenant', '机构'],
  ['plan', '套餐'],
  ['import', '数据接入'],
  ['polic', '平台规则'],
  ['audit', '操作记录']
];

const actionVerbs: Array<[string, string]> = [
  ['independent_review_approved', '通过独立复核'],
  ['independent_review_rejected', '退回独立复核'],
  ['professional_review_approved', '通过专业审核'],
  ['professional_review_rejected', '退回专业审核'],
  ['self_publish_denied', '阻止本人发布'],
  ['rollback_requested', '申请停止'],
  ['reserved_connector_requested', '申请数据入口'],
  ['legacy_migration_started', '开始整理旧内容'],
  ['new_version_started', '新建版本'],
  ['status_updated', '修改'],
  ['draft_created', '新建'],
  ['draft_updated', '保存'],
  ['draft_saved', '保存'],
  ['rolled_back', '停止使用'],
  ['published', '发布'],
  ['activated', '启用'],
  ['distributed', '发布'],
  ['submitted', '提交审核'],
  ['validated', '检查'],
  ['test_run', '试运行'],
  ['imported', '导入'],
  ['withdrawn', '撤回'],
  ['retried', '重试'],
  ['recorded', '记录'],
  ['created', '新建'],
  ['upsert', '保存'],
  ['updated', '修改'],
  ['update', '修改'],
  ['create', '新建'],
  ['submit', '提交审核'],
  ['rehearse', '运行'],
  ['report', '查看'],
  ['summary', '查看'],
  ['connectors', '查看'],
  ['list', '查看'],
  ['read', '查看'],
  ['get', '查看']
];

export function platformAuditActionLabel(action: string) {
  if (exactActionLabels[action]) return exactActionLabels[action];
  const subject = actionSubjects.find(([token]) => action.includes(token))?.[1] || '平台设置';
  const verb = actionVerbs.find(([token]) => action.endsWith(`:${token}`))?.[1] || '操作';
  return `${verb}${subject}`;
}

export function platformAuditResourceLabel(value: string) {
  const labels: Record<string, string> = {
    audit_log: '操作记录', organization: '机构', subscription_plan: '套餐', plan: '套餐',
    billing_summary: '账单', platform_billing: '账单', tenant_branding: '机构页面',
    tenant_branding_asset: '机构页面图片', agent_config: '服务能力', tenant_agent_config: '服务能力',
    agent_run_evaluation: '服务质量', model_cost: '服务成本', model_cost_rule: '服务成本规则',
    entry_mapping: '服务入口', import_connector: '数据入口', data_import_job: '数据接入',
    platform_policy: '平台规则', service_template: '服务标准', platform_announcement: '通知',
    platform_rollout: '开放计划', supplier_governance: '服务方', supplier_cost: '服务成本',
    external_governance: '外部服务', external_admission: '外部服务准入', external_pilot: '外部服务试用',
    policy_package: '政策内容', policy_distribution: '政策更新'
  };
  return labels[value] || '平台设置';
}

export function platformAuditActorLabel(value?: string | null) {
  if (!value) return '系统';
  if (value.includes('platform')) return '平台管理员';
  if (value.includes('admin')) return '机构管理员';
  return '授权用户';
}
