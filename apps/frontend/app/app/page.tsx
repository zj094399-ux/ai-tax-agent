import { AuthenticatedTaskOsShell } from '@/components/auth/authenticated-task-os-shell';

export default function UnifiedTaskOsPage() {
  return <AuthenticatedTaskOsShell initialSpace="internal" initialProjection="operator" />;
}
