import type { AgencyNavigationTarget } from '@/components/workspace/workspace-navigation';

export function AgencySettingsHome({
  enabledServices,
  onNavigate
}: {
  enabledServices: number;
  onNavigate: (target: AgencyNavigationTarget) => void;
}) {
  const tasks: Array<{
    title: string;
    detail: string;
    status: string;
    action: string;
    target: AgencyNavigationTarget;
    optional?: boolean;
  }> = [
    {
      title: '选择 AI 协助范围',
      detail: '决定哪些服务由 AI 先准备，正式提交仍由您确认。',
      status: enabledServices ? `已启用 ${enabledServices} 项` : '等待选择',
      action: '设置协助范围',
      target: 'ai'
    },
    {
      title: '补充机构服务内容',
      detail: '加入本机构的价格、合同、服务流程和常用经验。',
      status: '可随时补充',
      action: '补充服务内容',
      target: 'rules'
    },
    {
      title: '连接企业微信（可选）',
      detail: '需要通过企业微信服务客户时再连接，不使用可以跳过。',
      status: '按需设置',
      action: '查看连接方式',
      target: 'wecom',
      optional: true
    },
    {
      title: '查看套餐、额度和客户收费',
      detail: '集中查看机构可用额度、数据导出和客户应收。',
      status: '可查看',
      action: '查看数据与收费',
      target: 'data'
    }
  ];
  return (
    <div className="management-workspace settings-guide" data-settings-guide="agency">
      <section className="management-panel">
        <div className="management-section-header settings-guide-heading">
          <div><h2>完成机构基础设置</h2><p>按顺序完成常用项目；带“可选”的项目可以跳过。</p></div>
        </div>
        <ol className="settings-task-list">
          {tasks.map((task, index) => (
            <li key={task.target}>
              <span className="settings-task-number" aria-hidden="true">{index + 1}</span>
              <div className="settings-task-copy">
                <div className="flex flex-wrap items-center gap-2"><h3>{task.title}</h3>{task.optional ? <span className="management-status">可选</span> : null}</div>
                <p>{task.detail}</p>
              </div>
              <span className="settings-task-status">{task.status}</span>
              <button type="button" className={index === 0 ? 'management-button-primary' : 'management-button-secondary'} onClick={() => onNavigate(task.target)}>{task.action}</button>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
