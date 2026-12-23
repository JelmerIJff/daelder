'use client';

import { KeyRoundIcon } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { authClient, isOAuthFlow } from '@/lib/auth-client';

export function LoginForm() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signIn() {
    setPending(true);
    setError(null);
    try {
      const res = await authClient.signIn.passkey();
      if (res.error) {
        setError('Inloggen met je passkey is niet gelukt. Probeer het opnieuw.');
        setPending(false);
        return;
      }
      // In an OAuth flow the oauth-provider plugin answers with a redirect that the client follows.
      if (!isOAuthFlow(window.location.search)) {
        router.push('/');
        router.refresh();
      }
    } catch {
      setError('Inloggen met je passkey is niet gelukt. Probeer het opnieuw.');
      setPending(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Inloggen</CardTitle>
        <CardDescription>Log in met je passkey. Een wachtwoord is niet nodig.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {error && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <Button size="lg" onClick={signIn} disabled={pending} autoFocus>
          <KeyRoundIcon /> {pending ? 'Bezig met inloggen...' : 'Inloggen met passkey'}
        </Button>
        <p className="text-sm text-muted-foreground">Nog geen passkey? Vraag een registratielink aan de beheerder.</p>
      </CardContent>
    </Card>
  );
}
