'use client';

import { BuildingIcon } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { authClient } from '@/lib/auth-client';
import { chooseAdministration } from './actions';

export function AdministrationPicker({
  administrations,
  activeId,
  oauth,
}: {
  administrations: { id: string; name: string }[];
  activeId: string | null;
  oauth: boolean;
}) {
  const router = useRouter();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const autoStarted = useRef(false);

  async function choose(id: string) {
    setPendingId(id);
    setError(null);
    try {
      const result = await chooseAdministration(id);
      if (!result.ok) {
        setError(result.error);
        setPendingId(null);
        return;
      }
      if (oauth) {
        // Resume the OAuth flow after the post-login step; the client follows the returned redirect.
        const res = await authClient.$fetch('/oauth2/continue', { method: 'POST', body: { postLogin: true } });
        if (res.error) {
          setError('De koppeling kon niet worden voortgezet. Probeer het opnieuw vanuit de applicatie.');
          setPendingId(null);
        }
        return;
      }
      router.push('/');
      router.refresh();
    } catch {
      setError('Kiezen is niet gelukt. Probeer het opnieuw.');
      setPendingId(null);
    }
  }

  const single = administrations.length === 1 ? administrations[0] : undefined;
  useEffect(() => {
    if (single && !autoStarted.current) {
      autoStarted.current = true;
      void choose(single.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [single?.id]);

  if (single && !error) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Administratie openen</CardTitle>
          <CardDescription>{single.name} wordt geopend...</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Administratie kiezen</CardTitle>
        <CardDescription>Met welke administratie wil je werken?</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {error && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {administrations.map((a, i) => (
          <Button
            key={a.id}
            variant={a.id === activeId ? 'secondary' : 'outline'}
            size="lg"
            className="justify-start"
            disabled={pendingId !== null}
            autoFocus={i === 0}
            onClick={() => choose(a.id)}
          >
            <BuildingIcon /> {a.name}
            {a.id === activeId && <span className="ml-auto text-xs text-muted-foreground">actief</span>}
          </Button>
        ))}
      </CardContent>
    </Card>
  );
}
