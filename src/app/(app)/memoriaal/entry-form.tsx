'use client';

import { PlusIcon, Trash2Icon } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useMemo, useState, useTransition } from 'react';
import { Field, FormError, FormSuccess } from '@/components/form-bits';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatEuro, parseEuro } from '@/core/money';
import { formatDateNl } from '@/core/sales-invoice';
import type { ErrorDetail } from '@/lib/action';
import type { ManualEntry } from '@/services/manual-entries';
import Link from 'next/link';
import { deleteEntryDraft, postEntry, reverseEntry, saveEntryDraft } from './actions';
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
}

const plain = (cents: number) => formatEuro(cents).replace('EUR ', '');

function toState(e: ManualEntry | null): LineState[] {
  if (!e || e.lines.length === 0) {
    return [0, 1].map((key) => ({ key, accountId: '', debit: '', credit: '', description: '', vatCodeId: '', ref: '' }));
  }
  return e.lines.map((l, key) => ({
    key,
    accountId: l.ledgerAccountId,
    debit: l.amountCents > 0 ? plain(l.amountCents) : '',
    credit: l.amountCents < 0 ? plain(-l.amountCents) : '',
    description: l.description ?? '',
    vatCodeId: l.vatCodeId ?? '',
    ref: l.salesInvoiceId ? `S:${l.salesInvoiceId}` : l.purchaseDocumentId ? `P:${l.purchaseDocumentId}` : '',
  }));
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

export function EntryForm({ entry, options }: { entry: ManualEntry | null; options: FormOptions }) {
  const router = useRouter();
  const posted = entry?.status === 'posted';
  const [date, setDate] = useState(entry?.date ?? new Date().toISOString().slice(0, 10));
  const [description, setDescription] = useState(entry?.description ?? '');
  const [lines, setLines] = useState<LineState[]>(() => toState(entry));
  const [nextKey, setNextKey] = useState(100);
  const [error, setError] = useState<string | null>(null);
  const [details, setDetails] = useState<ErrorDetail[] | undefined>();
  const [success, setSuccess] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<{ code: string; message: string }[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [reverseDate, setReverseDate] = useState(new Date().toISOString().slice(0, 10));
  const [reversing, setReversing] = useState(false);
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

  function patch(key: number, p: Partial<LineState>) {
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));
  }

  function values() {
    return {
      date,
      description,
      lines: lines
        .filter((l) => l.accountId)
        .map((l) => ({
          ledgerAccountId: l.accountId,
          amountCents: lineCents(l) ?? 0,
          description: l.description.trim() || null,
          vatCodeId: l.vatCodeId || null,
          salesInvoiceId: l.ref.startsWith('S:') ? l.ref.slice(2) : null,
          purchaseDocumentId: l.ref.startsWith('P:') ? l.ref.slice(2) : null,
        })),
    };
  }

  function fail(r: { error: string; details?: ErrorDetail[] }) {
    setError(r.error);
    setDetails(r.details);
    setSuccess(null);
  }

  function save(thenPost: boolean) {
    setError(null);
    setDetails(undefined);
    setSuccess(null);
    setWarnings([]);
    if (totals.invalid) {
      setError('Een bedrag is niet geldig. Gebruik bijvoorbeeld 1.234,56.');
      return;
    }
    run(async () => {
      const saved = await saveEntryDraft(entry?.id ?? null, values());
      if (!saved.ok) return fail(saved);
      if (!thenPost) {
        setSuccess('Concept opgeslagen.');
        if (!entry) router.replace(`/memoriaal/${saved.data.id}`);
        else router.refresh();
        return;
      }
      const posted = await postEntry(saved.data.id);
      if (!posted.ok) {
        // The draft is saved; stay on its page so the user can fix what the post refused.
        fail(posted);
        if (!entry) router.replace(`/memoriaal/${saved.data.id}`);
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
            Deze memoriaalboeking is definitief als post {entry?.entryNo} in het journaal en kan niet meer worden gewijzigd. Corrigeer met een nieuwe memoriaalboeking.
          </AlertDescription>
        </Alert>
      )}
      {posted && entry?.reversalEntryId && (
        <Alert data-testid="entry-reversed">
          <AlertDescription>
            Tegengeboekt op {entry.reversedOn ? formatDateNl(entry.reversedOn) : ''}.{' '}
            <Link className="underline underline-offset-4" href={`/rapporten/journaal${entry.reversedOn ? `?van=${entry.reversedOn}&tot=${entry.reversedOn}` : ''}`}>
              Bekijk in het journaal
            </Link>
          </AlertDescription>
        </Alert>
      )}
      {!posted && (
        <p className="text-sm text-muted-foreground" data-testid="vat-transfer-hint">
          Tip: een memoriaalboeking met alleen regels zonder btw-code op 1400, 1500 en 1550 is een btw-overboeking. Daarmee boek je een meegenomen btw-saldo over naar Btw-afdracht.
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-[10rem_1fr]">
        <Field label="Datum" htmlFor="m-date">
          <Input id="m-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} disabled={posted} />
        </Field>
        <Field label="Omschrijving" htmlFor="m-desc">
          <Input id="m-desc" value={description} onChange={(e) => setDescription(e.target.value)} disabled={posted} maxLength={500} />
        </Field>
      </div>

      <Table data-testid="entry-lines">
        <TableHeader>
          <TableRow>
            <TableHead className="min-w-56">Rekening</TableHead>
            <TableHead className="w-32 text-right">Debet</TableHead>
            <TableHead className="w-32 text-right">Credit</TableHead>
            <TableHead>Omschrijving</TableHead>
            <TableHead className="min-w-40">Btw-code</TableHead>
            <TableHead className="min-w-48">Verwijzing</TableHead>
            {!posted && <TableHead className="w-10"><span className="sr-only">Verwijderen</span></TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {lines.map((l, i) => {
            const n = i + 1;
            const role = roleOf(l.accountId);
            const needsSales = role === 'debtors';
            const needsPurchase = role === 'creditors';
            return (
              <TableRow key={l.key} data-testid="entry-line">
                <TableCell>
                  <NativeSelect aria-label={`Rekening regel ${n}`} value={l.accountId} onChange={(e) => patch(l.key, { accountId: e.target.value, ref: '' })} disabled={posted}>
                    <option value="">Kies een rekening</option>
                    {options.accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label}
                      </option>
                    ))}
                  </NativeSelect>
                </TableCell>
                <TableCell>
                  <Input aria-label={`Debet regel ${n}`} inputMode="decimal" className="text-right" value={l.debit} onChange={(e) => patch(l.key, { debit: e.target.value, credit: e.target.value ? '' : l.credit })} disabled={posted} />
                </TableCell>
                <TableCell>
                  <Input aria-label={`Credit regel ${n}`} inputMode="decimal" className="text-right" value={l.credit} onChange={(e) => patch(l.key, { credit: e.target.value, debit: e.target.value ? '' : l.debit })} disabled={posted} />
                </TableCell>
                <TableCell>
                  <Input aria-label={`Omschrijving regel ${n}`} value={l.description} onChange={(e) => patch(l.key, { description: e.target.value })} disabled={posted} />
                </TableCell>
                <TableCell>
                  <NativeSelect aria-label={`Btw-code regel ${n}`} value={l.vatCodeId} onChange={(e) => patch(l.key, { vatCodeId: e.target.value })} disabled={posted}>
                    <option value="">Geen</option>
                    {options.vatCodes.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                      </option>
                    ))}
                  </NativeSelect>
                </TableCell>
                <TableCell>
                  <NativeSelect aria-label={`Verwijzing regel ${n}`} value={l.ref} onChange={(e) => patch(l.key, { ref: e.target.value })} disabled={posted}>
                    <option value="">{needsSales ? 'Kies een factuur (verplicht)' : needsPurchase ? 'Kies een bon (verplicht)' : 'Geen'}</option>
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
                  {(needsSales || needsPurchase) && !l.ref && <p className="mt-1 text-xs text-destructive">Verwijzing verplicht op {needsSales ? 'Debiteuren' : 'Crediteuren'}.</p>}
                </TableCell>
                {!posted && (
                  <TableCell>
                    <Button type="button" variant="ghost" size="icon" aria-label={`Regel ${n} verwijderen`} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))} disabled={lines.length <= 1}>
                      <Trash2Icon />
                    </Button>
                  </TableCell>
                )}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>

      {!posted && (
        <div>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setLines((ls) => [...ls, { key: nextKey, accountId: '', debit: '', credit: '', description: '', vatCodeId: '', ref: '' }]);
              setNextKey((k) => k + 1);
            }}
          >
            <PlusIcon /> Regel toevoegen
          </Button>
        </div>
      )}

      <dl className="grid max-w-md grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm" data-testid="entry-totals" aria-live="polite">
        <dt>Totaal debet</dt>
        <dd className="text-right tabular-nums" data-testid="total-debit">{formatEuro(posted && entry ? entry.debitCents : totals.debit)}</dd>
        <dt>Totaal credit</dt>
        <dd className="text-right tabular-nums" data-testid="total-credit">{formatEuro(posted && entry ? entry.debitCents - entry.differenceCents : totals.credit)}</dd>
        <dt className="font-medium">Verschil</dt>
        <dd className={`text-right font-medium tabular-nums ${(posted && entry ? entry.differenceCents : totals.diff) === 0 ? 'text-green-700 dark:text-green-400' : 'text-destructive'}`} data-testid="total-difference">
          {formatEuro(posted && entry ? entry.differenceCents : totals.diff)}
        </dd>
      </dl>

      {warnings.length > 0 && (
        <Alert data-testid="entry-warnings">
          <AlertDescription>
            <ul className="list-disc pl-5">
              {warnings.map((w) => (
                <li key={w.code + w.message}>{w.message}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      <FormError error={error} details={details} />
      <FormSuccess message={success} />

      {posted && entry && !entry.reversalEntryId && (
        <div className="flex flex-col gap-2" data-testid="reverse-section">
          {!reversing && (
            <div>
              <Button type="button" variant="outline" onClick={() => setReversing(true)}>
                Tegenboeken
              </Button>
            </div>
          )}
          {reversing && (
            <div role="alertdialog" aria-label="Tegenboeken" className="flex flex-col gap-3 rounded-lg border p-3" data-testid="reverse-box">
              <p className="text-sm">Kies de datum van de tegenboeking. Die moet in een open periode liggen. De oorspronkelijke boeking blijft staan.</p>
              <Field label="Datum tegenboeking" htmlFor="reverse-date">
                <Input id="reverse-date" type="date" value={reverseDate} onChange={(e) => setReverseDate(e.target.value)} className="w-44" />
              </Field>
              <div className="flex gap-2">
                <Button
                  type="button"
                  disabled={pending || !reverseDate}
                  onClick={() => {
                    setError(null);
                    setDetails(undefined);
                    run(async () => {
                      const r = await reverseEntry(entry.id, reverseDate);
                      if (r.ok) {
                        setReversing(false);
                        router.refresh();
                      } else fail(r);
                    });
                  }}
                >
                  Ja, tegenboeken
                </Button>
                <Button type="button" variant="ghost" onClick={() => setReversing(false)}>
                  Annuleren
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {!posted && (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" disabled={pending || description.trim() === ''} onClick={() => save(false)}>
            Concept opslaan
          </Button>
          <Button type="button" disabled={pending || description.trim() === '' || totals.diff !== 0 || totals.invalid} onClick={() => save(true)}>
            Definitief maken
          </Button>
          {entry && !confirmDelete && (
            <Button type="button" variant="ghost" disabled={pending} onClick={() => setConfirmDelete(true)}>
              Concept verwijderen
            </Button>
          )}
          {entry && confirmDelete && (
            <span className="flex items-center gap-2 text-sm">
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
              <Button type="button" variant="ghost" onClick={() => setConfirmDelete(false)}>
                Annuleren
              </Button>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
