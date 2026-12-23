import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatEuro } from '@/core/money';
import { formatDateNl } from '@/core/sales-invoice';
import { requireSessionCtx } from '@/lib/session';
import { listPurchaseDocuments } from '@/services/purchases';
import { ExtractionBadge, PurchaseStatusBadge } from './status-badge';
import { UploadArea } from './upload-area';
import { ImportedBadge } from '@/components/imported-badge';
import { isImportedPurchase } from '@/lib/imported';

export const metadata: Metadata = { title: 'Inkoop' };

export default async function InkoopPage({ searchParams }: { searchParams: Promise<{ cursor?: string }> }) {
  const { cursor } = await searchParams;
  const ctx = await requireSessionCtx();
  const { items, nextCursor } = await listPurchaseDocuments(ctx, { cursor: cursor || undefined });
  return (
    <div className="flex max-w-5xl flex-col gap-6">
      <PageHeader title="Inkoop" description="Bonnen en inkoopfacturen. Upload een stuk, controleer het voorstel en boek." />
      <UploadArea />
      <Table data-testid="purchase-list">
        <TableHeader>
          <TableRow>
            <TableHead>Datum</TableHead>
            <TableHead>Leverancier</TableHead>
            <TableHead>Omschrijving</TableHead>
            <TableHead className="text-right">Totaal</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.length === 0 && <TableRow><TableCell colSpan={5} className="text-muted-foreground">Nog geen inkoopstukken.</TableCell></TableRow>}
          {items.map((d) => (
            <TableRow key={d.id}>
              <TableCell>
                <Link className="font-medium underline-offset-4 hover:underline" href={`/inkoop/${d.id}`}>{d.invoiceDate ? formatDateNl(d.invoiceDate) : 'Zonder datum'}</Link>
              </TableCell>
              <TableCell>{d.contactName ?? <span className="text-muted-foreground">Nog te kiezen</span>}</TableCell>
              <TableCell>{d.description ?? d.invoiceNumber ?? ''}</TableCell>
              <TableCell className="text-right tabular-nums">
                {d.totalCents === null ? '' : formatEuro(d.totalCents)}
                {d.currency !== 'EUR' && <span className="ml-1 text-xs text-muted-foreground">({d.currency})</span>}
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap gap-1">
                  <PurchaseStatusBadge status={d.status} paid={d.paid} />
                  {d.status === 'draft' && <ExtractionBadge status={d.extractionStatus} />}
                  {isImportedPurchase(d) && <ImportedBadge />}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {nextCursor && <div><Button variant="outline" nativeButton={false} render={<Link href={`/inkoop?cursor=${nextCursor}`} />}>Volgende pagina</Button></div>}
    </div>
  );
}
