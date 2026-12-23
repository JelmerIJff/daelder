'use client';

import { KeyRoundIcon } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { authClient } from '@/lib/auth-client';

export function RegisterForm({ token, name }: { token: string; name: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function register() {
    setPending(true);
    setError(null);
    try {
      const res = await authClient.passkey.addPasskey({ context: token, name: 'Passkey' });
      if (res.error) {
        setError('Het aanmaken van de passkey is niet gelukt. Probeer het opnieuw of vraag een nieuwe link.');
        setPending(false);
        return;
      }
      router.push('/login');
    } catch {
      setError('Het aanmaken van de passkey is niet gelukt. Probeer het opnieuw of vraag een nieuwe link.');
      setPending(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Passkey aanmaken</CardTitle>
        <CardDescription>Welkom, {name}. Maak een passkey aan om voortaan in te loggen met je vingerafdruk, gezicht of beveiligingssleutel.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {error && (
          <Alert variant="destructive" role="alert">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <Button size="lg" onClick={register} disabled={pending} autoFocus>
          <KeyRoundIcon /> {pending ? 'Bezig...' : 'Passkey aanmaken'}
        </Button>
      </CardContent>
    </Card>
  );
}
