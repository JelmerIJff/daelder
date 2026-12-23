import type { Metadata } from 'next';
import { AuthShell } from '@/components/auth-shell';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { listMyAdministrationsCached, requireSession } from '@/lib/session';
import { AdministrationPicker } from './picker';

export const metadata: Metadata = { title: 'Administratie kiezen' };

export default async function ChooseAdministrationPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireSession();
  const params = await searchParams;
  const administrations = await listMyAdministrationsCached(session.user.id);
  const active = (session.session as { activeAdministrationId?: string | null }).activeAdministrationId ?? null;
  return (
    <AuthShell>
      {administrations.length === 0 ? (
        <Alert variant="destructive" role="alert">
          <AlertTitle>Geen administratie</AlertTitle>
          <AlertDescription>Je account is nog niet gekoppeld aan een administratie. Vraag de beheerder om toegang.</AlertDescription>
        </Alert>
      ) : (
        <AdministrationPicker administrations={administrations} activeId={active} oauth={'sig' in params} />
      )}
    </AuthShell>
  );
}
