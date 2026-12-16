
import { PublicWorkflowMotion } from './public-workflow-motion';

type PublicIcon = 'customer' | 'invoice' | 'bookkeeping' | 'tax' | 'risk' | 'finance' | 'maintenance' | 'review';

type PublicAgent = {
  name: string;
  action: string;
  icon: PublicIcon;
};

const publicAgents: PublicAgent[] = [
  { name: '智能客服', action: '需求受理', icon: 'customer' },
  { name: '开票 Agent', action: '信息核对', icon: 'invoice' },
  { name: '做账 Agent', action: '凭证建议', icon: 'bookkeeping' },
  { name: '申报 Agent', action: '申报草稿', icon: 'tax' },
  { name: '风险 Agent', action: '风险识别', icon: 'risk' },
  { name: '财务管理', action: '经营分析', icon: 'finance' },
  { name: '客户维护', action: '资料跟进', icon: 'maintenance' },
  { name: '审核辅助', action: '异常核对', icon: 'review' }
];

const heroAgents = publicAgents;

const flowSteps = [
  { title: '客户提交', icon: 'customer' as const },
  { title: 'AI 分析', icon: 'risk' as const },
  { title: '数字员工协同', icon: 'review' as const, hub: true },
  { title: '任务处理', icon: 'bookkeeping' as const },
  { title: '结果交付', icon: 'invoice' as const }
];

export function PublicWebsiteHome() {
  return (
    <main className="public-site-v4">
      <header className="public-v4-nav">
        <div className="public-v4-wrap public-v4-nav-inner">
          <a className="public-v4-brand" href="/" aria-label="帐灵首页">
            <PublicLogo />
          </a>
          <nav className="public-v4-nav-menu" aria-label="官网导航">
            <a href="#agents">数字员工</a>
            <a href="#workflow">工作方式</a>
            <a href="#product-preview">真实产品</a>
            <a href="#trust">安全与权限</a>
          </nav>
          <div className="public-v4-nav-actions">
            <details className="public-v4-mobile-menu">
              <summary>导航</summary>
              <nav aria-label="移动端官网导航">
                <a href="#agents">数字员工</a>
                <a href="#workflow">工作方式</a>
                <a href="#product-preview">真实产品</a>
                <a href="#trust">安全与权限</a>
              </nav>
            </details>
            <a className="public-v4-button" href="/login">
              进入系统
            </a>
          </div>
        </div>
      </header>

      <section className="public-v4-hero" aria-labelledby="public-v4-title">
        <div className="public-v4-wrap public-v4-hero-grid">
          <div className="public-v4-hero-copy">
            <p className="public-v4-eyebrow">AI 财税数字员工团队</p>
            <h1 className="public-v4-heading" id="public-v4-title" aria-label="AI 财税员工，处理日常财税工作">
              AI 财税员工，<br />处理日常财税工作
            </h1>
            <div className="public-v4-actions">
              <a className="public-v4-button" href="/login">进入系统</a>
              <a className="public-v4-text-link" href="#agents">数字员工 <span aria-hidden="true">→</span></a>
            </div>
          </div>

          <div className="public-v4-agent-network" aria-label="八类 AI 财税员工">
            <span className="public-v4-network-line line-one" aria-hidden="true" />
            <span className="public-v4-network-line line-two" aria-hidden="true" />
            <div className="public-v4-network-core">
              <PublicLogo large />
              <strong>AI 财税协作中枢</strong>
            </div>
            {heroAgents.map((agent, index) => (
              <article className={`public-v4-agent-node node-${index + 1}`} key={agent.name}>
                <span className="public-v4-agent-icon"><AgentIcon name={agent.icon} /></span>
                <span className="public-v4-agent-label">
                  <strong>{agent.name}</strong>
                  <small>{agent.action}</small>
                </span>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section id="agents" className="public-v4-team">
        <div className="public-v4-wrap">
          <p className="public-v4-kicker">数字员工</p>
          <h2 className="public-v4-heading">AI 财税员工</h2>
          <div className="public-v4-agent-ribbon" aria-label="AI 财税员工岗位">
            {publicAgents.map((agent) => (
              <article className="public-v4-role" key={agent.name}>
                <span className="public-v4-mini-icon"><AgentIcon name={agent.icon} /></span>
                <strong>{agent.name}</strong>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section id="workflow" className="public-v4-workflow">
        <div className="public-v4-wrap">
          <p className="public-v4-kicker">工作方式</p>
          <h2 className="public-v4-heading">财税任务，自动流转</h2>
          <PublicWorkflowMotion steps={flowSteps} />
        </div>
      </section>

      <section id="product-preview" className="public-v4-product">
        <div className="public-v4-wrap">
          <p className="public-v4-kicker">产品功能</p>
          <h2 className="public-v4-heading">财税工作台</h2>
          <div className="public-v4-tabs" aria-label="工作台功能">
            <span className="is-active">今日工作</span>
            <span>任务处理</span>
            <span>结果回执</span>
          </div>
          <div className="public-v4-browser">
            <div className="public-v4-browser-bar" aria-hidden="true"><i /><i /><i /></div>
            <div className="public-v4-shot">
              <table className="demo-queue">
                <caption>今日工作 · 示例数据</caption>
                <thead><tr><th>企业</th><th>事项</th><th>进度</th><th>下一步</th></tr></thead>
                <tbody>
                  <tr><td>示例商贸</td><td>开票申请</td><td>待审核</td><td>核对购方信息</td></tr>
                  <tr><td>示例科技</td><td>银行对账</td><td>待补充</td><td>补交银行流水</td></tr>
                  <tr><td>示例设计</td><td>申报回执</td><td>待复核</td><td>主管确认</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

      <section id="trust" className="public-v4-cta" aria-labelledby="public-v4-cta-title">
        <h2 className="public-v4-heading" id="public-v4-cta-title">开始使用</h2>
        <a className="public-v4-button" href="/login">进入系统</a>
      </section>

      <footer className="public-v4-footer">
        <div className="public-v4-wrap">
          <PublicLogo />
          <span>AI 财税辅助工具</span>
        </div>
      </footer>
    </main>
  );
}

export function PublicLogo({ large = false }: { large?: boolean }) {
  return (
    <span className={`public-site-logo${large ? ' is-large' : ''}`} aria-hidden="true">
      <i className="bar-one" />
      <i className="bar-two" />
      <i className="bar-three" />
      <i className="bar-four" />
    </span>
  );
}

export function AgentIcon({ name }: { name: PublicIcon }) {
  const paths: Record<PublicIcon, React.ReactNode> = {
    customer: <><path d="M4 5h16v11H8l-4 3z" /><path d="M8 9h8M8 12h5" /></>,
    invoice: <><path d="M6 3h10l3 3v15H6z" /><path d="M15 3v4h4M9 11h7M9 15h7" /></>,
    bookkeeping: <><path d="M5 4h14v16H5z" /><path d="M8 8h8M8 12h3M13 12h3M8 16h3M13 16h3" /></>,
    tax: <><path d="M7 3h10v3H7zM5 6h14v15H5z" /><path d="M8 11h8M8 15h5" /></>,
    risk: <><path d="m12 3 9 16H3Z" /><path d="M12 9v4M12 17h.01" /></>,
    finance: <><path d="M4 20V10M10 20V4M16 20v-7M22 20H2" /></>,
    maintenance: <><circle cx="9" cy="8" r="3" /><path d="M3 20c0-4 2-7 6-7s6 3 6 7M17 7v6M14 10h6" /></>,
    review: <><path d="m12 3 7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6Z" /><path d="m9 12 2 2 4-5" /></>
  };

  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}
