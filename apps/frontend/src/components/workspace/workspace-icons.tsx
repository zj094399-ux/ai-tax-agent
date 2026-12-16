export function WorkspaceIcon({ name, className = '' }: { name: string; className?: string }) {
  const paths = iconPaths[name] || iconPaths.home;
  return (
    <svg
      className={className}
      data-workspace-icon={name}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {paths.map((path, index) => <path key={`${name}-${index}`} d={path} />)}
    </svg>
  );
}

const iconPaths: Record<string, string[]> = {
  brand: ['M12 3 4.5 7.25v9.5L12 21l7.5-4.25v-9.5L12 3Z', 'm8.2 8.8 7.6 6.4', 'm15.8 8.8-7.6 6.4'],
  home: ['M3.5 10.5 12 3l8.5 7.5', 'M5.5 9.5V20h13V9.5', 'M9.5 20v-6h5v6'],
  organizations: ['M4 20V7l8-4v17', 'M12 9h8v11', 'M7.5 9.5h1', 'M7.5 13h1', 'M7.5 16.5h1', 'M15.5 12.5h1', 'M15.5 16h1'],
  customers: ['M16 20v-1.5A4.5 4.5 0 0 0 11.5 14h-4A4.5 4.5 0 0 0 3 18.5V20', 'M9.5 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M17 8a3 3 0 0 1 0 6', 'M18 14.5a4 4 0 0 1 3 3.86V20'],
  team: ['M8 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z', 'M2.5 20v-1.5A4.5 4.5 0 0 1 7 14h2a4.5 4.5 0 0 1 4.5 4.5V20', 'M16 8h5', 'M18.5 5.5v5'],
  approval: ['M6 3h9l3 3v15H6V3Z', 'M14 3v4h4', 'm9 14 2 2 4-5'],
  plans: ['M3 7h18v12H3z', 'M3 10h18', 'M7 15h4'],
  risk: ['m12 3 9 16H3L12 3Z', 'M12 9v4', 'M12 17h.01'],
  settings: ['M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z', 'M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.12 2.12-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.55V20.3h-3v-.09a1.7 1.7 0 0 0-1.03-1.55 1.7 1.7 0 0 0-1.88.34l-.06.06-2.12-2.12.06-.06A1.7 1.7 0 0 0 7 15a1.7 1.7 0 0 0-1.55-1.03H5.3v-3h.15A1.7 1.7 0 0 0 7 9.94a1.7 1.7 0 0 0-.34-1.88L6.6 8l2.12-2.12.06.06a1.7 1.7 0 0 0 1.88.34A1.7 1.7 0 0 0 11.7 4.7V4.6h3v.1a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06L19.8 8l-.06.06a1.7 1.7 0 0 0-.34 1.88A1.7 1.7 0 0 0 20.95 11h.15v3h-.15A1.7 1.7 0 0 0 19.4 15Z'],
  today: ['M5 4h14v16H5z', 'M8 2v4', 'M16 2v4', 'M5 9h14', 'm9 14 2 2 4-5'],
  review: ['M4 4h12v16H4z', 'M8 8h4', 'M8 12h4', 'M8 16h3', 'm15 16 2 2 4-5'],
  exception: ['M12 3 3.5 7.5v5L12 21l8.5-5.5v-5L12 3Z', 'M12 8v5', 'M12 17h.01'],
  all: ['M4 5h16', 'M4 12h16', 'M4 19h16', 'M7 3v4', 'M17 10v4', 'M10 17v4']
};
