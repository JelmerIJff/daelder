import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatEuro } from '@/core/money';
import { formatDateNl, formatQuantity, signedAmount } from '@/core/sales-invoice';
import { allLedgerAccounts } from '@/lib/lookups';
import type { Ctx } from '@/services/context';
import { getJournalEntry } from '@/services/journal';
import type { SalesInvoice } from '@/services/sales-invoices';
import { ImportedBadge } from '@/components/imported-badge';
import { isImportedInvoice } from '@/lib/imported';
import { StatusBadge } from '../status-badge';
import { CreditButton } from './credit-button';

export async function FinalView({ ctx, invoice }: { ctx: Ctx; invoice: SalesInvoice }) {
  const [entry, accounts] = await Promise.all([
    invoice.journalEntryId ? getJournalEntry(ctx, invoice.journalEntryId) : Promise.resolve(null),
    allLedgerAccounts(ctx, true),
  ]);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const kind = invoice.kind;
  const imported = isImportedInvoice(invoice);
  const fmt = (cents: number) => formatEuro(signedAmount(kind, cents));

  return (
    <div className="flex max-w-5xl flex-col gap-6">
      <PageHeader
        title={`${kind === 'credit_note' ? 'Creditfactuur' : 'Factuur'} ${invoice.number ?? ''}`}
        description={`Klant: ${invoice.contactName}`}
        actions={<span className="flex gap-1" data-testid="invoice-status"><StatusBadge status="final" paid={invoice.paid} />{imported && <ImportedBadge />}</span>}
      />
      <span className="sr-only" data-testid="invoice-number">{invoice.number}</span>
      {kind === 'credit_note' && invoice.creditedInvoiceId && (
        <Alert>
          <AlertDescription data-testid="credited-invoice">
            Creditering van factuur <Link className="underline" href={`/verkoop/${invoice.creditedInvoiceId}`}>{invoice.creditedInvoiceNumber ?? ''}</Link>
          </AlertDescription>
        </Alert>
      )}
      <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-4">
        <div><dt className="text-muted-foreground">Factuurdatum</dt><dd>{formatDateNl(invoice.invoiceDate)}</dd></div>
        <div><dt className="text-muted-foreground">Leverdatum</dt><dd>{invoice.deliveryDate ? formatDateNl(invoice.deliveryDate) : '-'}</dd></div>
        <div><dt className="text-muted-foreground">Vervaldatum</dt><dd>{invoice.dueDate ? formatDateNl(invoice.dueDate) : '-'}</dd></div>
        <div><dt className="text-muted-foreground">Referentie</dt><dd>{invoice.reference ?? '-'}</dd></div>
        {invoice.notes && <div className="col-span-2 sm:col-span-4"><dt className="text-muted-foreground">Notities</dt><dd className="whitespace-pre-line">{invoice.notes}</dd></div>}
      </dl>

      <Table data-testid="invoice-lines">
        <TableHeader>
          <TableRow>
            <TableHead>Omschrijving</TableHead>
            <TableHead className="text-right">Aantal</TableHead>
            <TableHead className="text-right">Prijs</TableHead>
            <TableHead>Btw</TableHead>
            <TableHead className="text-right">Bedrag</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {invoice.lines.map((l) => (
            <TableRow key={l.id} data-testid="invoice-line">
              <TableCell>{l.description}</TableCell>
              <TableCell className="text-right tabular-nums">{formatQuantity(l.quantityMilli)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatEuro(l.unitPriceCents)}</TableCell>
              <TableCell>{l.vatCode}</TableCell>
              <TableCell className="text-right tabular-nums">{fmt(l.lineTotalCents)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>

      <dl className="ml-auto grid w-full max-w-xs grid-cols-2 gap-y-1 text-sm" data-testid="invoice-totals">
        <dt>Subtotaal</dt><dd className="text-right tabular-nums">{fmt(invoice.subtotalCents)}</dd>
        <dt>Btw</dt><dd className="text-right tabular-nums">{fmt(invoice.vatCents)}</dd>
        <dt className="font-semibold">Totaal</dt><dd className="text-right font-semibold tabular-nums">{fmt(invoice.totalCents)}</dd>
        <dt>Openstaand</dt>
        <dd className="text-right tabular-nums" data-testid="open-amount">{invoice.paid ? 'Betaald' : formatEuro(invoice.openCents ?? 0)}</dd>
      </dl>

      <div className="flex flex-wrap items-start gap-2">
        {!imported && <Button variant="outline" nativeButton={false} render={<a href={`/verkoop/${invoice.id}/pdf`} target="_blank" rel="noreferrer" />}>Pdf bekijken</Button>}
        {!imported && <Button variant="outline" nativeButton={false} render={<a href={`/verkoop/${invoice.id}/pdf?download`} />}>Pdf downloaden</Button>}
        {kind === 'invoice' && !imported && <CreditButton invoiceId={invoice.id} />}
        <Button variant="ghost" nativeButton={false} render={<Link href="/verkoop" />}>Terug naar verkoop</Button>
      </div>

      {entry && (
        <section className="flex flex-col gap-2">
          <h2 className="text-lg font-semibold">Journaalpost</h2>
          <p className="text-sm text-muted-foreground">Boeking {entry.entryNo} van {formatDateNl(entry.date)}: {entry.description}</p>
          <Table data-testid="journal-entry">
            <TableHeader>
              <TableRow>
                <TableHead>Rekening</TableHead>
                <TableHead className="text-right">Debet</TableHead>
                <TableHead className="text-right">Credit</TableHead>
                <TableHead>Rubriek</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {entry.lines.map((l) => {
                const a = accountById.get(l.ledgerAccountId);
                return (
                  <TableRow key={l.lineNo} data-testid="journal-line">
                    <TableCell>{a ? `${a.code} ${a.name}` : l.ledgerAccountId}</TableCell>
                    <TableCell className="text-right tabular-nums">{l.amountCents > 0 ? formatEuro(l.amountCents) : ''}</TableCell>
                    <TableCell className="text-right tabular-nums">{l.amountCents < 0 ? formatEuro(-l.amountCents) : ''}</TableCell>
                    <TableCell>{l.vatRubric ?? ''}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </section>
      )}
    </div>
  );
}
