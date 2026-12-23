'use client';

import { CheckIcon } from 'lucide-react';
import { useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { authClient } from '@/lib/auth-client';
import { AUTH_TITLE, AuthColumn } from '../login/auth-column';

export function ConsentForm({
  clientName,
  administrationName,
  scopes,
  allScopes,
}: {
  clientName: string;
  administrationName: string | null;
  scopes: { scope: string; text: string }[];
  allScopes: string;
}) {
  const [pending, setPending] = useState<'accept' | 'deny' | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function answer(accept: boolean) {
    setPending(accept ? 'accept' : 'deny');
    setError(null);
    // The oauth-provider client plugin adds the signed oauth_query; the returned redirect is followed.
    const res = await authClient.$fetch('/oauth2/consent', { method: 'POST', body: { accept, scope: accept ? allScopes : undefined } });
    if (res.error) {
      setError('Je keuze kon niet worden verwerkt. Probeer het opnieuw vanuit de applicatie.');
      setPending(null);
    }
  }

  return (
    <AuthColumn>
      <h1 className={AUTH_TITLE}>{clientName} wil toegang</h1>
      <p className="mb-6">
        {administrationName ? <>Tot de administratie <strong>{administrationName}</strong>.</> : 'Tot je administratie.'} Je kunt de toegang later intrekken.
      </p>
      {error && (
        <Alert variant="destructive" role="alert" className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <ul className="mb-7 w-full border-t border-rule text-base leading-6">
        {scopes.map((s) => (
          <li key={s.scope} className="flex gap-3 border-b py-3">
            <CheckIcon className="mt-1 size-4 shrink-0 text-muted-foreground" aria-hidden />
            {s.text}
          </li>
        ))}
        {scopes.length === 0 && <li className="border-b py-3 text-muted-foreground">Alleen basisgegevens van je account.</li>}
      </ul>
      <div className="flex flex-wrap gap-3">
        <Button size="lg" onClick={() => answer(true)} disabled={pending !== null} autoFocus>
          {pending === 'accept' ? 'Bezig...' : 'Toestaan'}
        </Button>
        <Button size="lg" variant="outline" onClick={() => answer(false)} disabled={pending !== null}>
          Weigeren
        </Button>
      </div>
    </AuthColumn>
  );
}
