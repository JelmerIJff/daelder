'use client';

import { useEffect, useRef, useState } from 'react';
import { Money } from '@/components/money';
import { Button } from '@/components/ui/button';
import { Choice } from '@/components/ui/choice';
import { Input } from '@/components/ui/input';
import { MAX_PAID_FOUND, MIN_PAID_SEARCH, matchesOpenItem, type PickOutcome } from '@/core/bank-pick';
import { formatEuro } from '@/core/money';
import { formatDateNl } from '@/core/sales-invoice';
import type { PickableItem } from '@/services/bank';
import { findPaidItems } from '../actions';

/** As many items as one booking takes. */
export const MAX_PICKED = 50;
/** More rows than this are shown on request. */
const SHOWN = 50;

export const kindOf = (i: { kind: PickableItem['kind']; creditNote?: boolean }) => (i.kind === 'purchase_document' ? 'Inkoopstuk' : i.creditNote ? 'Creditfactuur' : 'Verkoopfactuur');

/** What the total means for the transaction. */
function summary({ status, differenceCents }: PickOutcome, received: boolean, leaveOpen: boolean): string {
  const difference = formatEuro(Math.abs(differenceCents));
  switch (status) {
    case 'none':
      return 'Nog niets gekozen.';
    case 'exact':
      return 'Dat is precies het bedrag van de transactie.';
    case 'less':
      return leaveOpen ? `Er blijft ${difference} open.` : `Het verschil is ${difference}.`;
    case 'more':
      return `De transactie is ${difference} hoger dan wat je koos.`;
    case 'nothing_open':
      return 'Op een betaald stuk staat niets open. Het kan er alleen bij als er te veel is betaald, en dan maar een.';
    case 'wrong_direction':
      return received ? 'Dit kan niet op een ontvangst worden geboekt: samen moet er iets te ontvangen zijn.' : 'Dit kan niet op een betaling worden geboekt: samen moet er iets te betalen zijn.';
  }
}

