import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { requireSessionCtx } from '@/lib/session';
import { getBalanceSheet, todayInNetherlands } from '@/services/reports';
import { DateInput, FilterForm, Money, formatDateNl, parseDate } from '../shared';
import { ReportsNav } from '../reports-nav';

export const metadata: Metadata = { title: 'Balans' };

type Rows = { accountId: string; code: string; name: string; amountCents: number }[];

function Side({ title, rows, total, testId, extra }: { title: string; rows: Rows; total: number; testId: string; extra?: React.ReactNode }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{title}</TableHead>
          <TableHead className="text-right">Bedrag</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.length === 0 && !extra && (
          <TableRow>
            <TableCell colSpan={2} className="text-muted-foreground">
              Geen saldi.
            </TableCell>
          </TableRow>
        )}
        {rows.map((a) => (
          <TableRow key={a.accountId}>
            <TableCell>
              {a.code} {a.name}
            </TableCell>
            <TableCell className="text-right">
              <Money cents={a.amountCents} />
            </TableCell>
          </TableRow>
        ))}
        {extra}
        <TableRow>
          <TableCell className="font-medium">Totaal {title.toLowerCase()}</TableCell>
          <TableCell className="text-right font-medium" data-testid={testId}>
            <Money cents={total} />
          </TableCell>
        </TableRow>
      </TableBody>
    </Table>
  );
}

export default async function BalansPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const ctx = await requireSessionCtx();
  const date = parseDate(sp, 'datum', todayInNetherlands());
  const b = await getBalanceSheet(ctx, { date });
  const resultRows = (
    <>
      {b.currentYearResultCents !== 0 || b.priorYearsResultCents === 0 ? (
        <TableRow data-testid="balance-current-result">
          <TableCell>Resultaat lopend boekjaar</TableCell>
          <TableCell className="text-right">
            <Money cents={b.currentYearResultCents} />
          </TableCell>
        </TableRow>
      ) : null}
      {b.priorYearsResultCents !== 0 && (
        <TableRow data-testid="balance-prior-result">
          <TableCell>Resultaat eerdere jaren (nog niet afgesloten)</TableCell>
          <TableCell className="text-right">
            <Money cents={b.priorYearsResultCents} />
          </TableCell>
        </TableRow>
      )}
    </>
  );
  return (
    <div>
      <ReportsNav />
      <PageHeader title="Balans" description={`Per ${formatDateNl(b.date)}.`} />
      <FilterForm>
        <DateInput label="Peildatum" name="datum" value={b.date} />
      </FilterForm>
      {b.balanced ? (
        <p className="mb-4 text-sm font-medium text-green-700 dark:text-green-400" data-testid="balance-status" role="status">
          De balans is in evenwicht.
        </p>
      ) : (
        <Alert variant="destructive" className="mb-4" data-testid="balance-warning">
          <AlertTitle>De balans is niet in evenwicht</AlertTitle>
          <AlertDescription>
            Activa en passiva verschillen <Money cents={b.assetsCents - b.liabilitiesAndEquityCents} />. Dat hoort niet te kunnen; neem contact op voordat je verder boekt.
          </AlertDescription>
        </Alert>
      )}
      <div className="grid gap-8 lg:grid-cols-2">
        <Side title="Activa" rows={b.assets} total={b.assetsCents} testId="balance-assets" />
        <div className="flex flex-col gap-6">
          <Side title="Schulden" rows={b.liabilities} total={b.liabilitiesCents} testId="balance-liabilities" />
          <Side title="Eigen vermogen" rows={b.equity} total={b.equityCents + b.resultCents} testId="balance-equity" extra={resultRows} />
        </div>
      </div>
      <p className="mt-4 text-sm text-muted-foreground">
        Totaal passiva: <span data-testid="balance-passiva"><Money cents={b.liabilitiesAndEquityCents} /></span>
      </p>
    </div>
  );
}
