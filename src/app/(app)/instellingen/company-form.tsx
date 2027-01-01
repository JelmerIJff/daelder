'use client';

import { useState, useTransition } from 'react';
import { Field, FieldSheet, FormError, FormSuccess } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';
import type { VatPeriod } from '@/core/vat-period';
import type { ErrorDetail } from '@/lib/action';
import type { Administration } from '@/services/administration';
import { type CompanyValues, saveCompany } from './actions';
import { SettingsSection } from './section';

export function CompanyForm({ administration: a, vatPeriodFixed }: { administration: Administration; vatPeriodFixed: boolean }) {
  const [v, setV] = useState<CompanyValues>({
    name: a.name,
    legalName: a.legalName ?? '',
    addressLine1: a.addressLine1 ?? '',
    addressLine2: a.addressLine2 ?? '',
    postalCode: a.postalCode ?? '',
    city: a.city ?? '',
    countryCode: a.countryCode,
    kvkNumber: a.kvkNumber ?? '',
    vatId: a.vatId ?? '',
    iban: a.iban ?? '',
    email: a.email ?? '',
    phone: a.phone ?? '',
    defaultPaymentTermDays: String(a.defaultPaymentTermDays),
    invoiceFooter: a.invoiceFooter ?? '',
    bookkeepingStartDate: a.bookkeepingStartDate ?? '',
    vatExemptFrom: a.vatExemptFrom ?? '',
  });
  const [vatPeriod, setVatPeriod] = useState<VatPeriod>(a.vatPeriod);
  const [error, setError] = useState<string | null>(null);
  const [details, setDetails] = useState<ErrorDetail[] | undefined>();
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const set = (k: keyof CompanyValues) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setV((p) => ({ ...p, [k]: e.target.value }));

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(null);
    start(async () => {
      const { vatExemptFrom, ...values } = v;
      const r = await saveCompany({ ...values, ...(vatPeriod === a.vatPeriod ? {} : { vatPeriod }), ...(vatPeriod === 'none' || vatExemptFrom === (a.vatExemptFrom ?? '') ? {} : { vatExemptFrom }) });
      if (r.ok) setSaved('Bedrijfsgegevens opgeslagen.');
      else {
        setError(r.error);
        setDetails(r.details);
      }
    });
  }

  return (
    <SettingsSection title="Bedrijfsgegevens">
        <form onSubmit={submit} className="flex flex-col gap-4">
          <FieldSheet>
            <Field label="Naam" htmlFor="name" className="flex-[1_1_14rem]"><Input id="name" value={v.name} onChange={set('name')} required /></Field>
            <Field label="Juridische naam" htmlFor="legalName" className="flex-[1_1_14rem]"><Input id="legalName" value={v.legalName} onChange={set('legalName')} /></Field>
            <Field label="Adres" htmlFor="addressLine1" className="flex-[1_1_18rem]"><Input id="addressLine1" value={v.addressLine1} onChange={set('addressLine1')} /></Field>
            <Field label="Adres (regel 2)" htmlFor="addressLine2" className="flex-[1_1_18rem]"><Input id="addressLine2" value={v.addressLine2} onChange={set('addressLine2')} /></Field>
            <Field label="Postcode" htmlFor="postalCode" className="flex-[1_1_8rem]"><Input id="postalCode" value={v.postalCode} onChange={set('postalCode')} /></Field>
            <Field label="Plaats" htmlFor="city" className="flex-[2_1_12rem]"><Input id="city" value={v.city} onChange={set('city')} /></Field>
            <Field label="Land" htmlFor="countryCode" className="flex-[1_1_14rem]" hint="Code van 2 letters, bijvoorbeeld NL."><Input id="countryCode" value={v.countryCode} onChange={set('countryCode')} maxLength={2} /></Field>
            <Field label="KVK-nummer" htmlFor="kvkNumber" className="flex-[1_1_10rem]"><Input id="kvkNumber" value={v.kvkNumber} onChange={set('kvkNumber')} inputMode="numeric" /></Field>
            <Field label="Btw-id" htmlFor="vatId" className="flex-[1_1_12rem]"><Input id="vatId" value={v.vatId} onChange={set('vatId')} /></Field>
            <Field label="IBAN" htmlFor="iban" className="flex-[1_1_14rem]"><Input id="iban" value={v.iban} onChange={set('iban')} /></Field>
            <Field label="E-mailadres" htmlFor="email" className="flex-[1_1_14rem]"><Input id="email" type="email" value={v.email} onChange={set('email')} /></Field>
            <Field label="Telefoon" htmlFor="phone" className="flex-[1_1_12rem]"><Input id="phone" value={v.phone} onChange={set('phone')} /></Field>
            <Field label="Betaaltermijn (dagen)" htmlFor="defaultPaymentTermDays" className="flex-[1_1_12rem]"><Input id="defaultPaymentTermDays" value={v.defaultPaymentTermDays} onChange={set('defaultPaymentTermDays')} inputMode="numeric" /></Field>
            <Field label="Start van de boekhouding" htmlFor="bookkeepingStartDate" className="flex-[1_1_14rem]" hint="Geldt voor nieuwe bankrekeningen: eerdere transacties worden bij het importeren overgeslagen."><Input id="bookkeepingStartDate" type="date" value={v.bookkeepingStartDate} onChange={set('bookkeepingStartDate')} className="dark:[color-scheme:dark]" /></Field>
            <Field
              label="Btw-aangifte"
              htmlFor="vatPeriod" className="flex-[1_1_14rem]"
              hint={vatPeriodFixed ? 'Deze keuze ligt vast, want er is al geboekt of een kwartaal afgesloten.' : 'Na de eerste boeking ligt deze keuze vast.'}
            >
              <NativeSelect id="vatPeriod" value={vatPeriod} onChange={(e) => setVatPeriod(e.target.value as VatPeriod)} disabled={vatPeriodFixed}>
                <option value="quarter">Per kwartaal</option>
                <option value="none">Geen btw-aangifte</option>
              </NativeSelect>
            </Field>
            {vatPeriod === 'quarter' && (
              <Field
                label="Geen btw-aangifte meer vanaf"
                htmlFor="vatExemptFrom"
                className="w-full"
                hint={`Vul dit in als je vanaf een kwartaal geen btw-aangifte meer doet, bijvoorbeeld door de kleineondernemersregeling (KOR). Kies de eerste dag van dat kwartaal. Vanaf die dag boek je zonder btw en sluit je geen kwartalen meer af. Is de reden de KOR? Zet dan na het opslaan hieronder bij "Op de factuur" de vermelding van de KOR aan. Bij een andere vrijstelling zet je zelf in de voettekst van je factuur dat die van toepassing is. Een aangifte die je bij de Belastingdienst los aanvraagt, bijvoorbeeld voor verlegde btw of een herziening, maakt Daelder niet. Na de eerste boeking vanaf die dag ligt deze datum vast.`}
              >
                <Input id="vatExemptFrom" type="date" value={v.vatExemptFrom} onChange={set('vatExemptFrom')} className="dark:[color-scheme:dark]" />
              </Field>
            )}
            <Field label="Factuurvoettekst" htmlFor="invoiceFooter" className="w-full" hint="Mag invulvelden hebben, zoals {factuurnummer} en {vervaldatum}."><Textarea id="invoiceFooter" value={v.invoiceFooter} onChange={set('invoiceFooter')} /></Field>
          </FieldSheet>
          <div className="flex flex-col gap-3">
            <FormError error={error} details={details} />
            <FormSuccess message={saved} />
            <div><Button type="submit" disabled={pending}>{pending ? 'Bezig met opslaan...' : 'Bedrijfsgegevens opslaan'}</Button></div>
          </div>
        </form>
    </SettingsSection>
  );
}
