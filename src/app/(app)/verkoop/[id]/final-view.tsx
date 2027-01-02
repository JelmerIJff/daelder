import Link from 'next/link';
import { Money } from '@/components/money';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { documentCreditText } from '@/core/document-credit';
import { paymentLinkHost } from '@/core/payment-link';
import { formatDateNl, formatQuantity, signedAmount } from '@/core/sales-invoice';
import { allLedgerAccounts } from '@/lib/lookups';
import { sessionCan } from '@/lib/session';
import type { Ctx } from '@/services/context';
import { invoiceMailAvailable, listInvoiceMails } from '@/services/invoice-mails';
import { getJournalEntry } from '@/services/journal';
import type { SalesInvoice } from '@/services/sales-invoices';
import { ImportedBadge } from '@/components/imported-badge';
import { CorrectionNote } from '@/components/vat-correction';
import { isImportedInvoice } from '@/lib/imported';
import { todayInNetherlands } from '@/services/reports';
import { getVatPeriod } from '@/services/vat-period';
import { LANGUAGE_NAMES } from '@/core/invoice-language';
import { StatusBadge } from '../status-badge';
import { TitleRow } from '../title-row';
import { TotalRow, Totals } from '../totals';
import { CreditButton } from './credit-button';
import { MailHistory } from './mail-history';

