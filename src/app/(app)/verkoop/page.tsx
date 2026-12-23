import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatEuro } from '@/core/money';
import { formatDateNl, signedAmount } from '@/core/sales-invoice';
import { requireSessionCtx } from '@/lib/session';
import { listSalesInvoices } from '@/services/sales-invoices';
import { ImportedBadge } from '@/components/imported-badge';
import { isImportedInvoice } from '@/lib/imported';
import { StatusBadge } from './status-badge';

export const metadata: Metadata = { title: 'Verkoop' };

export default async function VerkoopPage({ searchParams }: { searchParams: Promise<{ cursor?: string }> }) {
  const { cursor } = await searchParams;
  const ctx = await requireSessionCtx();
  const { items, nextCursor } = await listSalesInvoices(ctx, { cursor: cursor || undefined });
  return (
    <div className="flex max-w-5xl flex-col">
      <PageHeader title="Verkoop" description="Verkoopfacturen en creditfacturen." actions={<Button nativeButton={false} render={<Link href="/verkoop/nieuw" />}>Nieuwe factuur</Button>} />
      <Table data-testid="invoice-list">
        <TableHeader>
          <TableRow>
            <TableHead>Nummer</TableHead>
            <TableHead>Datum</TableHead>
            <TableHead>Klant</TableHead>
            <TableHead className="text-right">Totaal</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.length === 0 && <TableRow><TableCell colSpan={5} className="text-muted-foreground">Nog geen facturen.</TableCell></TableRow>}
          {items.map((i) => (
            <TableRow key={i.id}>
              <TableCell>
                <Link className="font-medium underline-offset-4 hover:underline" href={`/verkoop/${i.id}`}>{i.number ?? 'Concept'}</Link>
                {i.kind === 'credit_note' && <span className="ml-2 text-xs text-muted-foreground">Creditfactuur</span>}
              </TableCell>
              <TableCell>{formatDateNl(i.invoiceDate)}</TableCell>
              <TableCell>{i.contactName}</TableCell>
              <TableCell className="text-right tabular-nums">{formatEuro(signedAmount(i.kind, i.totalCents))}</TableCell>
              <TableCell><div className="flex flex-wrap gap-1"><StatusBadge status={i.status} paid={i.paid} />{isImportedInvoice(i) && <ImportedBadge />}</div></TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {nextCursor && <div className="mt-4"><Button variant="outline" nativeButton={false} render={<Link href={`/verkoop?cursor=${nextCursor}`} />}>Volgende pagina</Button></div>}
    </div>
  );
}
