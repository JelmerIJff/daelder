import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { requireSessionCtx } from '@/lib/session';
import { currentYear, yearChoices } from '../shared';
import { ExportPanel } from './export-panel';
import { ReportsNav } from '../reports-nav';

export const metadata: Metadata = { title: 'Export' };

export default async function ExportPage() {
  await requireSessionCtx();
  const year = currentYear();
  return (
    <div>
      <ReportsNav />
      <PageHeader title="Export" description="Je gegevens zijn van jou: neem ze mee wanneer je wilt. De downloadlink is vijf minuten geldig." />
      <ExportPanel years={yearChoices(year)} defaultYear={year} />
    </div>
  );
}
