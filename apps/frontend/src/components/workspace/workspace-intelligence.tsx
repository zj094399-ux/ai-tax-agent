'use client';

export type IntelligenceSignal = {
  label: string;
  value: string | number;
  tone?: 'default' | 'success' | 'warning' | 'danger';
};

export type IntelligenceAction = {
  label: string;
  onClick: () => void;
  primary?: boolean;
  disabled?: boolean;
  disabledReason?: string;
};

export function WorkspaceIntelligenceBar({
  title,
  detail,
  signals = [],
  actions = [],
  operationStateLabel = '待确认',
  operationStateTone = 'default',
  evidenceLabel = '当前状态',
  dataGuidanceSpace,
  className = ''
}: {
  title: string;
  detail: string;
  signals?: IntelligenceSignal[];
  actions?: IntelligenceAction[];
  operationStateLabel?: string;
  operationStateTone?: 'default' | 'success' | 'warning' | 'danger';
  evidenceLabel?: string;
  dataGuidanceSpace: 'platform' | 'agency' | 'operator' | 'customer';
  className?: string;
}) {
  return (
    <section
      className={`workspace-intelligence-bar ${className}`.trim()}
      aria-label="今日建议"
      data-intelligence-source="deterministic"
      data-guidance-space={dataGuidanceSpace}
      data-operation-cockpit
      data-operation-state={operationStateTone}
    >
      <div className="workspace-intelligence-copy">
        <span className="workspace-intelligence-signal" aria-hidden="true">✦</span>
        <div className="min-w-0">
          <p><strong>今日建议</strong><span data-evidence-label>{evidenceLabel}</span><em data-tone={operationStateTone}>{operationStateLabel}</em></p>
          <h2>{title}</h2>
          <div className="workspace-intelligence-detail">{detail}</div>
        </div>
      </div>
      {signals.length ? (
        <dl className="workspace-intelligence-signals" aria-label="当前信号">
          {signals.slice(0, 3).map((signal) => (
            <div key={signal.label} data-tone={signal.tone || 'default'}>
              <dt>{signal.label}</dt>
              <dd>{signal.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {actions.length ? (
        <div className="workspace-intelligence-actions">
          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              data-primary={action.primary || undefined}
              data-disabled-reason={action.disabled ? action.disabledReason || '当前不可操作' : undefined}
              title={action.disabled ? action.disabledReason : undefined}
              disabled={action.disabled}
              onClick={action.onClick}
            >
              {action.label}
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}

export type ChoicePreset = {
  value: string;
  label: string;
  detail?: string;
  swatch?: string;
};

export function WorkspaceChoicePresets({
  label,
  value,
  options,
  onChange,
  testId
}: {
  label: string;
  value: string;
  options: ChoicePreset[];
  onChange: (value: string) => void;
  testId?: string;
}) {
  return (
    <fieldset className="workspace-choice-presets" data-testid={testId}>
      <legend>{label}</legend>
      <div>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            className="workspace-choice-preset"
            data-choice-preset={option.value}
            aria-pressed={value === option.value}
            onClick={() => onChange(option.value)}
          >
            {option.swatch ? <span className="workspace-choice-swatch" style={{ backgroundColor: option.swatch }} aria-hidden="true" /> : null}
            <span><strong>{option.label}</strong>{option.detail ? <small>{option.detail}</small> : null}</span>
            <span className="workspace-choice-check" aria-hidden="true">✓</span>
          </button>
        ))}
      </div>
    </fieldset>
  );
}
