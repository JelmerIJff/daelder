import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { reportLinks } from '@/lib/nav';
import { requireSessionCtx } from '@/lib/session';
import { getVatPeriod } from '@/services/vat-period';
import { LinkList } from './shared';

export const metadata: Metadata = { title: 'Rapporten' };

export default async function RapportenPage() {
  const vatPeriod = await getVatPeriod(await requireSessionCtx());
  return (
    <div className="max-w-3xl">
      <PageHeader title="Rapporten" description="Alle rapporten lezen rechtstreeks uit het journaal." />
      <LinkList items={reportLinks(vatPeriod)} testId="report-cards" />
    </div>
  );
}
