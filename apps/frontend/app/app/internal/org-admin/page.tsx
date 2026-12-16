import { AuthenticatedTaskOsShell } from '@/components/auth/authenticated-task-os-shell';

export default function OrgAdminProjectionPage() {
  return <AuthenticatedTaskOsShell initialSpace="internal" initialProjection="org_admin" />;
}
