import Link from 'next/link';
import { PageHeader } from '@/components/form-bits';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatEuro } from '@/core/money';
import { formatDateNl } from '@/core/sales-invoice';
import { allLedgerAccounts } from '@/lib/lookups';
import type { Ctx } from '@/services/context';
import { getJournalEntry } from '@/services/journal';
import type { PurchaseDocument } from '@/services/purchases';
import { ImportedBadge } from '@/components/imported-badge';
import { isImportedPurchase } from '@/lib/imported';
import { PurchaseStatusBadge } from '../status-badge';
import { BookedActions } from './booked-actions';
import { formatFxRateE6 } from '@/lib/fx-rate';

export async function FinalView({ ctx, doc, preview }: { ctx: Ctx; doc: PurchaseDocument; preview: React.ReactNode }) {
  const [entry, accounts] = await Promise.all([doc.journalEntryId ? getJournalEntry(ctx, doc.journalEntryId) : Promise.resolve(null), allLedgerAccounts(ctx, true)]);
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const foreign = doc.currency !== 'EUR';
  const today = new Date().toISOString().slice(0, 10);

  return (
    <div className="flex max-w-7xl flex-col gap-4">
      <PageHeader
        title={`Inkoop ${doc.invoiceNumber ?? ''}`.trim()}
        description={`Leverancier: ${doc.contactName ?? '-'}`}
        actions={<span className="flex gap-1" data-testid="purchase-status"><PurchaseStatusBadge status={doc.status === 'reversed' ? 'reversed' : 'booked'} paid={doc.paid} />{isImportedPurchase(doc) && <ImportedBadge />}</span>}
      />
      {doc.status === 'reversed' && (
        <Alert data-testid="reversed-notice">
          <AlertDescription>
            Dit stuk is tegengeboekt.{' '}
            {doc.replacedById && <>Het vervangende concept staat <Link className="underline" href={`/inkoop/${doc.replacedById}`}>hier</Link>.</>}
          </AlertDescription>
        </Alert>
      )}
      {doc.replacesId && (
        <Alert>
          <AlertDescription>Dit stuk vervangt een tegengeboekt stuk: <Link className="underline" href={`/inkoop/${doc.replacesId}`}>bekijk het origineel</Link>.</AlertDescription>
        </Alert>
      )}
      <div className="grid gap-6 lg:grid-cols-2">
        <div>{preview}</div>
        <div className="flex flex-col gap-6">
          <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-3">
            <div><dt className="text-muted-foreground">Factuurnummer</dt><dd>{doc.invoiceNumber ?? '-'}</dd></div>
            <div><dt className="text-muted-foreground">Datum</dt><dd>{doc.invoiceDate ? formatDateNl(doc.invoiceDate) : '-'}</dd></div>
            <div><dt className="text-muted-foreground">Leverdatum</dt><dd>{doc.deliveryDate ? formatDateNl(doc.deliveryDate) : '-'}</dd></div>
            <div><dt className="text-muted-foreground">Vervaldatum</dt><dd>{doc.dueDate ? formatDateNl(doc.dueDate) : '-'}</dd></div>
            {foreign && <div><dt className="text-muted-foreground">Valuta en koers</dt><dd>{doc.currency} {doc.fxRateE6 ? formatFxRateE6(doc.fxRateE6) : ''}</dd></div>}
            <div className="col-span-2 sm:col-span-3"><dt className="text-muted-foreground">Omschrijving</dt><dd>{doc.description ?? '-'}</dd></div>
          </dl>

          <Table data-testid="purchase-lines">
            <TableHeader>
              <TableRow>
                <TableHead>Omschrijving</TableHead>
                <TableHead>Rekening</TableHead>
                <TableHead>Btw</TableHead>
                {foreign && <TableHead className="text-right">{doc.currency}</TableHead>}
                <TableHead className="text-right">Bedrag</TableHead>
                <TableHead className="text-right">Btw-bedrag</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {doc.lines.map((l) => {
                const a = accountById.get(l.ledgerAccountId);
                return (
                  <TableRow key={l.id} data-testid="purchase-line">
                    <TableCell>{l.description}</TableCell>
                    <TableCell>{a ? `${a.code} ${a.name}` : ''}</TableCell>
                    <TableCell>{l.vatCode}</TableCell>
                    {foreign && <TableCell className="text-right tabular-nums">{l.foreignAmountCents === null ? '' : formatEuro(l.foreignAmountCents).replace('EUR', doc.currency)}</TableCell>}
                    <TableCell className="text-right tabular-nums">{l.amountCents === null ? '' : formatEuro(l.amountCents)}</TableCell>
                    <TableCell className="text-right tabular-nums">{l.vatCents === null ? '' : formatEuro(l.vatCents)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>

          <dl className="ml-auto grid w-full max-w-xs grid-cols-2 gap-y-1 text-sm" data-testid="purchase-totals">
            <dt>Subtotaal</dt><dd className="text-right tabular-nums">{doc.subtotalCents === null ? '' : formatEuro(doc.subtotalCents)}</dd>
            <dt>Btw</dt><dd className="text-right tabular-nums">{doc.vatCents === null ? '' : formatEuro(doc.vatCents)}</dd>
            <dt className="font-semibold">Totaal</dt><dd className="text-right font-semibold tabular-nums">{doc.totalCents === null ? '' : formatEuro(doc.totalCents)}</dd>
            <dt>Openstaand</dt>
            <dd className="text-right tabular-nums" data-testid="open-amount">{doc.paid ? 'Betaald' : formatEuro(doc.openCents ?? 0)}</dd>
          </dl>

          {doc.warnings.length > 0 && (
            <ul className="flex flex-col gap-2" data-testid="warnings">
              {doc.warnings.map((w) => (
                <li key={w.code + w.message}><Alert><AlertDescription>{w.message}</AlertDescription></Alert></li>
              ))}
            </ul>
          )}

          <BookedActions id={doc.id} canPay={doc.status === 'booked' && (doc.openCents ?? 0) > 0} canReverse={doc.status === 'booked'} defaultDate={today} />
          <div><Link className="text-sm underline-offset-4 hover:underline" href="/inkoop">Terug naar inkoop</Link></div>
        </div>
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
