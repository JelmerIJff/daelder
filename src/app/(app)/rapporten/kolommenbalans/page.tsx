import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { requireSessionCtx } from '@/lib/session';
import { getTrialBalance } from '@/services/reports';
import { FilterForm, Money, YearSelect, formatDateNl, parseYear, qs } from '../shared';
import { ReportsNav } from '../reports-nav';

export const metadata: Metadata = { title: 'Kolommenbalans' };

export default async function TrialBalancePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const ctx = await requireSessionCtx();
  const year = parseYear(sp);
  const tb = await getTrialBalance(ctx, { year });
  const sum = (f: (i: (typeof tb.items)[number]) => number) => tb.items.reduce((a, i) => a + f(i), 0);
  return (
    <div>
      <ReportsNav />
      <PageHeader title="Kolommenbalans" description={`Van ${formatDateNl(tb.period.from)} tot en met ${formatDateNl(tb.period.to)}.`} />
      <FilterForm>
        <YearSelect year={year} />
      </FilterForm>
      <Table data-testid="trial-balance">
        <TableHeader>
          <TableRow>
            <TableHead>Rekening</TableHead>
            <TableHead className="text-right">Beginsaldo</TableHead>
            <TableHead className="text-right">Debet</TableHead>
            <TableHead className="text-right">Credit</TableHead>
            <TableHead className="text-right">Eindsaldo</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {tb.items.length === 0 && (
            <TableRow>
              <TableCell colSpan={5} className="text-muted-foreground">
                Geen boekingen.
              </TableCell>
            </TableRow>
          )}
          {tb.items.map((i) => (
            <TableRow key={i.accountId}>
              <TableCell>
                <Link className="underline-offset-4 hover:underline" href={`/rapporten/grootboekkaart${qs({ rekening: i.accountId, jaar: year })}`}>
                  {i.code} {i.name}
                </Link>
              </TableCell>
              <TableCell className="text-right"><Money cents={i.openingBalanceCents} /></TableCell>
              <TableCell className="text-right"><Money cents={i.debitCents} /></TableCell>
              <TableCell className="text-right"><Money cents={i.creditCents} /></TableCell>
              <TableCell className="text-right"><Money cents={i.closingBalanceCents} /></TableCell>
            </TableRow>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow>
            <TableCell className="font-medium">Totaal</TableCell>
            <TableCell className="text-right"><Money cents={sum((i) => i.openingBalanceCents)} /></TableCell>
            <TableCell className="text-right" data-testid="tb-debit"><Money cents={sum((i) => i.debitCents)} /></TableCell>
            <TableCell className="text-right" data-testid="tb-credit"><Money cents={sum((i) => i.creditCents)} /></TableCell>
            <TableCell className="text-right"><Money cents={sum((i) => i.closingBalanceCents)} /></TableCell>
          </TableRow>
        </TableFooter>
      </Table>
    </div>
  );
}
