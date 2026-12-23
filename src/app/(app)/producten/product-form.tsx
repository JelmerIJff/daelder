'use client';

import Link from 'next/link';
import { useState, useTransition } from 'react';
import { Field, FormError, FormSuccess } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';
import { formatEuro } from '@/core/money';
import type { LedgerAccount } from '@/services/ledger-accounts';
import type { Product } from '@/services/products';
import type { VatCode } from '@/services/vat-codes';
import { type ProductValues, saveProduct, setProductArchived } from './actions';

/** 10000 -> "100,00" */
const plainEuro = (cents: number) => formatEuro(cents).replace('EUR ', '');

export function ProductForm({ product, vatCodes, accounts }: { product?: Product; vatCodes: VatCode[]; accounts: LedgerAccount[] }) {
  const salesCodes = vatCodes.filter((c) => c.direction === 'sales');
  const revenue = accounts.filter((a) => a.type === 'revenue');
  const [v, setV] = useState<ProductValues>({
    name: product?.name ?? '',
    description: product?.description ?? '',
    unit: product?.unit ?? '',
    price: product ? plainEuro(product.unitPriceCents) : '',
    vatCodeId: product?.vatCodeId ?? salesCodes[0]?.id ?? '',
    revenueAccountId: product?.revenueAccountId ?? revenue[0]?.id ?? '',
  });
  const [archived, setArchived] = useState(product?.archived ?? false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const set = (k: keyof ProductValues) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setV((p) => ({ ...p, [k]: e.target.value }));

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(null);
    start(async () => {
      const r = await saveProduct(product?.id ?? null, v);
      if (r && !r.ok) setError(r.error);
      else if (r?.ok) setSaved('Product opgeslagen.');
    });
  }

  function toggleArchive() {
    if (!product) return;
    start(async () => {
      const r = await setProductArchived(product.id, !archived);
      if (r.ok) setArchived(!archived);
      else setError(r.error);
    });
  }

  return (
    <form onSubmit={submit} className="grid max-w-3xl gap-4 sm:grid-cols-2">
      <Field label="Naam" htmlFor="name"><Input id="name" value={v.name} onChange={set('name')} required /></Field>
      <Field label="Eenheid" htmlFor="unit" hint="Bijvoorbeeld uur of stuk."><Input id="unit" value={v.unit} onChange={set('unit')} /></Field>
      <Field label="Omschrijving" htmlFor="description" className="sm:col-span-2"><Textarea id="description" value={v.description} onChange={set('description')} /></Field>
      <Field label="Prijs (EUR)" htmlFor="price"><Input id="price" value={v.price} onChange={set('price')} inputMode="decimal" placeholder="0,00" required /></Field>
      <Field label="Btw-code" htmlFor="vatCodeId">
        <NativeSelect id="vatCodeId" value={v.vatCodeId} onChange={set('vatCodeId')}>
          {salesCodes.map((c) => <option key={c.id} value={c.id}>{c.code} - {c.name}</option>)}
        </NativeSelect>
      </Field>
      <Field label="Omzetrekening" htmlFor="revenueAccountId">
        <NativeSelect id="revenueAccountId" value={v.revenueAccountId} onChange={set('revenueAccountId')}>
          {revenue.map((a) => <option key={a.id} value={a.id}>{a.code} - {a.name}</option>)}
        </NativeSelect>
      </Field>
      <div className="flex flex-col gap-3 sm:col-span-2">
        <FormError error={error} />
        <FormSuccess message={saved} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={pending}>{product ? 'Product opslaan' : 'Product aanmaken'}</Button>
          {product && <Button type="button" variant="outline" disabled={pending} onClick={toggleArchive}>{archived ? 'Herstellen' : 'Archiveren'}</Button>}
          <Button variant="ghost" nativeButton={false} render={<Link href="/producten" />}>Terug naar producten</Button>
        </div>
        {archived && <p className="text-sm text-muted-foreground">Dit product is gearchiveerd.</p>}
      </div>
    </form>
  );
}
