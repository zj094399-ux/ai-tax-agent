import { redirect } from 'next/navigation';

export default function AdminRedirectPage() {
  redirect('/app/internal/org-admin/');
}
