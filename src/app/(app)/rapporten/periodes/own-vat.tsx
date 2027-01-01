'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Field, FormError } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ownVatHandledText } from '@/core/split-quarter';
import type { OwnVat } from '@/services/closing';
import { setOwnVatHandledAction } from './actions';

/** The VAT of own entries in an imported quarter, and whether the user dealt with it (B266). */
export function OwnVatNotice({ quarter, periodStart, ownVat, mayHandle }: { quarter: number; periodStart: string; ownVat: OwnVat; mayHandle: boolean }) {
  const router = useRouter();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, run] = useTransition();
  const { handled } = ownVat;

  function set(value: boolean) {
    setError(null);
    run(async () => {
      const r = await setOwnVatHandledAction(periodStart, value, value ? note : '');
      if (!r.ok) return setError(r.error);
      setNote('');
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-2 text-sm">
      {handled ? (
        <p className="text-muted-foreground wrap-anywhere" data-testid={`own-vat-handled-${quarter}`}>
          In dit kwartaal {ownVat.count === 1 ? 'staat 1 boeking' : `staan ${ownVat.count} boekingen`} van jezelf met btw. {ownVatHandledText(handled)}
        </p>
      ) : (
        <p className="font-semibold text-warning wrap-anywhere" data-testid={`own-vat-${quarter}`}>{ownVat.message}</p>
      )}
      {mayHandle && handled && (
        <div><Button type="button" variant="outline" disabled={pending} onClick={() => set(false)}>Toch niet afgehandeld</Button></div>
      )}
      {mayHandle && !handled && (
        <>
          <Field label="Notitie (mag leeg blijven)" htmlFor={`own-vat-note-${quarter}`} hint="Bijvoorbeeld wanneer je de aangifte hebt verbeterd." className="w-full max-w-96">
            <Input id={`own-vat-note-${quarter}`} value={note} maxLength={500} disabled={pending} onChange={(e) => setNote(e.target.value)} />
          </Field>
          <div><Button type="button" variant="outline" disabled={pending} onClick={() => set(true)}>Afgehandeld</Button></div>
        </>
      )}
      <FormError error={error} />
    </div>
  );
}
