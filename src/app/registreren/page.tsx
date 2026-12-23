import type { Metadata } from 'next';
import { AuthShell } from '@/components/auth-shell';
import { resolveRegistrationToken } from '@/lib/registration-tokens';
import { AUTH_TITLE, AuthColumn } from '../login/auth-column';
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
        <AuthColumn>
          <div role="alert">
            <h1 className={AUTH_TITLE}>Registratielink ongeldig</h1>
            <p>Deze link is ongeldig, verlopen of al gebruikt. Vraag de beheerder om een nieuwe registratielink.</p>
          </div>
        </AuthColumn>
      )}
    </AuthShell>
  );
}
