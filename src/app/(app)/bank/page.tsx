import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { requireSessionCtx } from '@/lib/session';
import { listBankAccounts } from '@/services/bank';
import { AccountCard } from './account-card';
import { ArchivedAccounts } from './archived-accounts';
import { ConfirmAll } from './confirm-all';
import { ImportArea } from './import-area';

export const metadata: Metadata = { title: 'Bank' };

export default async function BankPage() {
  const ctx = await requireSessionCtx();
  const { items: all } = await listBankAccounts(ctx, { includeArchived: true });
  const items = all.filter((a) => !a.archived);
  const unprocessed = items.reduce((n, a) => n + a.unprocessedCount, 0);
  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <PageHeader
        title="Bank"
        description="Importeer je bankafschriften (CAMT.053 of ING-csv) en boek de transacties."
        actions={
          <>
            <Button variant="outline" nativeButton={false} render={<Link href="/bank/regels" />}>Boekingsregels</Button>
            <Button nativeButton={false} render={<Link href="/bank/verwerken" />}>Transacties verwerken ({unprocessed})</Button>
          </>
        }
      />
      <ImportArea />
      <section className="flex flex-col gap-3" aria-labelledby="accounts-heading">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="accounts-heading" className="text-lg font-medium">Bankrekeningen</h2>
          {unprocessed > 0 && <ConfirmAll />}
        </div>
        {items.length === 0 && <p className="text-sm text-muted-foreground" data-testid="no-accounts">Nog geen bankrekeningen. Een rekening wordt aangemaakt bij de eerste import.</p>}
        <div className="flex flex-col gap-3" data-testid="bank-accounts">
          {items.map((a) => (
            <AccountCard key={a.id} account={a} />
          ))}
        </div>
        <ArchivedAccounts accounts={all.filter((a) => a.archived)} />
      </section>
    </div>
  );
}
