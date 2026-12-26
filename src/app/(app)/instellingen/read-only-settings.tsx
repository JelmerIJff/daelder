import type { Administration } from '@/services/administration';
import { SettingsSection } from './section';

/** The settings only an owner changes, for everybody else to read. */
export function ReadOnlySettings({ administration: a, hasLogo, nextNumber }: { administration: Administration; hasLogo: boolean; nextNumber: string }) {
  const facts: [string, string | null][] = [
    ['Naam', a.name],
    ['Juridische naam', a.legalName],
    ['Adres', [a.addressLine1, a.addressLine2, [a.postalCode, a.city].filter(Boolean).join(' ')].filter(Boolean).join(', ')],
    ['Land', a.countryCode],
    ['KVK-nummer', a.kvkNumber],
    ['Btw-id', a.vatId],
    ['IBAN', a.iban],
    ['E-mailadres', a.email],
    ['Telefoon', a.phone],
    ['Betaaltermijn', `${a.defaultPaymentTermDays} dagen`],
    ['Btw-aangifte', a.vatPeriod === 'quarter' ? 'Per kwartaal' : 'Geen btw-aangifte'],
    ['Factuurvoettekst', a.invoiceFooter],
    ['Volgend factuurnummer', nextNumber],
    ['Logo', hasLogo ? 'Ingesteld' : 'Niet ingesteld'],
  ];
  return (
    <SettingsSection title="Bedrijfsgegevens" description="Alleen een eigenaar kan deze gegevens, het logo en de factuurnummering wijzigen.">
      <dl className="border-t border-rule" data-testid="company-facts">
        {facts.map(([label, value]) => (
          <div key={label} className="grid gap-x-4 border-b py-2 @lg:grid-cols-[12rem_1fr]">
            <dt className="text-sm text-muted-foreground">{label}</dt>
            <dd className="min-w-0 whitespace-pre-line wrap-anywhere">{value || '-'}</dd>
          </div>
        ))}
      </dl>
    </SettingsSection>
  );
}
