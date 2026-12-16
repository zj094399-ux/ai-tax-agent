import { AuthenticatedTaskOsShell } from '@/components/auth/authenticated-task-os-shell';

export default function CustomerProjectionPage() {
  return <AuthenticatedTaskOsShell initialSpace="customer" initialProjection="customer" />;
}
