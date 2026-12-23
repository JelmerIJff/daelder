'use client';

import { useState, useTransition } from 'react';
import { Field, FormError, FormSuccess } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { removeLogoAction, uploadLogoAction } from './actions';

export function LogoForm({ hasLogo }: { hasLogo: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function upload(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    setError(null);
    setDone(null);
    start(async () => {
      const r = await uploadLogoAction(data);
      if (r.ok) {
        setDone('Logo opgeslagen.');
        form.reset();
      } else setError(r.error);
    });
  }

  function remove() {
    setError(null);
    setDone(null);
    start(async () => {
      const r = await removeLogoAction();
      if (r.ok) setDone('Logo verwijderd.');
      else setError(r.error);
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Logo</CardTitle>
        <CardDescription>{hasLogo ? 'Er is een logo ingesteld; het staat op de factuur-pdf.' : 'Er is nog geen logo ingesteld.'} PNG of JPEG, maximaal 1 MB.</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={upload} className="flex flex-col gap-3">
          <Field label="Logobestand" htmlFor="logo"><Input id="logo" name="logo" type="file" accept="image/png,image/jpeg" /></Field>
          <FormError error={error} />
          <FormSuccess message={done} />
          <div className="flex gap-2">
            <Button type="submit" disabled={pending}>Logo uploaden</Button>
            {hasLogo && <Button type="button" variant="outline" onClick={remove} disabled={pending}>Logo verwijderen</Button>}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