export async function FinalView({ ctx, invoice }: { ctx: Ctx; invoice: SalesInvoice }) {
  const [entry, accounts, vatPeriod, mails] = await Promise.all([
    invoice.journalEntryId ? getJournalEntry(ctx, invoice.journalEntryId) : Promise.resolve(null),
    allLedgerAccounts(ctx, true),
    getVatPeriod(ctx),
    listInvoiceMails(ctx, invoice.id),
  ]);
  const withVat = vatPeriod !== 'none';
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const kind = invoice.kind;
  const imported = isImportedInvoice(invoice);
  const amountOf = (cents: number) => <Money cents={signedAmount(kind, cents)} bare />;
  const canCredit = await sessionCan('sales_invoice.create_credit_note_draft');
  const canMail = !imported && invoiceMailAvailable() && (await sessionCan('sales_invoice.mail'));
  const credit = documentCreditText('sales', signedAmount(kind, invoice.totalCents), invoice.openCents ?? 0);
  const overdue = kind === 'invoice' && !invoice.paid && invoice.dueDate !== null && invoice.dueDate < todayInNetherlands();

  return (
    <div className="flex max-w-5xl flex-col gap-6">
      <TitleRow title={`${kind === 'credit_note' ? 'Creditfactuur' : 'Factuur'} ${invoice.number ?? ''}`} description={`Klant: ${invoice.contactName}`}>
        <span className="flex gap-1" data-testid="invoice-status"><StatusBadge status="final" paid={invoice.paid} overdue={overdue} />{imported && <ImportedBadge />}</span>
      </TitleRow>
      <span className="sr-only" data-testid="invoice-number">{invoice.number}</span>
      {kind === 'credit_note' && invoice.creditedInvoiceId && (
        <Alert>
          <AlertDescription data-testid="credited-invoice">
            Creditering van factuur <Link className="underline" href={`/verkoop/${invoice.creditedInvoiceId}`}>{invoice.creditedInvoiceNumber ?? ''}</Link>
          </AlertDescription>
        </Alert>
      )}
      {invoice.correctsQuarter && <CorrectionNote quarter={invoice.correctsQuarter} />}
      {credit && <Alert role="note" data-testid="document-credit"><AlertDescription className="hyphens-auto wrap-anywhere">{credit}</AlertDescription></Alert>}
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 border-t border-rule pt-4 @2xl/main:grid-cols-4">
        <div><dt className="text-muted-foreground">Factuurdatum</dt><dd>{formatDateNl(invoice.invoiceDate)}</dd></div>
        <div><dt className="text-muted-foreground">Leverdatum</dt><dd>{invoice.deliveryDate ? formatDateNl(invoice.deliveryDate) : '-'}</dd></div>
        {invoice.vatDate && invoice.vatDate !== invoice.invoiceDate && <div><dt className="text-muted-foreground">Btw-datum</dt><dd data-testid="vat-date">{formatDateNl(invoice.vatDate)}</dd></div>}
        <div><dt className="text-muted-foreground">Vervaldatum</dt><dd className={overdue ? 'text-destructive' : undefined}>{invoice.dueDate ? formatDateNl(invoice.dueDate) : '-'}</dd></div>
        <div><dt className="text-muted-foreground">Referentie</dt><dd>{invoice.reference ?? '-'}</dd></div>
        {invoice.language !== 'nl' && <div><dt className="text-muted-foreground">Taal</dt><dd>{LANGUAGE_NAMES[invoice.language]}</dd></div>}
        {invoice.paymentLink && (
          <div className="min-w-0"><dt className="text-muted-foreground">Betaallink</dt><dd className="wrap-anywhere"><a className="underline underline-offset-4" href={invoice.paymentLink} target="_blank" rel="noreferrer">{paymentLinkHost(invoice.paymentLink)}</a></dd></div>
        )}
        {invoice.notes && <div className="col-span-2 @2xl/main:col-span-4"><dt className="text-muted-foreground">Notities</dt><dd className="whitespace-pre-line">{invoice.notes}</dd></div>}
      </dl>

      <div className="flex flex-col gap-3">
        <Table data-testid="invoice-lines">
          <TableHeader>
            <TableRow>
              <TableHead>Omschrijving</TableHead>
              <TableHead className="text-end">Aantal</TableHead>
              <TableHead className="text-right max-md:hidden">Prijs (EUR)</TableHead>
              {withVat && <TableHead className="max-md:hidden">Btw</TableHead>}
              <TableHead className="text-right">Bedrag (EUR)</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {invoice.lines.map((l) => (
              <TableRow key={l.id} data-testid="invoice-line">
                <TableCell className="whitespace-normal">{l.description}</TableCell>
                <TableCell className="text-end">{formatQuantity(l.quantityMilli)}</TableCell>
                <TableCell className="text-right max-md:hidden">{amountOf(l.unitPriceCents)}</TableCell>
                {withVat && <TableCell className="max-md:hidden">{l.vatCode}</TableCell>}
                <TableCell className="text-right">{amountOf(l.lineTotalCents)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>

        <Totals data-testid="invoice-totals">
          {withVat && <TotalRow label="Subtotaal">{amountOf(invoice.subtotalCents)}</TotalRow>}
          {withVat && <TotalRow label="Btw">{amountOf(invoice.vatCents)}</TotalRow>}
          <TotalRow label="Totaal" total>{amountOf(invoice.totalCents)}</TotalRow>
          <TotalRow label="Openstaand" testId="open-amount">{invoice.paid && !credit ? 'Betaald' : <Money cents={invoice.openCents ?? 0} bare />}</TotalRow>
        </Totals>
      </div>

      <div className="flex flex-wrap items-center gap-2.5 border-t border-rule pt-5">
        {!imported && <Button nativeButton={false} render={<a href={`/verkoop/${invoice.id}/pdf`} target="_blank" rel="noreferrer" />}>Pdf bekijken</Button>}
        {canMail && <Button variant="outline" nativeButton={false} render={<Link href={`/verkoop/${invoice.id}/mailen`} />}>Mailen</Button>}
        {!imported && (kind === 'invoice' && canCredit ? (
          <CreditButton invoiceId={invoice.id}>
            <Button variant="outline" nativeButton={false} render={<a href={`/verkoop/${invoice.id}/pdf?download`} />}>Pdf downloaden</Button>
          </CreditButton>
        ) : (
          <Button variant="outline" nativeButton={false} render={<a href={`/verkoop/${invoice.id}/pdf?download`} />}>Pdf downloaden</Button>
        ))}
        <Button variant="link" className="px-0" nativeButton={false} render={<Link href="/verkoop" />}>Terug naar verkoop</Button>
      </div>

      <MailHistory mails={mails} />

      {entry && (
        <section className="mt-4 flex flex-col gap-2">
          <h2 className="text-lg font-semibold">Journaalpost</h2>
          <p className="text-sm text-muted-foreground">Boeking {entry.entryNo} van {formatDateNl(entry.date)}{entry.createdByName ? ` door ${entry.createdByName}` : ''}: {entry.description}</p>
          <Table data-testid="journal-entry">
            <TableHeader>
              <TableRow>
                <TableHead>Rekening</TableHead>
                <TableHead className="text-right">Debet (EUR)</TableHead>
                <TableHead className="text-right">Credit (EUR)</TableHead>
                {withVat && <TableHead className="max-md:hidden">Rubriek</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {entry.lines.map((l) => {
                const a = accountById.get(l.ledgerAccountId);
                return (
                  <TableRow key={l.lineNo} data-testid="journal-line">
                    <TableCell className="whitespace-normal">{a ? `${a.code} ${a.name}` : l.ledgerAccountId}</TableCell>
                    <TableCell className="text-right tabular-nums">{l.amountCents > 0 ? <Money cents={l.amountCents} bare /> : ''}</TableCell>
                    <TableCell className="text-right tabular-nums">{l.amountCents < 0 ? <Money cents={-l.amountCents} bare /> : ''}</TableCell>
                    {withVat && <TableCell className="max-md:hidden">{l.vatRubric ?? ''}</TableCell>}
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
