import type { Metadata } from 'next';
import { PageHeader } from '@/components/form-bits';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { requireSessionCtx } from '@/lib/session';
import { getProfitAndLoss } from '@/services/reports';
import { FilterForm, Money, YearSelect, formatDateNl, param, parseYear } from '../shared';
import { ReportsNav } from '../reports-nav';

export const metadata: Metadata = { title: 'Winst en verlies' };

export default async function WinstVerliesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const ctx = await requireSessionCtx();
  const year = parseYear(sp);
  const kw = param(sp, 'kwartaal');
  const quarter = kw && ['1', '2', '3', '4'].includes(kw) ? Number(kw) : null;
  const pl = await getProfitAndLoss(ctx, { year, ...(quarter ? { quarter } : {}) });
  const section = (title: string, rows: typeof pl.revenue, total: number, testId: string) => (
    <>
      <TableRow className="bg-muted/40">
        <TableCell colSpan={2} className="font-medium">
          {title}
        </TableCell>
      </TableRow>
      {rows.length === 0 && (
        <TableRow>
          <TableCell colSpan={2} className="text-muted-foreground">
            Geen boekingen.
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
      <TableRow>
        <TableCell className="font-medium">Totaal {title.toLowerCase()}</TableCell>
        <TableCell className="text-right font-medium" data-testid={testId}>
          <Money cents={total} />
        </TableCell>
      </TableRow>
    </>
  );
  return (
    <div className="max-w-3xl">
      <ReportsNav />
      <PageHeader title="Winst en verlies" description={`Van ${formatDateNl(pl.period.from)} tot en met ${formatDateNl(pl.period.to)}, op boekingsdatum.`} />
      <FilterForm>
        <YearSelect year={year} />
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="kwartaal">Periode</Label>
          <NativeSelect id="kwartaal" name="kwartaal" defaultValue={quarter ? String(quarter) : 'jaar'} className="w-40">
            <option value="jaar">Heel jaar</option>
            <option value="1">Kwartaal 1</option>
            <option value="2">Kwartaal 2</option>
            <option value="3">Kwartaal 3</option>
            <option value="4">Kwartaal 4</option>
          </NativeSelect>
        </div>
      </FilterForm>
      <Table data-testid="pl-table">
        <TableHeader>
          <TableRow>
            <TableHead>Rekening</TableHead>
            <TableHead className="text-right">Bedrag</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {section('Omzet', pl.revenue, pl.revenueTotalCents, 'pl-revenue')}
          {section('Kosten', pl.expenses, pl.expenseTotalCents, 'pl-expenses')}
        </TableBody>
        <TableFooter>
          <TableRow>
            <TableCell className="font-medium">{pl.resultCents < 0 ? 'Verlies' : 'Winst'}</TableCell>
            <TableCell className="text-right font-medium" data-testid="pl-result">
              <Money cents={pl.resultCents} />
            </TableCell>
          </TableRow>
        </TableFooter>
      </Table>
    </div>
  );
}
