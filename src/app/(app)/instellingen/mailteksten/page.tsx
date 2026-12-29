import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { EXAMPLE_VALUES, MAIL_PLACEHOLDER_NAMES, fillMailText } from '@/core/invoice-mail';
import { requireSessionCtx, sessionCan } from '@/lib/session';
import { invoiceMailAvailable, listMailTemplates } from '@/services/invoice-mails';
import { SettingsSection } from '../section';
import { TextForm } from './text-form';

export const metadata: Metadata = { title: 'Mailteksten' };

export default async function MailtekstenPage() {
  const ctx = await requireSessionCtx();
  if (!invoiceMailAvailable()) notFound();
  const [templates, mayChange] = await Promise.all([listMailTemplates(ctx), sessionCan('administration.mail_texts')]);
  const example = (name: string) => fillMailText({ subject: name, body: '' }, { ...EXAMPLE_VALUES, language: 'nl' }).subject;
  return (
    <div className="flex max-w-4xl flex-col">
      <PageHeader
        title="Mailteksten"
        description="De tekst die klaarstaat als je een factuur mailt. Per mail kun je hem nog aanpassen."
        actions={<Button variant="outline" nativeButton={false} render={<Link href="/instellingen" />}>Terug naar instellingen</Button>}
      />
      <p className="mb-6 text-sm text-muted-foreground">Je mag een factuur alleen digitaal sturen als je klant dat goedvindt. Daelder houdt dat niet per klant bij.</p>
      {templates.map((t) => <TextForm key={`${t.kind}-${t.language}`} template={t} mayChange={mayChange} />)}
      <SettingsSection title="Invulvelden" description="Daelder vult deze in als je een mail opent. Rechts staat een voorbeeld.">
        <ul className="border-t border-rule" data-testid="placeholders">
          {MAIL_PLACEHOLDER_NAMES.map((name) => (
            <li key={name} className="grid grid-cols-2 gap-x-4 border-b py-1.5 text-sm"><span>{name}</span><span className="text-muted-foreground">{example(name)}</span></li>
          ))}
        </ul>
      </SettingsSection>
    </div>
  );
}
