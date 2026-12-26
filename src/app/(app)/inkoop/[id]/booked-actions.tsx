'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { FormError } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { privatePayment, reverseDocument } from '../actions';

export function BookedActions({ id, canPay, privatePaidLabel, canReverse, defaultDate }: { id: string; canPay: boolean; privatePaidLabel: string; canReverse: boolean; defaultDate: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [date, setDate] = useState(defaultDate);
  const [reversing, setReversing] = useState(false);
  const [pending, start] = useTransition();

  if (!canPay && !canReverse) return null;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        {canPay && (
          <Button
            type="button"
            variant="link"
            className="px-0"
            disabled={pending}
            onClick={() => {
              setError(null);
              start(async () => {
                const r = await privatePayment(id);
                if (r.ok) router.refresh();
                else setError(r.error);
              });
            }}
          >
            {privatePaidLabel}
          </Button>
        )}
        {canReverse && !reversing && <Button type="button" variant="link" className="px-0 text-destructive" disabled={pending} onClick={() => setReversing(true)}>Tegenboeken</Button>}
      </div>
      {reversing && (
        <div className="flex flex-wrap items-end gap-2" data-testid="reverse-form">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="reverseDate">Datum tegenboeking</Label>
            <Input id="reverseDate" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          <Button
            type="button"
            variant="destructive"
            disabled={pending}
            onClick={() => {
              setError(null);
              start(async () => {
                const r = await reverseDocument(id, date);
                if (r && !r.ok) setError(r.error);
              });
            }}
          >
            Tegenboeking bevestigen
          </Button>
          <Button type="button" variant="link" onClick={() => setReversing(false)}>Annuleren</Button>
        </div>
      )}
      <FormError error={error} />
    </div>
  );
}
