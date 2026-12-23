import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { allLedgerAccounts } from '@/lib/lookups';
import { requireSessionCtx } from '@/lib/session';
import { LedgerTable } from './ledger-table';

export const metadata: Metadata = { title: 'Grootboekschema' };

export default async function GrootboekschemaPage() {
  const ctx = await requireSessionCtx();
  const accounts = await allLedgerAccounts(ctx, true);
  return (
    <div className="flex max-w-4xl flex-col">
      <PageHeader
        title="Grootboekschema"
        description="Alle grootboekrekeningen van de administratie."
        actions={<Button variant="outline" nativeButton={false} render={<Link href="/instellingen" />}>Terug naar instellingen</Button>}
      />
      <LedgerTable accounts={accounts} />
    </div>
  );
}
