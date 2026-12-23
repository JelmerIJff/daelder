import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { formatDateNl } from '@/core/sales-invoice';
import { requireSessionCtx } from '@/lib/session';
import { getDashboard } from '@/services/reports';
import { Money } from './rapporten/shared';

export const metadata: Metadata = { title: 'Dashboard' };

function DashCard({ title, description, testId, href, children }: { title: string; description?: string; testId: string; href?: string; children: React.ReactNode }) {
  const body = (
    <Card className={`h-full ${href ? 'transition-colors hover:bg-muted/50' : ''}`} data-testid={testId}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent className="flex flex-col gap-1">{children}</CardContent>
    </Card>
  );
  return href ? (
    <Link href={href} className="rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      {body}
    </Link>
  ) : (
    body
  );
}

export default async function DashboardPage() {
  const ctx = await requireSessionCtx();
  const d = await getDashboard(ctx);
  const payable = d.vat.totalCents >= 0;
  const prev = d.previousQuarterVat;
  return (
    <div className="max-w-5xl">
      <PageHeader title="Dashboard" description={`Stand van zaken per ${formatDateNl(d.date)}.`} />
      <div className="grid gap-4 md:grid-cols-2" data-testid="dashboard">
        <DashCard
          title={`Btw kwartaal ${d.vat.quarter} ${d.vat.year}`}
          description={`Aangifte uiterlijk ${formatDateNl(d.vat.returnDueDate)}`}
          testId="card-vat"
          href={`/rapporten/btw?jaar=${d.vat.year}&kwartaal=${d.vat.quarter}`}
        >
          <p className="text-2xl font-semibold" data-testid="vat-amount">
            <Money cents={Math.abs(d.vat.totalCents)} />
          </p>
          <p className="text-sm text-muted-foreground">{payable ? 'te betalen' : 'terug te vragen'} (exact, nog niet afgerond)</p>
          {prev && !prev.vatLocked && (
            <p className="mt-2 text-sm text-amber-700 dark:text-amber-400" data-testid="vat-previous-open">
              Kwartaal {prev.quarter} {prev.year} is nog niet afgesloten (aangifte uiterlijk {formatDateNl(prev.returnDueDate)}).
            </p>
          )}
        </DashCard>
        <DashCard title="Onverwerkte banktransacties" testId="card-bank" href="/bank/verwerken">
          <p className="text-2xl font-semibold" data-testid="bank-unprocessed">
            {d.bank.unprocessedCount}
          </p>
          <p className="text-sm text-muted-foreground">{d.bank.unprocessedCount === 0 ? 'Alles is verwerkt.' : 'Naar verwerken'}</p>
          {d.bank.unprocessedOnArchivedAccounts > 0 && <p className="text-sm text-muted-foreground">waarvan {d.bank.unprocessedOnArchivedAccounts} op gearchiveerde rekeningen</p>}
        </DashCard>
        <DashCard title="Inkoopbonnen zonder betaling" testId="card-purchases" href="/inkoop">
          <p className="text-2xl font-semibold" data-testid="purchases-unpaid">
            {d.purchases.unpaidCount} <span className="text-base font-normal text-muted-foreground">(<Money cents={d.purchases.unpaidCents} />)</span>
          </p>
          {d.purchases.draftCount > 0 && <p className="text-sm text-muted-foreground">{d.purchases.draftCount} conceptbon{d.purchases.draftCount === 1 ? '' : 'nen'} nog te boeken</p>}
        </DashCard>
        <DashCard title="Verkoopfacturen" testId="card-sales" href="/rapporten/openstaande-posten?soort=debiteuren">
          <p className="text-sm text-muted-foreground">Openstaand</p>
          <p className="text-2xl font-semibold" data-testid="sales-open">
            {d.sales.openCount} <span className="text-base font-normal text-muted-foreground">(<Money cents={d.sales.openCents} />)</span>
          </p>
          <p className="mt-1 text-sm text-muted-foreground">Te laat</p>
          <p className={`text-lg font-semibold ${d.sales.overdueCount > 0 ? 'text-destructive' : ''}`} data-testid="sales-overdue">
            {d.sales.overdueCount} <span className="text-base font-normal text-muted-foreground">(<Money cents={d.sales.overdueCents} />)</span>
          </p>
        </DashCard>
      </div>
    </div>
  );
}
