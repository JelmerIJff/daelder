import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Badge } from '@/components/ui/badge';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { requireSessionCtx } from '@/lib/session';
import { listOpenItems } from '@/services/reports';
import { DateInput, FilterForm, Money, NextPageLink, formatDateNl, param, qs } from '../shared';
import { ReportsNav } from '../reports-nav';

export const metadata: Metadata = { title: 'Openstaande posten' };

export default async function OpenItemsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const ctx = await requireSessionCtx();
  const datum = param(sp, 'datum');
  const soort = param(sp, 'soort');
  const kind = soort === 'debiteuren' ? 'receivable' : soort === 'crediteuren' ? 'payable' : 'all';
  const cursor = param(sp, 'cursor');
  const r = await listOpenItems(ctx, {
    kind,
    ...(datum && /^\d{4}-\d{2}-\d{2}$/.test(datum) ? { date: datum } : {}),
    ...(cursor && /^\d+$/.test(cursor) ? { cursor } : {}),
  });
  return (
    <div>
      <ReportsNav />
      <PageHeader title="Openstaande posten" description={r.asOf ? `Per ${formatDateNl(r.asOf)}.` : 'Alles wat nu openstaat.'} />
      <FilterForm>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="soort">Soort</Label>
          <NativeSelect id="soort" name="soort" defaultValue={soort ?? 'alle'} className="w-44">
            <option value="alle">Debiteuren en crediteuren</option>
            <option value="debiteuren">Debiteuren</option>
            <option value="crediteuren">Crediteuren</option>
          </NativeSelect>
        </div>
        <DateInput label="Peildatum" name="datum" value={r.asOf ?? ''} />
      </FilterForm>
      <div className="mb-6 grid gap-4 sm:grid-cols-2" data-testid="open-totals">
        <div className="rounded-xl p-4 ring-1 ring-foreground/10">
          <p className="text-sm text-muted-foreground">Debiteuren ({r.receivables.count})</p>
          <p className="text-xl font-semibold" data-testid="open-receivables">
            <Money cents={r.receivables.totalCents} />
          </p>
          {r.receivables.unallocatedCents !== 0 && (
            <p className="text-xs text-muted-foreground">
              waarvan zonder factuur: <Money cents={r.receivables.unallocatedCents} />
            </p>
          )}
        </div>
        <div className="rounded-xl p-4 ring-1 ring-foreground/10">
          <p className="text-sm text-muted-foreground">Crediteuren ({r.payables.count})</p>
          <p className="text-xl font-semibold" data-testid="open-payables">
            <Money cents={r.payables.totalCents} />
          </p>
          {r.payables.unallocatedCents !== 0 && (
            <p className="text-xs text-muted-foreground">
              waarvan zonder bon: <Money cents={r.payables.unallocatedCents} />
            </p>
          )}
        </div>
      </div>
      <Table data-testid="open-items">
        <TableHeader>
          <TableRow>
            <TableHead>Soort</TableHead>
            <TableHead>Nummer</TableHead>
            <TableHead>Contact</TableHead>
            <TableHead>Datum</TableHead>
            <TableHead>Vervaldatum</TableHead>
            <TableHead className="text-right">Dagen te laat</TableHead>
            <TableHead className="text-right">Openstaand</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {r.items.length === 0 && (
            <TableRow>
              <TableCell colSpan={7} className="text-muted-foreground">
                Niets openstaand.
              </TableCell>
            </TableRow>
          )}
          {r.items.map((i) => (
            <TableRow key={`${i.kind}-${i.documentId}`}>
              <TableCell>{i.kind === 'sales_invoice' ? 'Debiteur' : 'Crediteur'}</TableCell>
              <TableCell>
                <Link className="underline-offset-4 hover:underline" href={i.kind === 'sales_invoice' ? `/verkoop/${i.documentId}` : `/inkoop/${i.documentId}`}>
                  {i.number ?? 'Zonder nummer'}
                </Link>
              </TableCell>
              <TableCell>{i.contactName ?? '-'}</TableCell>
              <TableCell>{i.documentDate ? formatDateNl(i.documentDate) : '-'}</TableCell>
              <TableCell>{i.dueDate ? formatDateNl(i.dueDate) : '-'}</TableCell>
              <TableCell className="text-right tabular-nums">{i.daysOverdue > 0 ? <Badge variant="destructive">{i.daysOverdue}</Badge> : '0'}</TableCell>
              <TableCell className="text-right">
                <Money cents={i.openCents} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {r.nextCursor && <NextPageLink href={`/rapporten/openstaande-posten${qs({ soort, datum, cursor: r.nextCursor })}`} />}
    </div>
  );
}
