'use client';

import { PlusIcon, Trash2Icon } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo, useState, useSyncExternalStore, useTransition } from 'react';
import { Field, FormError, FormSuccess, PageHeader } from '@/components/form-bits';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { formatEuro, parseEuro } from '@/core/money';
import { formatQuantity, invoiceTotals, lineTotalCents, parseQuantityMilli, signedAmount } from '@/core/sales-invoice';
import { vatCodeMap } from '@/core/vat';
import type { ErrorDetail } from '@/lib/action';
import type { LedgerAccount } from '@/services/ledger-accounts';
import type { Product } from '@/services/products';
import type { SalesInvoice } from '@/services/sales-invoices';
import type { VatCode } from '@/services/vat-codes';
import { type DraftValues, type LineValues, deleteDraft, saveAndFinalize, saveDraft } from '../actions';
import { StatusBadge } from '../status-badge';

const noSubscription = () => () => {};

const plainEuro = (cents: number) => formatEuro(cents).replace('EUR ', '');

export function DraftEditor({ invoice, vatCodes, accounts, products }: { invoice: SalesInvoice; vatCodes: VatCode[]; accounts: LedgerAccount[]; products: Product[] }) {
  const router = useRouter();
  const salesCodes = vatCodes.filter((c) => c.direction === 'sales');
  const [invoiceDate, setInvoiceDate] = useState(invoice.invoiceDate);
  const [deliveryDate, setDeliveryDate] = useState(invoice.deliveryDate ?? '');
  const [reference, setReference] = useState(invoice.reference ?? '');
  const [notes, setNotes] = useState(invoice.notes ?? '');
  const [lines, setLines] = useState<LineValues[]>(
    invoice.lines.map((l) => ({
      productId: l.productId ?? '',
      description: l.description,
      quantity: formatQuantity(l.quantityMilli),
      price: plainEuro(l.unitPriceCents),
      vatCodeId: l.vatCodeId,
      revenueAccountId: l.revenueAccountId,
    })),
  );
  // The version this form was filled from; our own saves move it along.
  const [version, setVersion] = useState(invoice.version);
  const [outdated, setOutdated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [details, setDetails] = useState<ErrorDetail[] | undefined>();
  const [saved, setSaved] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<'finalize' | 'delete' | null>(null);
  const [pending, start] = useTransition();
  // False in the server HTML: what is typed before React runs would show on screen but never be saved.
  const ready = useSyncExternalStore(noSubscription, () => true, () => false);

  const defs = useMemo(() => vatCodeMap(vatCodes), [vatCodes]);
  const codeById = useMemo(() => new Map(vatCodes.map((c) => [c.id, c])), [vatCodes]);

  const { totals, lineAmounts } = useMemo(() => {
    const priced: { quantityMilli: number; unitPriceCents: number; vatCode: string }[] = [];
    const amounts = lines.map((l) => {
      try {
        const code = codeById.get(l.vatCodeId);
        const quantityMilli = parseQuantityMilli(l.quantity);
        const unitPriceCents = parseEuro(l.price);
        if (!code) return null;
        priced.push({ quantityMilli, unitPriceCents, vatCode: code.code });
        return lineTotalCents(quantityMilli, unitPriceCents);
      } catch {
        return null;
      }
    });
    try {
      return { totals: invoiceTotals(priced, defs), lineAmounts: amounts };
    } catch {
      return { totals: null, lineAmounts: amounts };
    }
  }, [lines, defs, codeById]);

  const values = (): DraftValues => ({ invoiceDate, deliveryDate, reference, notes, lines });
  const setLine = (i: number, patch: Partial<LineValues>) => setLines((p) => p.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  function pickProduct(i: number, productId: string) {
    const p = products.find((x) => x.id === productId);
    if (!p) return setLine(i, { productId: '' });
    setLine(i, { productId, description: p.description?.trim() || p.name, price: plainEuro(p.unitPriceCents), vatCodeId: p.vatCodeId, revenueAccountId: p.revenueAccountId });
  }

  function addLine() {
    const last = lines.at(-1);
    setLines((p) => [...p, { productId: '', description: '', quantity: '1', price: '', vatCodeId: last?.vatCodeId ?? salesCodes[0]?.id ?? '', revenueAccountId: last?.revenueAccountId ?? accounts[0]?.id ?? '' }]);
  }

  function fail(r: { error: string; code?: string; details?: ErrorDetail[] }) {
    setError(r.error);
    setOutdated(r.code === 'conflict');
    setDetails(r.details);
  }

  function reset() {
    setError(null);
    setDetails(undefined);
    setOutdated(false);
    setSaved(null);
  }

  function save() {
    reset();
    start(async () => {
      const r = await saveDraft(invoice.id, values(), version);
      if (r.ok) {
        setVersion(r.data.version);
        setSaved('Concept opgeslagen.');
      } else fail(r);
    });
  }

  function finalize() {
    reset();
    setConfirming(null);
    start(async () => {
      const r = await saveAndFinalize(invoice.id, values(), version);
      // A refusal to finalize still leaves the draft saved.
      if (r.savedVersion) setVersion(r.savedVersion);
      if (r.ok) router.refresh();
      else fail(r);
    });
  }

  function remove() {
    reset();
    setConfirming(null);
    start(async () => {
      const r = await deleteDraft(invoice.id);
      if (r && !r.ok) fail(r);
    });
  }

  const kind = invoice.kind;
  const fmt = (cents: number) => formatEuro(signedAmount(kind, cents));

  // autoComplete off: otherwise the browser puts the old field values back when an outdated screen is reloaded.
  return (
    <form autoComplete="off" onSubmit={(e) => e.preventDefault()} className="max-w-6xl">
      <fieldset disabled={!ready} className="flex min-w-0 flex-col gap-6">
      <PageHeader
        title={kind === 'credit_note' ? 'Creditfactuur (concept)' : 'Factuur (concept)'}
        description={`Klant: ${invoice.contactName}`}
        actions={<StatusBadge status="draft" paid={false} />}
      />
      {kind === 'credit_note' && invoice.creditedInvoiceId && (
        <Alert>
          <AlertDescription data-testid="credited-invoice">
            Creditering van factuur <Link className="underline" href={`/verkoop/${invoice.creditedInvoiceId}`}>{invoice.creditedInvoiceNumber ?? ''}</Link>
          </AlertDescription>
        </Alert>
      )}
      <Card>
        <CardContent className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Factuurdatum" htmlFor="invoiceDate"><Input id="invoiceDate" type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} /></Field>
          <Field label="Leverdatum" htmlFor="deliveryDate"><Input id="deliveryDate" type="date" value={deliveryDate} onChange={(e) => setDeliveryDate(e.target.value)} /></Field>
          <Field label="Referentie" htmlFor="reference" className="sm:col-span-2"><Input id="reference" value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
          <Field label="Notities" htmlFor="notes" className="sm:col-span-2 lg:col-span-4"><Textarea id="notes" value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
        </CardContent>
      </Card>

      <Table data-testid="invoice-lines">
        <TableHeader>
          <TableRow>
            <TableHead className="w-44">Product</TableHead>
            <TableHead>Omschrijving</TableHead>
            <TableHead className="w-24">Aantal</TableHead>
            <TableHead className="w-28">Prijs (EUR)</TableHead>
            <TableHead className="w-44">Btw-code</TableHead>
            <TableHead className="w-48">Omzetrekening</TableHead>
            <TableHead className="w-28 text-right">Bedrag</TableHead>
            <TableHead className="w-10"><span className="sr-only">Verwijderen</span></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {lines.length === 0 && <TableRow><TableCell colSpan={8} className="text-muted-foreground">Nog geen regels.</TableCell></TableRow>}
          {lines.map((l, i) => {
            const n = i + 1;
            const amount = lineAmounts[i];
            return (
              <TableRow key={i} data-testid="invoice-line">
                <TableCell>
                  <Label htmlFor={`line-${i}-product`} className="sr-only">Product regel {n}</Label>
                  <NativeSelect id={`line-${i}-product`} value={l.productId} onChange={(e) => pickProduct(i, e.target.value)}>
                    <option value="">Geen product</option>
                    {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </NativeSelect>
                </TableCell>
                <TableCell>
                  <Label htmlFor={`line-${i}-description`} className="sr-only">Omschrijving regel {n}</Label>
                  <Input id={`line-${i}-description`} value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} />
                </TableCell>
                <TableCell>
                  <Label htmlFor={`line-${i}-quantity`} className="sr-only">Aantal regel {n}</Label>
                  <Input id={`line-${i}-quantity`} value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} inputMode="decimal" />
                </TableCell>
                <TableCell>
                  <Label htmlFor={`line-${i}-price`} className="sr-only">Prijs regel {n}</Label>
                  <Input id={`line-${i}-price`} value={l.price} onChange={(e) => setLine(i, { price: e.target.value })} inputMode="decimal" placeholder="0,00" />
                </TableCell>
                <TableCell>
                  <Label htmlFor={`line-${i}-vat`} className="sr-only">Btw-code regel {n}</Label>
                  <NativeSelect id={`line-${i}-vat`} value={l.vatCodeId} onChange={(e) => setLine(i, { vatCodeId: e.target.value })}>
                    {!salesCodes.some((c) => c.id === l.vatCodeId) && <option value={l.vatCodeId}>{codeById.get(l.vatCodeId)?.code ?? 'Kies een btw-code'}</option>}
                    {salesCodes.map((c) => <option key={c.id} value={c.id}>{c.code} - {c.name}</option>)}
                  </NativeSelect>
                </TableCell>
                <TableCell>
                  <Label htmlFor={`line-${i}-account`} className="sr-only">Omzetrekening regel {n}</Label>
                  <NativeSelect id={`line-${i}-account`} value={l.revenueAccountId} onChange={(e) => setLine(i, { revenueAccountId: e.target.value })}>
                    {!accounts.some((a) => a.id === l.revenueAccountId) && <option value={l.revenueAccountId}>Kies een rekening</option>}
                    {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} - {a.name}</option>)}
                  </NativeSelect>
                </TableCell>
                <TableCell className="text-right tabular-nums">{amount == null ? '' : fmt(amount)}</TableCell>
                <TableCell>
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`Regel ${n} verwijderen`} onClick={() => setLines((p) => p.filter((_, j) => j !== i))}><Trash2Icon /></Button>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      <div><Button type="button" variant="outline" onClick={addLine}><PlusIcon /> Regel toevoegen</Button></div>

      <dl className="ml-auto grid w-full max-w-xs grid-cols-2 gap-y-1 text-sm" data-testid="invoice-totals">
        <dt>Subtotaal</dt><dd className="text-right tabular-nums" data-testid="total-subtotal">{totals ? fmt(totals.subtotalCents) : ''}</dd>
        <dt>Btw</dt><dd className="text-right tabular-nums" data-testid="total-vat">{totals ? fmt(totals.vatCents) : ''}</dd>
        <dt className="font-semibold">Totaal</dt><dd className="text-right font-semibold tabular-nums" data-testid="total-total">{totals ? fmt(totals.totalCents) : ''}</dd>
      </dl>

      <FormError error={error} details={details} />
      {outdated && <div><Button type="button" variant="outline" onClick={() => window.location.reload()}>Nieuwste versie laden</Button></div>}
      <FormSuccess message={saved} />

      {confirming === 'finalize' && (
        <Alert data-testid="confirm-finalize">
          <AlertDescription className="flex flex-col gap-3">
            <p>Na definitief maken krijgt de factuur een nummer, wordt de journaalpost geboekt en kan de factuur niet meer worden gewijzigd. Wijzigingen worden eerst opgeslagen.</p>
            <div className="flex gap-2">
              <Button type="button" onClick={finalize} disabled={pending}>Ja, definitief maken</Button>
              <Button type="button" variant="ghost" onClick={() => setConfirming(null)}>Annuleren</Button>
            </div>
          </AlertDescription>
        </Alert>
      )}
      {confirming === 'delete' && (
        <Alert data-testid="confirm-delete">
          <AlertDescription className="flex flex-col gap-3">
            <p>Dit concept wordt verwijderd en kan niet worden teruggehaald.</p>
            <div className="flex gap-2">
              <Button type="button" variant="destructive" onClick={remove} disabled={pending}>Ja, concept verwijderen</Button>
              <Button type="button" variant="ghost" onClick={() => setConfirming(null)}>Annuleren</Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={save} disabled={pending}>Opslaan</Button>
        <Button variant="outline" nativeButton={false} render={<a href={`/verkoop/${invoice.id}/pdf`} target="_blank" rel="noreferrer" />}>Voorbeeld-pdf</Button>
        <Button type="button" onClick={() => setConfirming('finalize')} disabled={pending}>Definitief maken</Button>
        <Button type="button" variant="destructive" onClick={() => setConfirming('delete')} disabled={pending}>Concept verwijderen</Button>
      </div>
      </fieldset>
    </form>
  );
}
