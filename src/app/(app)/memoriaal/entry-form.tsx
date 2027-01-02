'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState, useTransition } from 'react';
import { useCan } from '@/components/access-provider';
import { Field, FieldSheet, FormError, FormSuccess } from '@/components/form-bits';
import { READY_FOR_BOOKKEEPER, RoleNotice } from '@/components/role-notice';
import { CloseIcon, RemoveIcon } from '@/components/icons';
import { AddLineButton, LineSheet, LineSheetFooter } from '@/components/line-sheet';
import { Money } from '@/components/money';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { LINE_CONTROL } from '@/components/ui/control';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { CorrectionNote, CorrectionQuestion, ReversedAsCorrection, vatQuarterLabel } from '@/components/vat-correction';
import { CorrectionLimit } from '@/components/vat-returns-done';
import { WithoutVatNotice, noVatFrom } from '@/components/without-vat-notice';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { withoutDocumentCheck } from '@/core/manual-entry';
import { formatEuro, parseEuro } from '@/core/money';
import { importedDate } from '@/core/quarter-state';
import { formatDateNl } from '@/core/sales-invoice';
import { IMPORTED_DATE, importedDateText } from '@/core/split-quarter';
import { today } from '@/core/today';
import { quarterOf } from '@/core/vat-closing';
import { VAT_ACCOUNT_ROLES } from '@/core/vat-period';
import type { ErrorDetail } from '@/lib/action';
import { selectableCodes } from '@/lib/vat-code-form';
import type { ManualEntry } from '@/services/manual-entries';
import type { QuarterRef } from '@/services/vat-corrections';
import Link from 'next/link';
import { EntryDocuments } from '../stukken/entry-documents';
import { copyEntryToDraft, deleteEntryDraft, postEntry, reverseEntry, saveEntryDraft } from './actions';
import type { FormOptions } from './form-data';

interface LineState {
  key: number;
  accountId: string;
  debit: string;
  credit: string;
  description: string;
  vatCodeId: string;
  /** "S:<id>" for a sales invoice, "P:<id>" for a purchase document, "" for none. */
  ref: string;
  /** The customer, with a VAT code that asks for one, or the person on the account for advances; "" for none. */
  contactId: string;
}

/** An amount with its side: debit or credit. */
const withSide = (cents: number) => `${formatEuro(Math.abs(cents))} ${cents > 0 ? 'debet' : 'credit'}`;

/** What the form says at a line on debtors or creditors without a document. `standing` is what is there without one before the entry (B280). */
function withoutDocumentHint(role: 'debtors' | 'creditors', standing: number, amountCents: number, { leftCents, refusal }: { leftCents: number; refusal: string | null }): { text: string; refused: boolean } {
  const [account, document] = role === 'debtors' ? ['Debiteuren', 'factuur'] : ['Crediteuren', 'bon'];
  if (standing === 0) return { text: `Verwijzing verplicht op ${account}.`, refused: true };
  if (amountCents === 0) return { text: leftCents === 0 ? `Er staat niets meer zonder ${document}.` : `Zonder ${document} staat er ${withSide(leftCents)}. Dat kun je verrekenen of afboeken.`, refused: false };
  if (refusal) return { text: `Zonder ${document} kan hier samen hooguit ${withSide(-standing)}. Kies anders een ${document}.`, refused: true };
  return { text: leftCents === 0 ? `Daarna staat er niets meer zonder ${document}.` : `Daarna staat er nog ${withSide(leftCents)} zonder ${document}.`, refused: false };
}

const plain = (cents: number) => formatEuro(cents).replace('EUR ', '');

function toState(e: ManualEntry | null): LineState[] {
  if (!e || e.lines.length === 0) {
    return [0, 1].map((key) => ({ key, accountId: '', debit: '', credit: '', description: '', vatCodeId: '', ref: '', contactId: '' }));
  }
  return e.lines.map((l, key) => ({
    key,
    accountId: l.ledgerAccountId,
    debit: l.amountCents > 0 ? plain(l.amountCents) : '',
    credit: l.amountCents < 0 ? plain(-l.amountCents) : '',
    description: l.description ?? '',
    vatCodeId: l.vatCodeId ?? '',
    ref: l.salesInvoiceId ? `S:${l.salesInvoiceId}` : l.purchaseDocumentId ? `P:${l.purchaseDocumentId}` : '',
    contactId: l.contactId ?? '',
  }));
}

