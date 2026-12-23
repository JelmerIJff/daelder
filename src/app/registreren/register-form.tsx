'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { authClient } from '@/lib/auth-client';
import { AUTH_TITLE, AuthColumn } from '../login/auth-column';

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
    <AuthColumn>
      <h1 className={AUTH_TITLE}>Passkey aanmaken</h1>
      <p className="mb-7">Welkom, {name}. Maak een passkey aan om voortaan in te loggen met je vingerafdruk, gezicht of beveiligingssleutel.</p>
      {error && (
        <Alert variant="destructive" role="alert" className="mb-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Button size="lg" className="h-14 px-7 text-lg" onClick={register} disabled={pending} autoFocus>
        {pending ? 'Bezig...' : 'Passkey aanmaken'}
      </Button>
    </AuthColumn>
  );
}
