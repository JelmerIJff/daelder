import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { AuthShell } from '@/components/auth-shell';
import { UNNAMED_ADMINISTRATION } from '@/core/seed-data';
import { today as todayInNetherlands } from '@/core/today';
import { requireSessionCtx } from '@/lib/session';
import { shownAdministration } from '@/lib/shown-administration';
import { getAdministration, needsOnboarding } from '@/services/administration';
import { Setup } from './setup';

export const metadata: Metadata = { title: 'Aan de slag' };

export default async function StartPage() {
  const ctx = await requireSessionCtx();
  if (!(await needsOnboarding(ctx))) redirect('/');
  const a = await getAdministration(ctx);
  const today = todayInNetherlands();
  return (
    <AuthShell>
      <div className="contents" {...shownAdministration(ctx.administrationId)}>
        <Setup
          today={today}
          initial={{
            legalForm: a.legalForm,
            vatPeriod: a.vatPeriod,
            korFrom: '',
            name: a.name === UNNAMED_ADMINISTRATION ? '' : a.name,
            bookkeepingStartDate: a.bookkeepingStartDate ?? `${today.slice(0, 4)}-01-01`,
            partners: [
              { name: '', percentage: '50' },
              { name: '', percentage: '50' },
            ],
          }}
        />
      </div>
    </AuthShell>
  );
}