// Below @3xl every line becomes a small grid with its own labels; above it, a table.
const LINE_CELL = 'block min-w-0 bg-field p-0 align-top whitespace-normal @3xl/main:table-cell @3xl/main:border-l @3xl/main:bg-transparent @3xl/main:first:border-l-0';
const CELL_FIELD = `${LINE_CONTROL} @3xl/main:h-11 @3xl/main:pb-0`;
const HEAD = 'h-10 px-3 whitespace-normal first:pl-3';

function LineLabel({ children }: { children: React.ReactNode }) {
  return (
    <span aria-hidden className="block px-3 pt-2 text-xs text-muted-foreground @3xl/main:hidden">
      {children}
    </span>
  );
}

/** Signed cents of a line, or null when an amount is not a valid number. */
function lineCents(l: LineState): number | null {
  try {
    const d = l.debit.trim() ? parseEuro(l.debit) : 0;
    const c = l.credit.trim() ? parseEuro(l.credit) : 0;
    return d - c;
  } catch {
    return null;
  }
}

/** Nothing was filled in; such a line is left out when saving. */
const isEmpty = (l: LineState) => !l.accountId && !l.debit.trim() && !l.credit.trim() && !l.description.trim() && !l.vatCodeId && !l.ref && !l.contactId;

/** A refused posting of a new entry, kept while the page changes to the draft that was saved. */
let refusal: { id: string; error: string; details?: ErrorDetail[] } | null = null;

