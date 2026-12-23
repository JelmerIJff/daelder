import type { Metadata } from 'next';
import { AuthShell } from '@/components/auth-shell';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { resolveRegistrationToken } from '@/lib/registration-tokens';
import { RegisterForm } from './register-form';

export const metadata: Metadata = { title: 'Passkey aanmaken' };

export default async function RegisterPage({ searchParams }: { searchParams: Promise<{ token?: string | string[] }> }) {
  const { token } = await searchParams;
  const value = typeof token === 'string' ? token : '';
  const user = value ? await resolveRegistrationToken(value) : null;
  return (
    <AuthShell>
      {user ? (
        <RegisterForm token={value} name={user.name} />
      ) : (
        <Alert variant="destructive" role="alert">
          <AlertTitle>Registratielink ongeldig</AlertTitle>
          <AlertDescription>Deze link is ongeldig, verlopen of al gebruikt. Vraag de beheerder om een nieuwe registratielink.</AlertDescription>
        </Alert>
      )}
    </AuthShell>
  );
}