/** Every open invoice, credit note and purchase document, in both directions, to choose what a transaction pays. */
export function OpenItemPicker({ items, amountCents, picked, outcome, leaveOpen, signed, onPick, onClose }: {
  /** Null while they are loaded. */
  items: PickableItem[] | null;
  amountCents: number;
  /** In the order in which they were picked; that is also how a part payment is spread. */
  picked: PickableItem[];
  outcome: PickOutcome;
  /** False when the difference is written off: nothing stays open then. */
  leaveOpen: boolean;
  signed: (cents: number) => number;
  onPick: (picked: PickableItem[]) => void;
  onClose: () => void;
}) {
  const [search, setSearch] = useState('');
  const [all, setAll] = useState(false);
  const [withPaid, setWithPaid] = useState(false);
  /** What was found among the paid documents, and for which search. */
  const [paid, setPaid] = useState<{ search: string; items: PickableItem[]; more: boolean; error: string | null } | null>(null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus({ preventScroll: true }), []);

  const paidSearch = withPaid && search.trim().length >= MIN_PAID_SEARCH ? search.trim() : null;
  useEffect(() => {
    if (!paidSearch) return;
    let stale = false;
    const timer = setTimeout(() => {
      void findPaidItems(paidSearch).then((r) => {
        if (!stale) setPaid({ search: paidSearch, ...(r.ok ? { ...r.data, error: null } : { items: [], more: false, error: r.error }) });
      });
    }, 250);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [paidSearch]);
  const foundPaid = paid && paid.search === paidSearch ? paid : null;

  const ids = new Set(picked.map((i) => i.id));
  // What was picked stays in sight, whatever is searched for.
  const found = (items ?? []).filter((i) => ids.has(i.id) || matchesOpenItem(i, search));
  const shown = all ? found : found.filter((i, n) => n < SHOWN || ids.has(i.id));
  const pickedPaid = picked.filter((i) => i.openCents === 0);
  const rows = [...shown, ...pickedPaid, ...(foundPaid?.items.filter((i) => !ids.has(i.id)) ?? [])];
  const full = picked.length >= MAX_PICKED;

  return (
    <div className="flex max-w-3xl flex-col gap-3 text-sm" data-testid="item-picker">
      <div className="flex flex-wrap items-center gap-2.5">
        <Input ref={field} type="search" className="min-w-0 flex-[1_1_14rem]" aria-label="Zoeken in openstaande facturen en bonnen" placeholder="Nummer, naam of bedrag" value={search} onChange={(e) => setSearch(e.target.value)} />
        <Button type="button" variant="outline" className="max-md:h-12" onClick={onClose}>Annuleren</Button>
      </div>
      <div>
        <label className="flex min-h-8 w-fit items-center gap-2 max-md:min-h-10">
          <Choice type="checkbox" className="size-4 shrink-0 accent-primary" checked={withPaid} onChange={(e) => setWithPaid(e.target.checked)} />
          Ook betaalde stukken
        </label>
        {withPaid && (
          <p className="text-muted-foreground hyphens-auto wrap-anywhere" aria-live="polite" data-testid="picker-paid-hint">
            {!paidSearch
              ? 'Is er dubbel betaald? Zoek het betaalde stuk op nummer, naam of bedrag.'
              : !foundPaid
                ? 'Zoeken...'
                : foundPaid.error ?? (foundPaid.more ? `Er zijn meer betaalde stukken die passen. Dit zijn de nieuwste ${MAX_PAID_FOUND}; zoek preciezer voor de andere.` : foundPaid.items.length === 0 ? 'Geen betaald stuk gevonden.' : '')}
          </p>
        )}
      </div>
      {items === null ? (
        <p className="text-muted-foreground">Laden...</p>
      ) : rows.length === 0 ? (
        <p className="text-muted-foreground" data-testid="picker-empty">{items.length === 0 ? 'Er staat geen factuur of bon open.' : 'Niets gevonden.'}</p>
      ) : (
        <ul className="overflow-clip rounded-lg border border-input bg-field">
          {rows.map((i) => {
            const stays = leaveOpen && ids.has(i.id) ? outcome.staysOpen[i.id] : undefined;
            return (
              <li key={i.id} className="border-b last:border-b-0" data-testid="picker-item">
                <label className="flex min-h-11 cursor-pointer items-start gap-3 px-4 py-3 hover:bg-field-hover max-md:px-3">
                  <Choice
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0 accent-primary"
                    checked={ids.has(i.id)}
                    disabled={full && !ids.has(i.id)}
                    onChange={(e) => onPick(e.target.checked ? [...picked, i] : picked.filter((p) => p.id !== i.id))}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold wrap-anywhere">{kindOf(i)} {i.number ?? 'zonder nummer'}</span>
                    <span className="block text-muted-foreground wrap-anywhere">{i.contactName ? `${i.contactName} · ` : ''}{formatDateNl(i.date)}</span>
                    {i.openCents === 0 && <span className="block">Betaald, totaal <Money cents={signed(i.totalCents)} /></span>}
                    {i.overpaid && <span className="block">Te veel betaald, staat als tegoed</span>}
                    {stays !== undefined && <span className="block" data-testid="picker-stays-open">Blijft open: <Money cents={signed(stays)} /></span>}
                  </span>
                  <span className="font-semibold"><span className="sr-only">openstaand </span><Money bare cents={signed(i.openCents)} /></span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {found.length > shown.length && <div><Button type="button" variant="outline" className="max-md:h-12" onClick={() => setAll(true)}>Toon alle {found.length}</Button></div>}
      <p aria-live="polite" data-testid="picker-total">
        <span className="font-semibold">Gekozen: <Money cents={signed(outcome.totalCents)} /> van <Money cents={signed(amountCents)} />.</span>{' '}
        <span className={outcome.status === 'wrong_direction' || outcome.status === 'nothing_open' ? 'font-semibold text-warning' : undefined}>{summary(outcome, amountCents > 0, leaveOpen)}</span>
        {full && ` Meer dan ${MAX_PICKED} stukken kunnen niet in een boeking.`}
      </p>
    </div>
  );
}
