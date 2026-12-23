'use client';

import Link from 'next/link';
import { useState, useTransition } from 'react';
import { Field, FormError, FormSuccess } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import type { ErrorDetail } from '@/lib/action';
import type { Contact } from '@/services/contacts';
import type { VatCode } from '@/services/vat-codes';
import { type ContactValues, saveContact, setContactArchived } from './actions';

export function ContactForm({ contact, vatCodes }: { contact?: Contact; vatCodes: VatCode[] }) {
  const [v, setV] = useState<ContactValues>({
    companyName: contact?.companyName ?? '',
    isCustomer: contact?.isCustomer ?? true,
    isSupplier: contact?.isSupplier ?? false,
    attention: contact?.attention ?? '',
    addressLine1: contact?.addressLine1 ?? '',
    addressLine2: contact?.addressLine2 ?? '',
    postalCode: contact?.postalCode ?? '',
    city: contact?.city ?? '',
    countryCode: contact?.countryCode ?? 'NL',
    email: contact?.email ?? '',
    phone: contact?.phone ?? '',
    kvkNumber: contact?.kvkNumber ?? '',
    vatId: contact?.vatId ?? '',
    paymentTermDays: contact?.paymentTermDays === null || contact?.paymentTermDays === undefined ? '' : String(contact.paymentTermDays),
    defaultSalesVatCodeId: contact?.defaultSalesVatCodeId ?? '',
    externalRef: contact?.externalRef ?? '',
  });
  const [archived, setArchived] = useState(contact?.archived ?? false);
  const [error, setError] = useState<string | null>(null);
  const [details, setDetails] = useState<ErrorDetail[] | undefined>();
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const set = (k: keyof ContactValues) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setV((p) => ({ ...p, [k]: e.target.value }));
  const salesCodes = vatCodes.filter((c) => c.direction === 'sales');

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(null);
    start(async () => {
      const r = await saveContact(contact?.id ?? null, v);
      if (r && !r.ok) {
        setError(r.error);
        setDetails(r.details);
      } else if (r?.ok) setSaved('Contact opgeslagen.');
    });
  }

  function toggleArchive() {
    if (!contact) return;
    setError(null);
    start(async () => {
      const r = await setContactArchived(contact.id, !archived);
      if (r.ok) setArchived(!archived);
      else setError(r.error);
    });
  }

  return (
    <form onSubmit={submit} className="grid max-w-3xl gap-4 sm:grid-cols-2">
      <Field label="Bedrijfsnaam" htmlFor="companyName" className="sm:col-span-2"><Input id="companyName" value={v.companyName} onChange={set('companyName')} required /></Field>
      <div className="flex gap-6 sm:col-span-2">
        <label className="flex items-center gap-2 text-sm" htmlFor="isCustomer">
          <input id="isCustomer" type="checkbox" className="size-4" checked={v.isCustomer} onChange={(e) => setV((p) => ({ ...p, isCustomer: e.target.checked }))} /> Klant
        </label>
        <label className="flex items-center gap-2 text-sm" htmlFor="isSupplier">
          <input id="isSupplier" type="checkbox" className="size-4" checked={v.isSupplier} onChange={(e) => setV((p) => ({ ...p, isSupplier: e.target.checked }))} /> Leverancier
        </label>
      </div>
      <Field label="T.a.v." htmlFor="attention"><Input id="attention" value={v.attention} onChange={set('attention')} /></Field>
      <Field label="E-mailadres" htmlFor="email"><Input id="email" type="email" value={v.email} onChange={set('email')} /></Field>
      <Field label="Adres" htmlFor="addressLine1"><Input id="addressLine1" value={v.addressLine1} onChange={set('addressLine1')} /></Field>
      <Field label="Adres (regel 2)" htmlFor="addressLine2"><Input id="addressLine2" value={v.addressLine2} onChange={set('addressLine2')} /></Field>
      <Field label="Postcode" htmlFor="postalCode"><Input id="postalCode" value={v.postalCode} onChange={set('postalCode')} /></Field>
      <Field label="Plaats" htmlFor="city"><Input id="city" value={v.city} onChange={set('city')} /></Field>
      <Field label="Land" htmlFor="countryCode" hint="Code van 2 letters, bijvoorbeeld NL."><Input id="countryCode" value={v.countryCode} onChange={set('countryCode')} maxLength={2} /></Field>
      <Field label="Telefoon" htmlFor="phone"><Input id="phone" value={v.phone} onChange={set('phone')} /></Field>
      <Field label="KVK-nummer" htmlFor="kvkNumber"><Input id="kvkNumber" value={v.kvkNumber} onChange={set('kvkNumber')} inputMode="numeric" /></Field>
      <Field label="Btw-id" htmlFor="vatId"><Input id="vatId" value={v.vatId} onChange={set('vatId')} /></Field>
      <Field label="Betaaltermijn (dagen)" htmlFor="paymentTermDays" hint="Leeg: de betaaltermijn uit de instellingen."><Input id="paymentTermDays" value={v.paymentTermDays} onChange={set('paymentTermDays')} inputMode="numeric" /></Field>
      <Field label="Standaard btw-code verkoop" htmlFor="defaultSalesVatCodeId">
        <NativeSelect id="defaultSalesVatCodeId" value={v.defaultSalesVatCodeId} onChange={set('defaultSalesVatCodeId')}>
          <option value="">Geen</option>
          {salesCodes.map((c) => <option key={c.id} value={c.id}>{c.code} - {c.name}</option>)}
        </NativeSelect>
      </Field>
      <Field label="Eigen referentie" htmlFor="externalRef"><Input id="externalRef" value={v.externalRef} onChange={set('externalRef')} /></Field>
      <div className="flex flex-col gap-3 sm:col-span-2">
        <FormError error={error} details={details} />
        <FormSuccess message={saved} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={pending}>{contact ? 'Contact opslaan' : 'Contact aanmaken'}</Button>
          {contact && <Button type="button" variant="outline" disabled={pending} onClick={toggleArchive}>{archived ? 'Herstellen' : 'Archiveren'}</Button>}
          <Button variant="ghost" nativeButton={false} render={<Link href="/contacten" />}>Terug naar contacten</Button>
        </div>
        {archived && <p className="text-sm text-muted-foreground">Dit contact is gearchiveerd.</p>}
      </div>
    </form>
  );
}
