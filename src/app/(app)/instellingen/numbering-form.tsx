'use client';

import { useState, useTransition } from 'react';
import { Field, FormError, FormSuccess } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { saveNumbering } from './actions';

interface Numbering {
  format: string;
  nextValue: number;
  nextNumber: string;
  editable: boolean;
}

export function NumberingForm({ numbering }: { numbering: Numbering }) {
  const [format, setFormat] = useState(numbering.format);
  const [nextValue, setNextValue] = useState(String(numbering.nextValue));
  const [nextNumber, setNextNumber] = useState(numbering.nextNumber);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaved(null);
    start(async () => {
      const r = await saveNumbering({ format, nextValue, includeNextValue: numbering.editable });
      if (r.ok) {
        setNextNumber(r.data.nextNumber);
        setSaved('Nummering opgeslagen.');
      } else setError(r.error);
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Factuurnummers</CardTitle>
        <CardDescription>
          Gebruik {'{jjjj}'} voor het jaar en {'{nnnn}'} voor de teller, bijvoorbeeld {'{jjjj}-{nnnn}'}.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2">
          <Field label="Nummerformaat" htmlFor="invoiceNumberFormat"><Input id="invoiceNumberFormat" value={format} onChange={(e) => setFormat(e.target.value)} /></Field>
          <Field
            label="Eerstvolgend nummer"
            htmlFor="nextValue"
            hint={numbering.editable ? 'Alleen aan te passen zolang er in deze reeks nog geen factuur definitief is gemaakt.' : 'Er zijn in deze reeks al facturen definitief gemaakt; het volgende nummer ligt vast zodat de nummers aaneengesloten blijven.'}
          >
            <Input id="nextValue" value={nextValue} onChange={(e) => setNextValue(e.target.value)} inputMode="numeric" disabled={!numbering.editable} />
          </Field>
          <p className="text-sm sm:col-span-2">
            Voorbeeld van het volgende factuurnummer: <span className="font-mono" data-testid="next-invoice-number">{nextNumber}</span>
          </p>
          <div className="flex flex-col gap-3 sm:col-span-2">
            <FormError error={error} />
            <FormSuccess message={saved} />
            <div><Button type="submit" disabled={pending}>Nummering opslaan</Button></div>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
