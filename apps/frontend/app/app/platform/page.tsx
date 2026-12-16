import { AuthenticatedTaskOsShell } from '@/components/auth/authenticated-task-os-shell';

export default function PlatformProjectionPage() {
  return <AuthenticatedTaskOsShell initialSpace="platform" initialProjection="platform_admin" />;
}
