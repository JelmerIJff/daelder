'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { FormError } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import type { BankAccount } from '@/services/bank';
import { archiveBankAccount } from './actions';

/** Archived bank accounts, each with a button to bring it back. */
export function ArchivedAccounts({ accounts }: { accounts: BankAccount[] }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, run] = useTransition();
  if (accounts.length === 0) return null;
  return (
    <section className="flex flex-col gap-2" aria-labelledby="archived-heading" data-testid="archived-accounts">
      <h2 id="archived-heading" className="text-sm font-medium text-muted-foreground">Gearchiveerde rekeningen</h2>
      <ul className="flex flex-col gap-1 text-sm">
        {accounts.map((a) => (
          <li key={a.id} className="flex flex-wrap items-center gap-2" data-testid="archived-account">
            <span>{a.name}</span>
            <span className="font-mono text-muted-foreground">{a.iban}</span>
            <span className="text-muted-foreground">{a.transactionCount} transacties, {a.unprocessedCount} onverwerkt</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => {
                setError(null);
                run(async () => {
                  const r = await archiveBankAccount(a.id, false);
                  if (r.ok) router.refresh();
                  else setError(r.error);
                });
              }}
            >
              Terugzetten
            </Button>
          </li>
        ))}
      </ul>
      <FormError error={error} />
    </section>
  );
}