export function EntryForm({ entry, options }: { entry: ManualEntry | null; options: FormOptions }) {
  const router = useRouter();
  const posted = entry?.status === 'posted';
  const may = useCan();
  const canEdit = may(entry ? 'manual_entry.update_draft' : 'manual_entry.create_draft');
  const canPost = may('manual_entry.post');
  const canDelete = may('manual_entry.delete_draft');
  const canCopy = may('manual_entry.copy_to_draft');
  const canReverse = posted && !entry.reversalEntryId && may('manual_entry.reverse');
  // A posted entry and a draft that may not be changed look the same: fields off, no line buttons.
  const locked = posted || !canEdit;
  const { withVat } = options;
  const [date, setDate] = useState(entry?.date ?? today());
  const [description, setDescription] = useState(entry?.description ?? '');
  const [lines, setLines] = useState<LineState[]>(() => toState(entry));
  const [corrects, setCorrects] = useState<QuarterRef | null>(entry?.correctsQuarter ?? null);
  const [nextKey, setNextKey] = useState(100);
  const [error, setError] = useState<string | null>(() => (refusal && refusal.id === entry?.id ? refusal.error : null));
  const [details, setDetails] = useState<ErrorDetail[] | undefined>(() => (refusal && refusal.id === entry?.id ? refusal.details : undefined));
  useEffect(() => {
    if (entry) refusal = null;
  }, [entry]);
  // The version this form was filled from; our own saves move it along.
  const [version, setVersion] = useState(entry?.version ?? '');
  const [outdated, setOutdated] = useState(false);
  const [success, setSuccess] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<{ code: string; message: string }[]>([]);
  // The page also has the warnings that still hold: the state is lost when a new entry gets its own page. The ones about
  // the date, the VAT id of a customer and a line without a document follow what is typed.
  const shownWarnings = [...warnings, ...(entry?.warnings ?? []).filter((w) => w.code !== IMPORTED_DATE && w.code !== 'no_vat_return' && w.code !== 'icp_vat_id' && w.code !== 'without_document' && !warnings.some((x) => x.code === w.code))];
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [reverseDate, setReverseDate] = useState(today());
  const [reversing, setReversing] = useState(false);
  /** The closed quarter that the reversal corrects, when the page did not say so before it was confirmed, and whether to book again after it. */
  const [correction, setCorrection] = useState<{ quarter: QuarterRef; again: boolean } | null>(null);
  const [pending, run] = useTransition();

  const totals = useMemo(() => {
    let debit = 0;
    let credit = 0;
    let invalid = false;
    for (const l of lines) {
      const c = lineCents(l);
      if (c === null) invalid = true;
      else if (c > 0) debit += c;
      else credit += -c;
    }
    return { debit, credit, diff: debit - credit, invalid };
  }, [lines]);

  const roleOf = (accountId: string) => options.accounts.find((a) => a.id === accountId)?.role ?? null;

  const withoutVatFrom = posted || corrects ? null : noVatFrom(options.vatExemptFrom, date);
  const codeAsksCustomer = (vatCodeId: string) => options.vatCodes.some((c) => c.id === vatCodeId && c.needsCustomer);
  /** Whether a line asks for the customer instead of a document. Such a code does not fit on these three accounts. */
  const asksCustomer = (l: LineState) => codeAsksCustomer(l.vatCodeId) && !['debtors', 'creditors', 'advances_payable'].includes(roleOf(l.accountId) ?? '');

  /** Per line on debtors or creditors without a document: what stands there without one, and what is left after the line (B280). */
  const standing = new Map(options.withoutDocument.map((w) => [w.ledgerAccountId, w.balanceCents]));
  const withoutDocument = new Map<number, { text: string; refused: boolean }>();
  if (!locked) {
    const check = withoutDocumentCheck(standing);
    for (const l of lines) {
      const role = roleOf(l.accountId);
      if (l.ref || (role !== 'debtors' && role !== 'creditors')) continue;
      const amountCents = lineCents(l) ?? 0;
      withoutDocument.set(l.key, withoutDocumentHint(role, standing.get(l.accountId) ?? 0, amountCents, check({ accountId: l.accountId, role, amountCents })));
    }
  }

  /** What to check about the customers before they go on the ICP return; not for an entry without VAT. */
  const icpNotices = posted || withoutVatFrom
    ? []
    : lines.flatMap((l, i) => {
        const notice = asksCustomer(l) && options.vatCodes.some((c) => c.id === l.vatCodeId && c.onIcpReturn) && options.customers.find((c) => c.id === l.contactId)?.icpNotice;
        return notice ? [`Regel ${i + 1}: ${notice}`] : [];
      });

  // A chosen quarter stays visible, also when it was reopened since or the last line with VAT is gone.
  const quarters = corrects && !options.correctableQuarters.some((q) => vatQuarterLabel(q) === vatQuarterLabel(corrects)) ? [corrects, ...options.correctableQuarters] : options.correctableQuarters;
  const askQuarter = !posted && withVat && (corrects !== null || (quarters.length > 0 && lines.some((l) => l.vatCodeId || VAT_ACCOUNT_ROLES.has(roleOf(l.accountId)))));

  /** With such a date it cannot be posted, so nothing is said about a correction (B267). */
  const importedOn = !posted && date ? importedDate(date, options.imports) : null;

  /** The quarter of the date, when its return is closed and none was chosen: VAT cannot be booked there without choosing. */
  const closedOnDate = askQuarter && !corrects && date && !importedOn ? quarters.find((q) => vatQuarterLabel(q) === vatQuarterLabel(quarterOf(date))) : undefined;

  function patch(key: number, p: Partial<LineState>) {
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));
  }

  function values() {
    return {
      date,
      description,
      correctsQuarter: corrects,
      lines: lines
        .filter((l) => l.accountId)
        .map((l) => ({
          ledgerAccountId: l.accountId,
          amountCents: lineCents(l) ?? 0,
          description: l.description.trim() || null,
          vatCodeId: l.vatCodeId || null,
          // The form shows no document on a line that asks for the customer.
          salesInvoiceId: !asksCustomer(l) && l.ref.startsWith('S:') ? l.ref.slice(2) : null,
          purchaseDocumentId: !asksCustomer(l) && l.ref.startsWith('P:') ? l.ref.slice(2) : null,
          ...(l.contactId ? { contactId: l.contactId } : {}),
        })),
    };
  }

  function fail(r: { error: string; code?: string; details?: ErrorDetail[] }) {
    setError(r.error);
    setOutdated(r.code === 'conflict');
    setDetails(r.details);
    setSuccess(null);
  }

  /** Makes a new draft of a final entry and opens it (B272). */
  async function openCopy(id: string) {
    const r = await copyEntryToDraft(id);
    if (r.ok) router.push(`/memoriaal/${r.data.id}`);
    else fail(r);
  }

  function copy(entry: ManualEntry) {
    setError(null);
    setDetails(undefined);
    run(() => openCopy(entry.id));
  }

  /**
   * What the page already says about a correction is confirmed with the button; anything else is asked first. With
   * `again` the entry is copied to a new draft once it is reversed.
   */
  function reverse(entry: ManualEntry, again: boolean, vatCorrection = false) {
    setError(null);
    setDetails(undefined);
    setCorrection(null);
    run(async () => {
      const r = await reverseEntry(entry.id, reverseDate, vatCorrection || !!entry.reversal?.correctsQuarter);
      if (r.ok) {
        setWarnings([]);
        setReversing(false);
        if (again) await openCopy(entry.id);
      } else if (r.vatCorrection) return setCorrection({ quarter: r.vatCorrection, again });
      else fail(r);
      // After a refusal too: a quarter can have been closed or reopened since the page was loaded.
      router.refresh();
    });
  }

  function save(thenPost: boolean) {
    setError(null);
    setDetails(undefined);
    setSuccess(null);
    setWarnings([]);
    setOutdated(false);
    if (totals.invalid) {
      setError('Een bedrag is niet geldig. Gebruik bijvoorbeeld 1.234,56.');
      return;
    }
    const noAccount = lines.findIndex((l) => !l.accountId && !isEmpty(l));
    if (noAccount >= 0) {
      setError(`Regel ${noAccount + 1}: kies een rekening, of verwijder de regel.`);
      return;
    }
    run(async () => {
      const saved = await saveEntryDraft(entry ? { id: entry.id, version } : null, values());
      if (!saved.ok) return fail(saved);
      setVersion(saved.data.version);
      if (!thenPost) {
        setSuccess('Concept opgeslagen.');
        if (!entry) router.replace(`/memoriaal/${saved.data.id}`);
        else router.refresh();
        return;
      }
      const posted = await postEntry(saved.data.id, saved.data.version);
      if (!posted.ok) {
        // The draft is saved; stay on its page so the user can fix what the post refused.
        fail(posted);
        if (!entry) {
          refusal = { id: saved.data.id, error: posted.error, details: posted.details };
          router.replace(`/memoriaal/${saved.data.id}`);
        }
        return;
      }
      if (posted.data.warnings.length > 0) {
        setWarnings(posted.data.warnings);
        setSuccess('Memoriaalboeking definitief gemaakt.');
        router.replace(`/memoriaal/${saved.data.id}`);
      } else {
        router.push(`/memoriaal/${saved.data.id}`);
      }
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-5" data-testid="entry-form">
      {posted && (
        <Alert data-testid="entry-posted">
          <AlertDescription>
            Deze memoriaalboeking is definitief als post {entry?.entryNo} in het journaal en kan niet meer worden gewijzigd. Wil je iets verbeteren, boek haar dan tegen en boek haar opnieuw.
          </AlertDescription>
        </Alert>
      )}
      {posted && entry?.correctsQuarter && <CorrectionNote quarter={entry.correctsQuarter} />}
      {posted && entry?.reversalEntryId && (
        <Alert data-testid="entry-reversed">
          <AlertDescription>
            <p>
              Tegengeboekt op {entry.reversedOn ? formatDateNl(entry.reversedOn) : ''}.{' '}
              <Link className="underline underline-offset-4" href={`/rapporten/journaal${entry.reversedOn ? `?van=${entry.reversedOn}&tot=${entry.reversedOn}` : ''}`}>
                Bekijk in het journaal
              </Link>
            </p>
            {entry.reversalCorrectsQuarter && <ReversedAsCorrection quarter={entry.reversalCorrectsQuarter} />}
          </AlertDescription>
        </Alert>
      )}
      {withVat && !locked && (
        <p className="text-sm text-muted-foreground" data-testid="vat-transfer-hint">
          Tip: een memoriaalboeking met alleen regels zonder btw-code op 1400, 1500 en 1550 is een btw-overboeking. Daarmee boek je een meegenomen btw-saldo over naar Btw-afdracht.
        </p>
      )}
      <FieldSheet>
        <Field label="Datum" htmlFor="m-date" className="flex-[1_1_10rem]">
          <Input id="m-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} disabled={locked} />
        </Field>
        <Field label="Omschrijving" htmlFor="m-desc" className="flex-[5_1_14rem]">
          <Input id="m-desc" value={description} onChange={(e) => setDescription(e.target.value)} disabled={locked} maxLength={500} />
        </Field>
      </FieldSheet>
      {importedOn && (
        <Alert data-testid="imported-date">
          <AlertDescription className="wrap-anywhere hyphens-auto">{importedDateText(importedOn, 'de boeking')}</AlertDescription>
        </Alert>
      )}
      {withoutVatFrom && <WithoutVatNotice from={withoutVatFrom} />}

      <h2 className="mt-2 text-lg">Regels</h2>
      <LineSheet>
      <Table data-testid="entry-lines" className="block @3xl/main:table @3xl/main:table-fixed">
        <TableHeader className="hidden bg-field-off @3xl/main:table-header-group [&_tr]:border-border">
          <TableRow>
            <TableHead className={`${HEAD} w-[22%]`}>Rekening</TableHead>
            <TableHead className={`${HEAD} w-[12%] text-end`}>Debet (EUR)</TableHead>
            <TableHead className={`${HEAD} w-[12%] text-end`}>Credit (EUR)</TableHead>
            <TableHead className={HEAD}>Omschrijving</TableHead>
            {withVat && <TableHead className={`${HEAD} w-[14%]`}>Btw-code</TableHead>}
            <TableHead className={`${HEAD} w-[17%]`}>{new Intl.ListFormat('nl', { type: 'disjunction' }).format(['Verwijzing', ...(withVat ? ['klant'] : []), ...(options.people ? ['persoon'] : [])])}</TableHead>
            {!locked && <TableHead className="w-11 px-0"><span className="sr-only">Verwijderen</span></TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody className="block @3xl/main:table-row-group">
          {lines.map((l, i) => {
            const n = i + 1;
            const role = roleOf(l.accountId);
            const needsSales = role === 'debtors';
            const needsPurchase = role === 'creditors';
            const people = role === 'advances_payable' ? options.people : null;
            const ofCustomer = asksCustomer(l);
            return (
              <TableRow key={l.key} data-testid="entry-line" className="grid grid-cols-6 gap-px border-b-2 border-input bg-border hover:bg-border @3xl/main:table-row @3xl/main:border-b @3xl/main:border-border @3xl/main:bg-transparent @3xl/main:hover:bg-transparent">
                <TableCell className={`${LINE_CELL} col-span-6`}>
                  <LineLabel>Rekening</LineLabel>
                  <NativeSelect className={CELL_FIELD} aria-label={`Rekening regel ${n}`} value={l.accountId} onChange={(e) => patch(l.key, { accountId: e.target.value, ref: '', contactId: '' })} disabled={locked}>
                    <option value="">Kies een rekening</option>
                    {options.accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label}
                      </option>
                    ))}
                  </NativeSelect>
                </TableCell>
                <TableCell className={`${LINE_CELL} col-span-3`}>
                  <LineLabel>Debet (EUR)</LineLabel>
                  <Input aria-label={`Debet regel ${n}`} inputMode="decimal" className={`${CELL_FIELD} text-right`} value={l.debit} onChange={(e) => patch(l.key, { debit: e.target.value, credit: e.target.value ? '' : l.credit })} disabled={locked} />
                </TableCell>
                <TableCell className={`${LINE_CELL} col-span-3`}>
                  <LineLabel>Credit (EUR)</LineLabel>
                  <Input aria-label={`Credit regel ${n}`} inputMode="decimal" className={`${CELL_FIELD} text-right`} value={l.credit} onChange={(e) => patch(l.key, { credit: e.target.value, debit: e.target.value ? '' : l.debit })} disabled={locked} />
                </TableCell>
                <TableCell className={`${LINE_CELL} col-span-6`}>
                  <LineLabel>Omschrijving</LineLabel>
                  <Input className={CELL_FIELD} aria-label={`Omschrijving regel ${n}`} value={l.description} onChange={(e) => patch(l.key, { description: e.target.value })} disabled={locked} />
                </TableCell>
                {withVat && (
                  <TableCell className={`${LINE_CELL} col-span-6 @xl/main:col-span-3`}>
                    <LineLabel>Btw-code</LineLabel>
                    <NativeSelect className={CELL_FIELD} aria-label={`Btw-code regel ${n}`} value={l.vatCodeId} onChange={(e) => patch(l.key, { vatCodeId: e.target.value, ...(codeAsksCustomer(e.target.value) === codeAsksCustomer(l.vatCodeId) ? {} : { ref: '', contactId: '' }) })} disabled={locked}>
                      <option value="">Geen</option>
                      {selectableCodes(options.vatCodes, l.vatCodeId).map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label}
                        </option>
                      ))}
                    </NativeSelect>
                  </TableCell>
                )}
                <TableCell className={`${LINE_CELL} ${withVat ? (locked ? 'col-span-6 @xl/main:col-span-3' : 'col-span-5 @xl/main:col-span-2') : locked ? 'col-span-6' : 'col-span-5'}`}>
                  {ofCustomer ? (
                    <>
                      <LineLabel>Klant</LineLabel>
                      <NativeSelect className={CELL_FIELD} aria-label={`Klant regel ${n}`} value={l.contactId} onChange={(e) => patch(l.key, { contactId: e.target.value })} disabled={locked}>
                        <option value="">{locked ? 'Zonder klant' : 'Kies een klant'}</option>
                        {options.customers.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.label}
                          </option>
                        ))}
                      </NativeSelect>
                      {!locked && !l.contactId && <p className="px-3 pb-2 text-xs text-destructive">{options.customers.length === 0 ? 'Er zijn nog geen klanten. Maak eerst een contact aan.' : 'Klant verplicht bij deze btw-code.'}</p>}
                    </>
                  ) : people ? (
                    <>
                      <LineLabel>Persoon</LineLabel>
                      <NativeSelect className={CELL_FIELD} aria-label={`Persoon regel ${n}`} value={l.contactId} onChange={(e) => patch(l.key, { contactId: e.target.value })} disabled={locked}>
                        <option value="">{locked ? 'Zonder persoon' : 'Kies een persoon'}</option>
                        {people.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                      </NativeSelect>
                      {!locked && !l.contactId && <p className="px-3 pb-2 text-xs text-muted-foreground">Leeg kan alleen om een bedrag zonder persoon te verdelen.</p>}
                    </>
                  ) : (
                    <>
                    <LineLabel>Verwijzing</LineLabel>
                    <NativeSelect className={CELL_FIELD} aria-label={`Verwijzing regel ${n}`} value={l.ref} onChange={(e) => patch(l.key, { ref: e.target.value })} disabled={locked}>
                      <option value="">{needsSales ? (locked || standing.has(l.accountId) ? 'Zonder factuur' : 'Kies een factuur (verplicht)') : needsPurchase ? (locked || standing.has(l.accountId) ? 'Zonder bon' : 'Kies een bon (verplicht)') : 'Geen'}</option>
                      {(!role || needsSales || (!needsPurchase && !needsSales)) &&
                        (needsPurchase ? [] : options.salesInvoices).map((s) => (
                          <option key={s.id} value={`S:${s.id}`}>
                            Factuur {s.label}
                          </option>
                        ))}
                      {(!role || needsPurchase || (!needsPurchase && !needsSales)) &&
                        (needsSales ? [] : options.purchaseDocuments).map((p) => (
                          <option key={p.id} value={`P:${p.id}`}>
                            Bon {p.label}
                          </option>
                        ))}
                    </NativeSelect>
                    {withoutDocument.has(l.key) && <p className={`px-3 pb-2 text-xs wrap-anywhere hyphens-auto ${withoutDocument.get(l.key)!.refused ? 'text-destructive' : 'text-muted-foreground'}`} data-testid="without-document">{withoutDocument.get(l.key)!.text}</p>}
                    </>
                  )}
                </TableCell>
                {!locked && (
                  <TableCell className={`${LINE_CELL} col-span-1 @3xl/main:border-l-0`}>
                    <Button type="button" variant="ghost" size="icon" className="h-full min-h-11 w-full text-muted-foreground hover:bg-transparent hover:text-destructive focus-visible:-outline-offset-2 @3xl/main:h-11" aria-label={`Regel ${n} verwijderen`} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))} disabled={lines.length <= 1}>
                      <CloseIcon className="size-4" />
                    </Button>
                  </TableCell>
                )}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>

      {!locked && (
        <AddLineButton
          onClick={() => {
            setLines((ls) => [...ls, { key: nextKey, accountId: '', debit: '', credit: '', description: '', vatCodeId: '', ref: '', contactId: '' }]);
            setNextKey((k) => k + 1);
          }}
        >
          Regel toevoegen
        </AddLineButton>
      )}
      <LineSheetFooter>
        <dl className="ml-auto w-full max-w-sm text-sm" data-testid="entry-totals" aria-live="polite">
          <div className="flex justify-between gap-4 border-b py-2">
            <dt>Totaal debet</dt>
            <dd data-testid="total-debit"><Money cents={posted && entry ? entry.debitCents : totals.debit} /></dd>
          </div>
          <div className="flex justify-between gap-4 border-b py-2">
            <dt>Totaal credit</dt>
            <dd data-testid="total-credit"><Money cents={posted && entry ? entry.debitCents - entry.differenceCents : totals.credit} /></dd>
          </div>
          <div className="flex justify-between gap-4 border-b-3 border-double border-rule py-2 font-semibold">
            <dt>Verschil</dt>
            <dd className={(posted && entry ? entry.differenceCents : totals.diff) === 0 ? 'text-success' : 'text-destructive'} data-testid="total-difference">
              {formatEuro(posted && entry ? entry.differenceCents : totals.diff)}
            </dd>
          </div>
        </dl>
      </LineSheetFooter>
      </LineSheet>

      {askQuarter && (
        <div className="flex max-w-xl flex-col gap-2" data-testid="corrects-quarter">
          <Field label="Verbetert de btw-aangifte over" htmlFor="m-corrects" hint="Kies alleen een kwartaal als deze boeking een fout in die afgesloten aangifte herstelt.">
            <NativeSelect id="m-corrects" value={corrects ? vatQuarterLabel(corrects) : ''} onChange={(e) => setCorrects(quarters.find((q) => vatQuarterLabel(q) === e.target.value) ?? null)} disabled={locked}>
              <option value="">Geen: de btw telt in het kwartaal van de datum</option>
              {quarters.map((q) => (
                <option key={vatQuarterLabel(q)} value={vatQuarterLabel(q)}>
                  {vatQuarterLabel(q)}
                </option>
              ))}
            </NativeSelect>
          </Field>
          {closedOnDate && (
            <p className="text-sm" data-testid="corrects-quarter-closed">
              De btw-aangifte over {vatQuarterLabel(closedOnDate)} is al afgesloten. Kies dat kwartaal als deze boeking die aangifte verbetert, of geef de boeking een datum in een later kwartaal.
            </p>
          )}
          {corrects && !importedOn && (
            <p className="text-sm" data-testid="corrects-quarter-hint">
              De aangifte over {vatQuarterLabel(corrects)} is al afgesloten. Deze boeking wordt een correctie op die aangifte. <CorrectionLimit />
            </p>
          )}
        </div>
      )}

      {entry ? (
        <EntryDocuments key={entry.id} target={{ manualEntryId: entry.id }} documents={entry.documents} booked={posted} onChanged={() => router.refresh()} headingClassName="mt-2 text-lg" />
      ) : (
        may('entry_document.attach') && <p className="text-sm text-muted-foreground">Een contract, brief of berekening voeg je toe zodra het concept is opgeslagen.</p>
      )}

      {icpNotices.map((text) => (
        <Alert key={text} data-testid="icp-vat-id-notice">
          <AlertDescription className="wrap-anywhere hyphens-auto">{text}</AlertDescription>
        </Alert>
      ))}
      {shownWarnings.length > 0 && (
        <Alert data-testid="entry-warnings">
          <AlertDescription>
            <ul className="list-disc pl-5">
              {shownWarnings.map((w) => (
                <li key={w.code + w.message}>{w.message}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      <FormError error={error} details={details} />
      {outdated && (
        <div>
          <Button type="button" variant="outline" onClick={() => window.location.reload()}>
            Nieuwste versie laden
          </Button>
        </div>
      )}
      <FormSuccess message={success} />

      {posted && (canCopy || canReverse) && !(canReverse && reversing) && (
        <div className="flex flex-wrap items-center gap-2.5" data-testid="posted-actions">
          {canReverse && (
            <Button type="button" variant="outline" disabled={pending} onClick={() => { setReverseDate(entry.reversal?.date ?? today()); setCorrection(null); setReversing(true); }}>
              Tegenboeken
            </Button>
          )}
          {canCopy && (
            <Button type="button" variant="outline" disabled={pending} onClick={() => copy(entry)}>
              Kopieer naar nieuw concept
            </Button>
          )}
        </div>
      )}
      {canReverse && reversing && (
        <div role="alertdialog" aria-label="Tegenboeken" className="flex flex-col gap-3" data-testid="reverse-box">
          <p className="text-sm">Kies de datum van de tegenboeking. Een datum in een afgesloten boekjaar of een geïmporteerde periode kan niet. De oorspronkelijke boeking blijft staan.</p>
          {canCopy && <p className="text-sm">Wil je iets verbeteren, kies dan Tegenboeken en opnieuw boeken. Daarna opent een nieuw concept met dezelfde datum en regels, dat je aanpast en definitief maakt. Stukken gaan niet mee.</p>}
          {entry.reversal?.notice && (
            <Alert data-testid="reverse-notice" className="max-w-xl">
              <AlertDescription>
                <p>{entry.reversal.notice}</p>
                {entry.reversal.correctsQuarter && <p><CorrectionLimit /></p>}
              </AlertDescription>
            </Alert>
          )}
          <FieldSheet className="max-w-xs">
            <Field label="Datum tegenboeking" htmlFor="reverse-date" className="w-full">
              <Input id="reverse-date" type="date" value={reverseDate} onChange={(e) => setReverseDate(e.target.value)} />
            </Field>
          </FieldSheet>
          {correction ? (
            <CorrectionQuestion quarter={correction.quarter} kind="reversal" pending={pending} onConfirm={() => reverse(entry, correction.again, true)} onCancel={() => setCorrection(null)} />
          ) : (
            <div className="flex flex-wrap items-center gap-2.5">
              <Button type="button" disabled={pending || !reverseDate} onClick={() => reverse(entry, false)}>
                Ja, tegenboeken
              </Button>
              {canCopy && (
                <Button type="button" variant="outline" disabled={pending || !reverseDate} onClick={() => reverse(entry, true)}>
                  Tegenboeken en opnieuw boeken
                </Button>
              )}
              <Button type="button" variant="outline" onClick={() => setReversing(false)}>
                Annuleren
              </Button>
            </div>
          )}
        </div>
      )}

      {!posted && canEdit && !canPost && entry && totals.diff === 0 && !totals.invalid && <RoleNotice>{READY_FOR_BOOKKEEPER}</RoleNotice>}

      {!posted && (canEdit || canPost || (entry && canDelete)) && (
        <div className="flex flex-wrap items-center gap-2.5">
          {canPost && (
            <Button type="button" className="px-5.5" disabled={pending || description.trim() === '' || totals.diff !== 0 || totals.invalid} onClick={() => save(true)}>
              Definitief maken
            </Button>
          )}
          {canEdit && (
            <Button type="button" variant="outline" disabled={pending || description.trim() === ''} onClick={() => save(false)}>
              Concept opslaan
            </Button>
          )}
          {entry && canDelete && !confirmDelete && (
            <Button type="button" variant="remove" className="ml-auto" disabled={pending} onClick={() => setConfirmDelete(true)}>
              <RemoveIcon className="size-4.5" /> Concept verwijderen
            </Button>
          )}
          {entry && confirmDelete && (
            <span className="ml-auto flex flex-wrap items-center gap-2.5 text-sm">
              Dit concept verwijderen?
              <Button
                type="button"
                variant="destructive"
                disabled={pending}
                onClick={() =>
                  run(async () => {
                    const r = await deleteEntryDraft(entry.id);
                    if (r.ok) router.push('/memoriaal');
                    else fail(r);
                  })
                }
              >
                Ja, verwijderen
              </Button>
              <Button type="button" variant="outline" onClick={() => setConfirmDelete(false)}>
                Annuleren
              </Button>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
