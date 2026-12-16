import type { TaskStatePresentation } from './task-state-v2';

export function TaskStateSummary({ state }: { state: TaskStatePresentation }) {
  return (
    <section className="operator-task-state-summary" aria-label="任务状态说明">
      <div className="operator-task-state-heading">
        <strong>当前状态</strong>
        <span data-tone={state.projectionTone}>{state.projectionLabel}</span>
      </div>
      <dl className="operator-task-state-current">
        <StateFact label="业务阶段" value={`${state.stage} · ${state.main}`} />
        <StateFact label="审核与授权" value={state.reviewAndAuthorization} />
        <StateFact label="结果性质" value={state.result} tone={state.resultTone} />
      </dl>
      {state.exception !== '无异常' || state.evidence !== '暂无状态依据' ? (
        <p className="operator-task-state-note">
          {state.exception !== '无异常' ? state.exception : state.evidence}
        </p>
      ) : null}
      <details className="operator-task-state-details">
        <summary>状态依据</summary>
        <dl>
          <StateFact label="等待原因" value={state.waiting} />
          <StateFact label="当前责任人" value={state.owner} />
          <StateFact label="办理方式" value={state.execution} />
          <StateFact label="状态证据" value={state.evidence} />
        </dl>
      </details>
    </section>
  );
}

function StateFact({
  label,
  value,
  tone = 'neutral'
}: {
  label: string;
  value: string;
  tone?: TaskStatePresentation['resultTone'];
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd data-tone={tone}>{value}</dd>
    </div>
  );
}
