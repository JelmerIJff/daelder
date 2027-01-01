'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Field, FormError } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { closeYearAction, setFiledOnAction } from './actions';

/** What the user has to know before closing, repeated in the confirmation. None of it holds up closing. */
export function ClosingWarnings({ items, testId }: { items: readonly string[]; testId: string }) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 text-sm" data-testid={testId}>
      {items.map((text) => (
        <p key={text}>
          <span className="font-semibold text-warning">Let op.</span> {text}
        </p>
      ))}
    </div>
  );
}

export function CloseYearButton({ year, disabled, explanation, warnings }: { year: number; disabled: boolean; explanation: string; warnings: readonly string[] }) {
  const router = useRouter();
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, run] = useTransition();
  return (
    <div className="flex flex-col gap-2">
      {!asking && (
        <div>
          <Button type="button" variant="outline" disabled={disabled || pending} onClick={() => setAsking(true)} data-testid="close-year">
            Jaar afsluiten
          </Button>
        </div>
      )}
      {asking && (
        <div role="alertdialog" aria-label={`Jaar ${year} afsluiten`} className="flex flex-col gap-3 border-y border-rule py-4" data-testid="close-year-confirm">
          <p className="text-sm">Boekjaar {year} afsluiten? {explanation} en het hele jaar gaat op slot. Dit kan in de app niet ongedaan worden gemaakt.</p>
          <ClosingWarnings items={warnings} testId="close-year-warning" />
          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              type="button"
              disabled={pending}
              onClick={() => {
                setError(null);
                run(async () => {
                  const r = await closeYearAction(year);
                  if (r.ok) {
                    setAsking(false);
                    router.refresh();
                  } else setError(r.error);
                });
              }}
            >
              Ja, jaar afsluiten
            </Button>
            <Button type="button" variant="outline" onClick={() => setAsking(false)}>
              Annuleren
            </Button>
          </div>
        </div>
      )}
      <FormError error={error} />
    </div>
  );
}

export function SetFiledOnButton({ vatReturnId, quarter }: { vatReturnId: string; quarter: number }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [filedOn, setFiledOn] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, run] = useTransition();
  if (!open) {
    return (
      <div>
        <Button type="button" variant="outline" onClick={() => setOpen(true)} data-testid={`set-filed-on-${quarter}`}>
          Aangiftedatum vastleggen
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2" data-testid={`filed-on-form-${quarter}`}>
      <Field label="Aangifte ingediend op" htmlFor={`filed-on-${quarter}`} hint="Dit kan één keer en pas na afloop van het kwartaal." className="w-full max-w-72">
        <Input id={`filed-on-${quarter}`} type="date" value={filedOn} onChange={(e) => setFiledOn(e.target.value)} />
      </Field>
      <div className="flex flex-wrap items-center gap-2.5">
        <Button
          type="button"
          disabled={pending || !filedOn}
          onClick={() => {
            setError(null);
            run(async () => {
              const r = await setFiledOnAction(vatReturnId, filedOn);
              if (r.ok) router.refresh();
              else setError(r.error);
            });
          }}
        >
          Vastleggen
        </Button>
        <Button type="button" variant="outline" onClick={() => setOpen(false)}>
          Annuleren
        </Button>
      </div>
      <FormError error={error} />
    </div>
  );
}
