'use client';

import { useRef, useState } from 'react';
import { Field } from '@/components/form-bits';
import { CloseIcon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { MAX_SPLIT_LINES, MIN_SPLIT_LINES, splitRest } from '@/core/bank-booking';
import type { AccountType } from '@/core/ledger-chart';
import { type Cents, formatEuro, parseEuro } from '@/core/money';
import { type DirectVat, type RefusedDirectCode, WITHOUT_VAT, accountVatDirection, directVatNote, directVatOfAccount } from '@/core/vat-code-choice';
import type { BankBookingInput } from '@/services/bank';
import { Combobox } from './combobox';

type SplitInput = Extract<BankBookingInput, { type: 'split' }>;

export interface SplitAccount {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  defaultVatCodeId: string | null;
}

interface Row {
  key: number;
  accountId: string;
  vat: DirectVat;
  amount: string;
}

/** Null without an amount, `invalid` when it is not one. */
function amountOf(text: string): Cents | null | 'invalid' {
  if (text.trim() === '') return null;
  try {
    return parseEuro(text);
  } catch {
    return 'invalid';
  }
}

/** The amount that is left, or null when the lines cannot be added up. */
function restOf(amountCents: Cents, amounts: readonly (Cents | null | 'invalid')[]): Cents | null {
  try {
    return splitRest(amountCents, amounts.map((a) => (a === 'invalid' ? 0 : (a ?? 0))));
  } catch {
    return null;
  }
}

/** Divides one transaction over several ledger accounts, each with its own VAT code (B283). */
export function SplitForm({ amountCents, accounts, vatCodes, refusedVatCodes, withVat, defaultVat, first, busy, onBook, onClose }: {
  amountCents: Cents;
  accounts: readonly SplitAccount[];
  vatCodes: readonly { id: string; code: string; name: string; direction: 'sales' | 'purchase'; archived: boolean }[];
  refusedVatCodes: readonly RefusedDirectCode[];
  /** False without VAT returns: the lines have no VAT code. */
  withVat: boolean;
  /** False from the day that no return is filed: no code is filled in (B270). */
  defaultVat: boolean;
  /** What was chosen in the form for one account. */
  first: { accountId: string; vat: DirectVat };
  busy: boolean;
  onBook: (lines: SplitInput['lines']) => void;
  onClose: () => void;
}) {
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const accountOptions = accounts.map((a) => ({ value: a.id, label: `${a.code} - ${a.name}` }));
  /** The codes that fit the account, whatever way the money goes: a payout has costs in it too. */
  const directionOf = (accountId: string) => accountVatDirection(accountById.get(accountId)?.type);
  const vatOptions = (accountId: string) => [{ value: '', label: 'Geen btw' }, ...vatCodes.filter((v) => !v.archived && v.direction === directionOf(accountId)).map((v) => ({ value: v.id, label: `${v.code} - ${v.name}` }))];
  /** What was chosen before, without a code that does not fit the account. A choice that is still to be made stays so. */
  const firstVat = ({ accountId, vat }: typeof first) => (vat.vatCodeId === null || vatOptions(accountId).some((o) => o.value === vat.vatCodeId) ? vat : WITHOUT_VAT);

  const nextKey = useRef(MIN_SPLIT_LINES);
  const [rows, setRows] = useState<Row[]>(() => [
    { key: 0, accountId: first.accountId, vat: withVat ? firstVat(first) : WITHOUT_VAT, amount: '' },
    { key: 1, accountId: '', vat: WITHOUT_VAT, amount: '' },
  ]);
  const [added, setAdded] = useState<number | null>(null);
  const change = (key: number, to: Partial<Row>) => setRows((all) => all.map((r) => (r.key === key ? { ...r, ...to } : r)));
  // After the choice is on screen: the field can be new.
  const focus = (id: string) => setTimeout(() => document.getElementById(id)?.focus(), 0);

  const amounts = rows.map((r) => amountOf(r.amount));
  const rest = restOf(amountCents, amounts);
  const invalid = amounts.findIndex((a) => a === 'invalid' || a === 0);
  const filled = rows.every((r) => r.accountId) && amounts.every((a) => typeof a === 'number' && a !== 0);
  /** The first line that still asks for a VAT code (B298). */
  const withoutChoice = rows.findIndex((r) => r.vat.vatCodeId === null);
  const complete = filled && withoutChoice < 0;

  function status(): string {
    if (rest === null) return 'Deze bedragen zijn te groot.';
    if (invalid >= 0) return `Regel ${invalid + 1}: ${amounts[invalid] === 0 ? 'vul een ander bedrag dan nul in' : 'dit is geen bedrag'}.`;
    if (rest < 0) return `Te veel verdeeld: ${formatEuro(-rest)}.`;
    return `Nog te verdelen: ${formatEuro(rest)}.${rest !== 0 || complete ? '' : filled ? ` Kies een btw-code bij regel ${withoutChoice + 1}.` : ' Kies bij elke regel een rekening en vul een bedrag in.'}`;
  }

  function add() {
    const key = nextKey.current++;
    setRows((all) => [...all, { key, accountId: '', vat: WITHOUT_VAT, amount: '' }]);
    setAdded(key);
  }

  function submit() {
    if (!complete || rest !== 0) return;
    onBook(rows.map((r, n) => ({ ledgerAccountId: r.accountId, vatCodeId: r.vat.vatCodeId || null, amountCents: amounts[n] as Cents })));
  }

  return (
    <section aria-labelledby="split-title" className="flex max-w-3xl flex-col gap-3" data-testid="split-form">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 id="split-title" className="text-sm font-bold [font-stretch:normal]">Verdelen over meer rekeningen</h2>
        <Button type="button" variant="outline" className="max-md:h-12" onClick={onClose}>Annuleren</Button>
      </div>
      <p className="text-sm text-muted-foreground hyphens-auto wrap-anywhere">
        {amountCents < 0 ? 'Vul de bedragen in zonder minteken, ook al is er geld afgeschreven. ' : ''}
        Alleen wat eraf gaat, zoals {amountCents < 0 ? 'een korting' : 'kosten die van een uitbetaling zijn ingehouden'}, krijgt een minteken.{withVat ? ' De bedragen zijn inclusief btw.' : ''}
      </p>
      <ol className="flex flex-col gap-4">
        {rows.map((r, n) => {
          const id = (name: string) => `split-${name}-${r.key}`;
          const toAmount = () => focus(id('amount'));
          return (
            <li key={r.key} className="flex items-stretch gap-2" data-testid="split-line">
              <div className="grid min-w-0 flex-1 grid-cols-2 gap-2 @2xl/main:grid-cols-[minmax(0,5fr)_minmax(0,4fr)_minmax(0,3fr)]">
                <div className="col-span-2 min-w-0 @2xl/main:col-span-1">
                  <Combobox
                    id={id('account')}
                    label={`Rekening regel ${n + 1}`}
                    options={accountOptions}
                    value={r.accountId}
                    autoFocus={r.key === added || (r.key === 0 && !first.accountId)}
                    onChange={(accountId) => {
                      if (accountId === r.accountId) return;
                      const brought = defaultVat ? (accountById.get(accountId)?.defaultVatCodeId ?? null) : null;
                      change(r.key, { accountId, vat: directVatOfAccount(r.vat, brought, vatCodes, directionOf(accountId)) });
                    }}
                    onCommit={() => (withVat ? focus(id('vat')) : toAmount())}
                  />
                </div>
                {withVat && <Combobox id={id('vat')} label={`Btw-code regel ${n + 1}`} options={vatOptions(r.accountId)} value={r.vat.vatCodeId} note={directVatNote(r.vat, refusedVatCodes, amountCents < 0 ? 'out' : 'in')} onChange={(vatCodeId) => change(r.key, { vat: { vatCodeId, archived: null } })} onCommit={toAmount} />}
                <Field label={`Bedrag regel ${n + 1}`} htmlFor={id('amount')}>
                  {/* No inputMode: the number pad of a phone has no minus. */}
                  <Input id={id('amount')} className="text-right tabular-nums" autoComplete="off" autoFocus={r.key === 0 && !!first.accountId} placeholder="0,00" aria-invalid={amounts[n] === 'invalid' || undefined} value={r.amount} onChange={(e) => change(r.key, { amount: e.target.value })} />
                </Field>
              </div>
              {rows.length > MIN_SPLIT_LINES && (
                <Button type="button" variant="outline" size="icon" className="shrink-0 self-center" aria-label={`Regel ${n + 1} verwijderen`} onClick={() => setRows((all) => all.filter((x) => x.key !== r.key))}>
                  <CloseIcon />
                </Button>
              )}
            </li>
          );
        })}
      </ol>
      {rows.length < MAX_SPLIT_LINES && <div><Button type="button" variant="outline" className="max-md:h-12" onClick={add}>Regel toevoegen</Button></div>}
      <p aria-live="polite" className="text-sm font-semibold" data-testid="split-rest">{status()}</p>
      <div><Button type="button" className="max-md:h-14 max-md:w-full max-md:text-base" disabled={busy || !complete || rest !== 0} onClick={submit}>Verdeling boeken</Button></div>
    </section>
  );
}
