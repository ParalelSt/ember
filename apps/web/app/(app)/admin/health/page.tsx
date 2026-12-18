import { redirect } from 'next/navigation';
import { ForbiddenError, requireAdmin, UnauthorizedError } from '@/lib/auth';
import HealthPanel from './HealthPanel';

export default async function AdminHealthPage() {
  try { await requireAdmin(); }
  catch (e) {
    if (e instanceof UnauthorizedError) redirect('/auth?next=/admin/health');
    if (e instanceof ForbiddenError) redirect('/');
    throw e;
  }
  return <HealthPanel />;
}
