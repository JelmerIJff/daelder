import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { REPORT_LINKS } from '@/lib/nav';
import { LinkList } from './shared';

export const metadata: Metadata = { title: 'Rapporten' };

export default function RapportenPage() {
  return (
    <div className="max-w-3xl">
      <PageHeader title="Rapporten" description="Alle rapporten lezen rechtstreeks uit het journaal." />
      <LinkList items={REPORT_LINKS} testId="report-cards" />
    </div>
  );
}
