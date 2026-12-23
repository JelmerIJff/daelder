'use client';

import { PlusIcon, Trash2Icon } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState, useTransition } from 'react';
import { Field, FormError, FormSuccess, PageHeader } from '@/components/form-bits';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatEuro, parseEuro } from '@/core/money';
import { purchaseTotals, toEuroCents } from '@/core/purchase';
import { vatCodeMap } from '@/core/vat';
import type { ErrorDetail } from '@/lib/action';
import { formatFxRateE6, parseFxRateE6 } from '@/lib/fx-rate';
import type { LedgerAccount } from '@/services/ledger-accounts';
import type { PurchaseDocument } from '@/services/purchases';
import type { VatCode } from '@/services/vat-codes';
import { type PurchaseDraftValues, type PurchaseLineValues, type SaveResult, chooseSupplier, deleteDraft, retryExtraction, saveAndBook, saveDraft } from '../actions';
import { ExtractionBadge, PurchaseStatusBadge } from '../status-badge';

const plainEuro = (cents: number) => formatEuro(cents).replace('EUR ', '');

interface ContactOption {
  id: string;
  companyName: string;
}

export function ReviewEditor({
  doc,
  contacts: initialContacts,
  accounts,
  vatCodes,
  preview,
}: {
  doc: PurchaseDocument;
  contacts: ContactOption[];
  accounts: LedgerAccount[];
  vatCodes: VatCode[];
  preview: React.ReactNode;
}) {
  const router = useRouter();
  const extracted = doc.extraction?.supplier ?? null;
  const [contacts, setContacts] = useState(initialContacts);
  const [contactId, setContactId] = useState(doc.contactId ?? '');
  const [creating, setCreating] = useState(!doc.contactId && !!extracted?.name);
  const [newName, setNewName] = useState(extracted?.name ?? '');
  const [newVatId, setNewVatId] = useState(extracted?.vatId ?? '');
  const [newKvk, setNewKvk] = useState(extracted?.kvkNumber ?? '');
  const [newCountry, setNewCountry] = useState(extracted?.countryCode ?? 'NL');
  const [invoiceNumber, setInvoiceNumber] = useState(doc.invoiceNumber ?? '');
  const [invoiceDate, setInvoiceDate] = useState(doc.invoiceDate ?? '');
  const [deliveryDate, setDeliveryDate] = useState(doc.deliveryDate ?? '');
  const [dueDate, setDueDate] = useState(doc.dueDate ?? '');
  const [description, setDescription] = useState(doc.description ?? '');
  const [currency, setCurrency] = useState(doc.currency);
  const [fxRate, setFxRate] = useState(doc.fxRateE6 ? formatFxRateE6(doc.fxRateE6) : '');
  const [lines, setLines] = useState<PurchaseLineValues[]>(
    doc.lines.map((l) => ({
      description: l.description,
      ledgerAccountId: l.ledgerAccountId,
      vatCodeId: l.vatCodeId,
      amount: (() => {
        const v = doc.currency === 'EUR' ? l.amountCents : (l.foreignAmountCents ?? l.amountCents);
        return v === null ? '' : plainEuro(v);
      })(),
      vat: l.vatCents === null ? '' : plainEuro(l.vatCents),
    })),
  );
  const [error, setError] = useState<string | null>(null);
  const [details, setDetails] = useState<ErrorDetail[] | undefined>();
  const [saved, setSaved] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [pending, start] = useTransition();

  const foreign = currency !== 'EUR';
  const defs = useMemo(() => vatCodeMap(vatCodes), [vatCodes]);
  const codeById = useMemo(() => new Map(vatCodes.map((c) => [c.id, c])), [vatCodes]);
  const fxRateE6 = foreign ? parseFxRateE6(fxRate) : null;

  // Live totals in euro; a foreign amount needs a rate first.
  const { totals, lineAmounts } = useMemo(() => {
    const priced: { accountId: string; amountCents: number; vatCode: string; vatCents?: number }[] = [];
    let complete = lines.length > 0;
    const amounts = lines.map((l) => {
      try {
        const code = codeById.get(l.vatCodeId);
        const entered = parseEuro(l.amount);
        const euro = foreign ? (fxRateE6 ? toEuroCents(entered, fxRateE6) : null) : entered;
        if (!code || euro === null) {
          complete = false;
          return null;
        }
        const vatCents = l.vat.trim() === '' || code.mechanism !== 'charged' ? undefined : parseEuro(l.vat);
        priced.push({ accountId: l.ledgerAccountId, amountCents: euro, vatCode: code.code, ...(vatCents !== undefined ? { vatCents } : {}) });
        return euro;
      } catch {
        complete = false;
        return null;
      }
    });
    if (!complete) return { totals: null, lineAmounts: amounts };
    try {
      return { totals: purchaseTotals(priced, defs), lineAmounts: amounts };
    } catch {
      return { totals: null, lineAmounts: amounts };
    }
  }, [lines, defs, codeById, foreign, fxRateE6]);

  const values = (): PurchaseDraftValues => ({
    contactId,
    newSupplier: creating ? { companyName: newName, vatId: newVatId, kvkNumber: newKvk, countryCode: newCountry } : null,
    invoiceNumber,
    invoiceDate,
    deliveryDate,
    dueDate,
    description,
    currency: currency.trim().toUpperCase(),
    fxRate,
    lines,
  });
  const setLine = (i: number, patch: Partial<PurchaseLineValues>) => setLines((p) => p.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  function addLine() {
    const last = lines.at(-1);
    setLines((p) => [
      ...p,
      {
        description: '',
        ledgerAccountId: last?.ledgerAccountId ?? accounts[0]?.id ?? '',
        vatCodeId: last?.vatCodeId ?? vatCodes.find((c) => c.code === 'I21')?.id ?? vatCodes[0]?.id ?? '',
        amount: '',
        vat: '',
      },
    ]);
  }

  /** A chosen supplier brings its remembered category: the server proposes the lines again. */
  function pickSupplier(id: string) {
    setContactId(id);
    if (!id) return;
    reset();
    start(async () => {
      const r = await chooseSupplier(doc.id, id);
      if (!r.ok) {
        setError(r.error);
        setDetails(r.details);
        return;
      }
      if (r.data.lines) setLines(r.data.lines);
    });
  }

  function reset() {
    setError(null);
    setDetails(undefined);
    setSaved(null);
  }

  /** The supplier that was just created becomes a normal choice, so a second save does not create it again. */
  function adopt(info: { contactId: string | null; contactName: string | null } | undefined) {
    if (!info?.contactId) return;
    const { contactId: id, contactName: name } = info;
    setContacts((p) => (p.some((c) => c.id === id) ? p : [...p, { id, companyName: name ?? newName }]));
    setContactId(id);
    setCreating(false);
  }

  function done(r: SaveResult, message: string | null) {
    if (r.ok) {
      adopt(r.data);
      setSaved(message);
      router.refresh();
    } else {
      adopt(r.saved);
      setError(r.error);
      setDetails(r.details);
      if (r.saved) router.refresh();
    }
  }

  function save() {
    reset();
    start(async () => done(await saveDraft(doc.id, values()), 'Concept opgeslagen.'));
  }

  function book() {
    if (pending) return;
    reset();
    start(async () => done(await saveAndBook(doc.id, values()), null));
  }

  function remove() {
    reset();
    setConfirmingDelete(false);
    start(async () => {
      const r = await deleteDraft(doc.id);
      if (r && !r.ok) {
        setError(r.error);
        setDetails(r.details);
      }
    });
  }

  function retry() {
    reset();
    start(async () => {
      const r = await retryExtraction(doc.id);
      if (r.ok) router.refresh();
      else setError(r.error);
    });
  }

  // Ctrl/Cmd+Enter books. The listener is renewed with the form state, so it always books what is on screen.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        book();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const ext = doc.extraction;
  const fmt = (cents: number) => formatEuro(cents);

  return (
    <div className="flex max-w-7xl flex-col gap-4">
      <PageHeader
        title="Inkoopstuk controleren"
        description="Controleer het voorstel uit het stuk. Er wordt niets geboekt voordat je op Boeken klikt."
        actions={
          <div className="flex gap-2">
            <PurchaseStatusBadge status="draft" paid={false} />
            <ExtractionBadge status={ext?.status ?? null} />
          </div>
        }
      />
      {doc.replacesId && (
        <Alert>
          <AlertDescription>Dit concept vervangt een tegengeboekt stuk: <Link className="underline" href={`/inkoop/${doc.replacesId}`}>bekijk het origineel</Link>.</AlertDescription>
        </Alert>
      )}
      <div className="grid gap-6 lg:grid-cols-2">
        <div>{preview}</div>
        <div className="flex min-w-0 flex-col gap-4">
          {ext?.status === 'pending' && (
            <Alert data-testid="extraction-pending">
              <AlertDescription className="flex flex-wrap items-center gap-3">
                <span>Het stuk is nog niet uitgelezen.</span>
                <Button type="button" variant="outline" size="sm" onClick={retry} disabled={pending}>Opnieuw uitlezen</Button>
              </AlertDescription>
            </Alert>
          )}
          {ext?.status === 'failed' && (
            <Alert variant="destructive" data-testid="extraction-failed">
              <AlertDescription>Uitlezen is mislukt: {ext.error ?? 'onbekende fout'}. Vul het stuk zelf in, of verwijder het concept en upload het opnieuw.</AlertDescription>
            </Alert>
          )}
          {ext?.status === 'succeeded' && <p className="text-sm text-muted-foreground" data-testid="extraction-succeeded">Voorstel uit het stuk ingevuld. Controleer alle velden.</p>}

          {doc.warnings.length > 0 && (
            <ul className="flex flex-col gap-2" data-testid="warnings">
              {doc.warnings.map((w) => (
                <li key={w.code + w.message}><Alert><AlertDescription>{w.message}</AlertDescription></Alert></li>
              ))}
            </ul>
          )}

          <Card>
            <CardContent className="grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-3 sm:col-span-2" data-testid="supplier-block">
                {!creating ? (
                  <>
                    <Field label="Leverancier" htmlFor="contactId">
                      <NativeSelect id="contactId" value={contactId} onChange={(e) => pickSupplier(e.target.value)}>
                        <option value="">Kies een leverancier</option>
                        {contacts.map((c) => <option key={c.id} value={c.id}>{c.companyName}</option>)}
                      </NativeSelect>
                    </Field>
                    <div>
                      <Button type="button" variant="outline" size="sm" onClick={() => setCreating(true)}>Leverancier aanmaken</Button>
                    </div>
                  </>
                ) : (
                  <fieldset className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2">
                    <legend className="px-1 text-sm font-medium">Nieuwe leverancier</legend>
                    <Field label="Naam leverancier" htmlFor="newName" className="sm:col-span-2"><Input id="newName" value={newName} onChange={(e) => setNewName(e.target.value)} /></Field>
                    <Field label="Btw-id leverancier" htmlFor="newVatId"><Input id="newVatId" value={newVatId} onChange={(e) => setNewVatId(e.target.value)} /></Field>
                    <Field label="KVK-nummer leverancier" htmlFor="newKvk"><Input id="newKvk" value={newKvk} onChange={(e) => setNewKvk(e.target.value)} /></Field>
                    <Field label="Land leverancier" htmlFor="newCountry" hint="Landcode van twee letters, bijvoorbeeld NL."><Input id="newCountry" value={newCountry} maxLength={2} onChange={(e) => setNewCountry(e.target.value.toUpperCase())} /></Field>
                    <div className="flex items-end">
                      <Button type="button" variant="ghost" size="sm" onClick={() => setCreating(false)}>Bestaande leverancier kiezen</Button>
                    </div>
                  </fieldset>
                )}
              </div>
              <Field label="Factuurnummer" htmlFor="invoiceNumber"><Input id="invoiceNumber" value={invoiceNumber} onChange={(e) => setInvoiceNumber(e.target.value)} /></Field>
              <Field label="Factuurdatum" htmlFor="invoiceDate"><Input id="invoiceDate" type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} /></Field>
              <Field label="Leverdatum" htmlFor="deliveryDate"><Input id="deliveryDate" type="date" value={deliveryDate} onChange={(e) => setDeliveryDate(e.target.value)} /></Field>
              <Field label="Vervaldatum" htmlFor="dueDate"><Input id="dueDate" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} /></Field>
              <Field label="Omschrijving" htmlFor="description" className="sm:col-span-2"><Input id="description" value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
              <Field label="Valuta" htmlFor="currency"><Input id="currency" value={currency} maxLength={3} onChange={(e) => setCurrency(e.target.value.toUpperCase())} /></Field>
              {foreign && (
                <Field label="Koers" htmlFor="fxRate" hint={`${currency} per euro: de ECB-koers of de laatst bekende verkoopkoers op de btw-datum. Bijvoorbeeld 1,0850.`}>
                  <Input id="fxRate" value={fxRate} onChange={(e) => setFxRate(e.target.value)} inputMode="decimal" />
                </Field>
              )}
            </CardContent>
          </Card>

          <Table data-testid="purchase-lines">
            <TableHeader>
              <TableRow>
                <TableHead>Omschrijving</TableHead>
                <TableHead className="w-44">Kostenrekening</TableHead>
                <TableHead className="w-36">Btw-code</TableHead>
                <TableHead className="w-28">Bedrag excl. btw{foreign ? ` (${currency})` : ''}</TableHead>
                <TableHead className="w-24">Btw (EUR)</TableHead>
                <TableHead className="w-10"><span className="sr-only">Verwijderen</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lines.length === 0 && <TableRow><TableCell colSpan={6} className="text-muted-foreground">Nog geen regels.</TableCell></TableRow>}
              {lines.map((l, i) => {
                const n = i + 1;
                const code = codeById.get(l.vatCodeId);
                return (
                  <TableRow key={i} data-testid="purchase-line">
                    <TableCell>
                      <Label htmlFor={`line-${i}-description`} className="sr-only">Omschrijving regel {n}</Label>
                      <Input id={`line-${i}-description`} value={l.description} onChange={(e) => setLine(i, { description: e.target.value })} />
                    </TableCell>
                    <TableCell>
                      <Label htmlFor={`line-${i}-account`} className="sr-only">Kostenrekening regel {n}</Label>
                      <NativeSelect id={`line-${i}-account`} value={l.ledgerAccountId} onChange={(e) => setLine(i, { ledgerAccountId: e.target.value })}>
                        {!accounts.some((a) => a.id === l.ledgerAccountId) && <option value={l.ledgerAccountId}>Kies een rekening</option>}
                        {accounts.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}
                      </NativeSelect>
                    </TableCell>
                    <TableCell>
                      <Label htmlFor={`line-${i}-vat`} className="sr-only">Btw-code regel {n}</Label>
                      <NativeSelect id={`line-${i}-vat`} value={l.vatCodeId} onChange={(e) => setLine(i, { vatCodeId: e.target.value })}>
                        {!vatCodes.some((c) => c.id === l.vatCodeId) && <option value={l.vatCodeId}>Kies een btw-code</option>}
                        {vatCodes.map((c) => <option key={c.id} value={c.id}>{c.code} - {c.name}</option>)}
                      </NativeSelect>
                    </TableCell>
                    <TableCell>
                      <Label htmlFor={`line-${i}-amount`} className="sr-only">Bedrag excl. btw regel {n}</Label>
                      <Input id={`line-${i}-amount`} value={l.amount} onChange={(e) => setLine(i, { amount: e.target.value })} inputMode="decimal" placeholder="0,00" className="text-right tabular-nums" />
                      {foreign && lineAmounts[i] != null && <p className="mt-1 text-right text-xs text-muted-foreground tabular-nums">{fmt(lineAmounts[i])}</p>}
                    </TableCell>
                    <TableCell>
                      <Label htmlFor={`line-${i}-vatamount`} className="sr-only">Btw-bedrag regel {n}</Label>
                      <Input
                        id={`line-${i}-vatamount`}
                        value={l.vat}
                        onChange={(e) => setLine(i, { vat: e.target.value })}
                        inputMode="decimal"
                        placeholder="berekend"
                        disabled={!!code && code.mechanism !== 'charged'}
                        className="text-right tabular-nums"
                      />
                    </TableCell>
                    <TableCell>
                      <Button type="button" variant="ghost" size="icon-sm" aria-label={`Regel ${n} verwijderen`} onClick={() => setLines((p) => p.filter((_, j) => j !== i))}><Trash2Icon /></Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          <div><Button type="button" variant="outline" onClick={addLine}><PlusIcon /> Regel toevoegen</Button></div>

          <dl className="ml-auto grid w-full max-w-xs grid-cols-2 gap-y-1 text-sm" data-testid="purchase-totals">
            <dt>Subtotaal</dt><dd className="text-right tabular-nums" data-testid="total-subtotal">{totals ? fmt(totals.subtotalCents) : ''}</dd>
            <dt>Btw</dt><dd className="text-right tabular-nums" data-testid="total-vat">{totals ? fmt(totals.vatCents) : ''}</dd>
            <dt className="font-semibold">Totaal</dt><dd className="text-right font-semibold tabular-nums" data-testid="total-total">{totals ? fmt(totals.totalCents) : ''}</dd>
          </dl>

          <FormError error={error} details={details} />
          <FormSuccess message={saved} />

          {confirmingDelete && (
            <Alert data-testid="confirm-delete">
              <AlertDescription className="flex flex-col gap-3">
                <p>Dit concept wordt verwijderd en kan niet worden teruggehaald.</p>
                <div className="flex gap-2">
                  <Button type="button" variant="destructive" onClick={remove} disabled={pending}>Ja, concept verwijderen</Button>
                  <Button type="button" variant="ghost" onClick={() => setConfirmingDelete(false)}>Annuleren</Button>
                </div>
              </AlertDescription>
            </Alert>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" onClick={save} disabled={pending}>Opslaan</Button>
            <Button type="button" onClick={book} disabled={pending}>Boeken</Button>
            <Button type="button" variant="destructive" onClick={() => setConfirmingDelete(true)} disabled={pending}>Verwijderen</Button>
            <span className="text-xs text-muted-foreground">Ctrl/Cmd+Enter boekt</span>
          </div>
        </div>
      </div>
    </div>
  );
}
