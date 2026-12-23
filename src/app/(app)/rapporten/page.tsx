import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { ReportsNav } from './reports-nav';

export const metadata: Metadata = { title: 'Rapporten' };

const REPORTS = [
  { href: '/rapporten/btw', title: 'Btw-overzicht', text: 'Per kwartaal of jaar, per rubriek van de aangifte, met drill-down naar de boekingsregels en de ICP-lijst.' },
  { href: '/rapporten/winst-verlies', title: 'Winst en verlies', text: 'Omzet en kosten per rekening over een periode.' },
  { href: '/rapporten/balans', title: 'Balans', text: 'Activa, schulden en eigen vermogen op een datum.' },
  { href: '/rapporten/openstaande-posten', title: 'Openstaande posten', text: 'Debiteuren en crediteuren met het aantal dagen te laat.' },
  { href: '/rapporten/grootboekkaart', title: 'Grootboekkaart', text: 'Alle boekingen op een rekening met lopend saldo.' },
  { href: '/rapporten/journaal', title: 'Journaal', text: 'Doorzoekbaar overzicht van alle journaalposten met hun regels.' },
  { href: '/rapporten/kolommenbalans', title: 'Kolommenbalans', text: 'Beginsaldo, debet, credit en eindsaldo per rekening.' },
  { href: '/rapporten/periodes', title: 'Periodes', text: 'Status per kwartaal: open, btw afgesloten of jaar afgesloten.' },
  { href: '/rapporten/export', title: 'Export', text: 'Alle tabellen als CSV, alle documenten als zip en het jaaroverzicht als pdf.' },
];

export default function RapportenPage() {
  return (
    <div>
      <ReportsNav />
      <PageHeader title="Rapporten" description="Alle rapporten lezen rechtstreeks uit het journaal." />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" data-testid="report-cards">
        {REPORTS.map((r) => (
          <Link key={r.href} href={r.href} className="rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
            <Card className="h-full transition-colors hover:bg-muted/50">
              <CardHeader>
                <CardTitle>{r.title}</CardTitle>
                <CardDescription>{r.text}</CardDescription>
              </CardHeader>
            </Card>
          </Link>
        ))}
      </div>
    </div>
  );
}
