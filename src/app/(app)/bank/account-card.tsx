'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Field, FormError, FormSuccess } from '@/components/form-bits';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { formatDateNl } from '@/core/sales-invoice';
import type { BankAccount } from '@/services/bank';
import { archiveBankAccount, saveBankAccount } from './actions';

export function AccountCard({ account }: { account: BankAccount }) {
  const router = useRouter();
  const [name, setName] = useState(account.name);
  const [start, setStart] = useState(account.importStartDate ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, run] = useTransition();
  const id = account.id;
  return (
    <Card data-testid="bank-account">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <span>{account.name}</span>
          <span className="font-mono text-sm font-normal text-muted-foreground" data-testid="bank-account-iban">{account.iban}</span>
          <Badge variant={account.unprocessedCount > 0 ? 'default' : 'outline'} data-testid="unprocessed-count">{account.unprocessedCount} onverwerkt</Badge>
        </CardTitle>
        <p className="text-sm text-muted-foreground">
          {account.transactionCount} transacties, grootboekrekening {account.ledgerAccountCode}
          {account.lastBookingDate ? `, laatste boeking ${formatDateNl(account.lastBookingDate)}` : ''}
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            setSaved(null);
            run(async () => {
              const r = await saveBankAccount(id, name, start);
              if (r.ok) {
                setSaved('Bankrekening opgeslagen.');
                router.refresh();
              } else setError(r.error);
            });
          }}
        >
          <Field label="Naam" htmlFor={`name-${id}`}>
            <Input id={`name-${id}`} value={name} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <Field label="Importstartdatum" htmlFor={`start-${id}`} hint="Transacties van vóór deze datum worden overgeslagen.">
            <Input id={`start-${id}`} type="date" value={start} onChange={(e) => setStart(e.target.value)} />
          </Field>
          <Button type="submit" variant="outline" disabled={pending}>Instellingen opslaan</Button>
          {account.unprocessedCount > 0 && <Button type="button" nativeButton={false} render={<Link href="/bank/verwerken" />}>Verwerken</Button>}
          <Button
            type="button"
            variant="ghost"
            disabled={pending}
            onClick={() => {
              if (!window.confirm(`Rekening ${account.iban} archiveren? Ze verdwijnt uit dit overzicht en importeert niets meer. Geboekte transacties blijven staan.`)) return;
              setError(null);
              run(async () => {
                const r = await archiveBankAccount(id, true);
                if (r.ok) router.refresh();
                else setError(r.error);
              });
            }}
          >
            Archiveren
          </Button>
        </form>
        <FormError error={error} />
        <FormSuccess message={saved} />
      </CardContent>
    </Card>
  );
}
