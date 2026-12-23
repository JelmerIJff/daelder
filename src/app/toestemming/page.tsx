import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { AuthShell } from '@/components/auth-shell';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { getAuth } from '@/lib/auth';
import { listMyAdministrationsCached, requireSession } from '@/lib/session';
import { ConsentForm } from './consent-form';

export const metadata: Metadata = { title: 'Toestemming' };

const SCOPE_TEXT: Record<string, string> = {
  read: 'Gegevens lezen: facturen, bonnen, banktransacties, rapporten en instellingen bekijken.',
  write: 'Gegevens wijzigen: facturen maken, bonnen en banktransacties boeken en gegevens aanpassen.',
};

async function clientName(clientId: string): Promise<string> {
  try {
    const client = (await getAuth().api.getOAuthClientPublic({ query: { client_id: clientId }, headers: await headers() })) as {
      client_name?: string;
      name?: string;
    };
    return client.client_name ?? client.name ?? clientId;
  } catch {
    return clientId;
  }
}

export default async function ConsentPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireSession();
  const params = await searchParams;
  const clientId = typeof params.client_id === 'string' ? params.client_id : null;
  const scopeParam = typeof params.scope === 'string' ? params.scope : '';
  if (!clientId || !('sig' in params)) {
    return (
      <AuthShell>
        <Alert variant="destructive" role="alert">
          <AlertTitle>Geen koppelverzoek</AlertTitle>
          <AlertDescription>Deze pagina is alleen bedoeld voor een verzoek van een externe applicatie, zoals Claude.</AlertDescription>
        </Alert>
      </AuthShell>
    );
  }
  const scopes = scopeParam.split(' ').filter((s) => s in SCOPE_TEXT);
  const active = (session.session as { activeAdministrationId?: string | null }).activeAdministrationId;
  const administration = (await listMyAdministrationsCached(session.user.id)).find((a) => a.id === active);
  const name = await clientName(clientId);
  return (
    <AuthShell>
      <ConsentForm
        clientName={name}
        administrationName={administration?.name ?? null}
        scopes={scopes.map((s) => ({ scope: s, text: SCOPE_TEXT[s]! }))}
        allScopes={scopeParam}
      />
    </AuthShell>
  );
}
