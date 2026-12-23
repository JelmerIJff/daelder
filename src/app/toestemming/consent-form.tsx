'use client';

import { CheckIcon } from 'lucide-react';
import { useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { authClient } from '@/lib/auth-client';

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
    <Card>
      <CardHeader>
        <CardTitle>{clientName} wil toegang</CardTitle>
        <CardDescription>
          {administrationName ? <>Tot de administratie <strong>{administrationName}</strong>.</> : 'Tot je administratie.'} Je kunt de toegang later intrekken.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {error && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <ul className="flex flex-col gap-2 text-sm">
          {scopes.map((s) => (
            <li key={s.scope} className="flex gap-2">
              <CheckIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
              {s.text}
            </li>
          ))}
          {scopes.length === 0 && <li className="text-muted-foreground">Alleen basisgegevens van je account.</li>}
        </ul>
      </CardContent>
      <CardFooter className="gap-2">
        <Button className="flex-1" onClick={() => answer(true)} disabled={pending !== null} autoFocus>
          {pending === 'accept' ? 'Bezig...' : 'Toestaan'}
        </Button>
        <Button className="flex-1" variant="outline" onClick={() => answer(false)} disabled={pending !== null}>
          Weigeren
        </Button>
      </CardFooter>
    </Card>
  );
}
