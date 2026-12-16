import { AuthenticatedTaskOsShell } from '@/components/auth/authenticated-task-os-shell';

export default function InternalProjectionPage() {
  return <AuthenticatedTaskOsShell initialSpace="internal" initialProjection="operator" />;
}
