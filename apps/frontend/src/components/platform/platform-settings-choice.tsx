export function PlatformSettingsChoice({
  title,
  detail,
  action,
  onClick
}: {
  title: string;
  detail: string;
  action?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-visual-role="row"
      onClick={onClick}
      className="platform-settings-choice text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
    >
      <span className="min-w-0"><strong className="block text-base font-semibold text-ink">{title}</strong><span className="mt-1 block text-sm leading-6 text-muted">{detail}</span></span>
      <span className="platform-settings-choice-action">{action || '进入设置'}</span>
    </button>
  );
}
