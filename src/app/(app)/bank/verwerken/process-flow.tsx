'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { FormError } from '@/components/form-bits';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatEuro } from '@/core/money';
import { formatDateNl } from '@/core/sales-invoice';
import type { BankBookingInput, BankTransaction, BankTransactionSummary } from '@/services/bank';
import { bookTransaction, listTransactions, loadTransaction, reverseTransaction } from '../actions';
import { Combobox } from './combobox';

type Tab = 'unprocessed' | 'processed';
type Difference = 'leave_open' | 'payment_difference' | 'fx_difference';
type Suggestion = BankTransaction['suggestions'][number];

interface ListState {
  items: BankTransactionSummary[];
  nextCursor: string | null;
}

export interface FlowProps {
  initial: ListState;
  ledgerAccounts: { id: string; code: string; name: string; defaultVatCodeId: string | null }[];
  vatCodes: { id: string; code: string; name: string; direction: 'sales' | 'purchase' }[];
}

const REASONS: Record<Suggestion['reasons'][number], string> = {
  number: 'het factuurnummer staat in de omschrijving',
  amount: 'het bedrag komt overeen',
  iban: 'het IBAN is van dit contact',
  name: 'de naam komt overeen',
  date: 'de datum ligt dichtbij de vervaldatum',
};

const DIFFERENCE_LABELS: Record<Difference, string> = {
  leave_open: 'Restant open laten',
  payment_difference: 'Verschil als betalingsverschil',
  fx_difference: 'Verschil als koersverschil',
};

interface UiState {
  id: string | null;
  chosen: number | null;
  difference: Difference;
  directOpen: boolean;
  reversing: boolean;
  error: string | null;
}

const blank = (id: string | null): UiState => ({ id, chosen: null, difference: 'leave_open', directOpen: false, reversing: false, error: null });

function isEditable(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);
}

function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-xs">{children}</kbd>;
}

function Amount({ cents }: { cents: number }) {
  return <span className={`tabular-nums ${cents < 0 ? 'text-destructive' : ''}`}>{formatEuro(cents)}</span>;
}

export function ProcessFlow({ initial, ledgerAccounts, vatCodes }: FlowProps) {
  const [tab, setTab] = useState<Tab>('unprocessed');
  const [lists, setLists] = useState<Record<Tab, ListState>>({ unprocessed: initial, processed: { items: [], nextCursor: null } });
  const [selected, setSelected] = useState<Record<Tab, string | null>>({ unprocessed: initial.items[0]?.id ?? null, processed: null });
  const [detailState, setDetail] = useState<BankTransaction | null>(null);
  const [uiState, setUiState] = useState<UiState>(blank(null));
  const [directAccount, setDirectAccount] = useState('');
  const [directVat, setDirectVat] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadingList, setLoadingList] = useState(false);
  const [search, setSearch] = useState('');
  const root = useRef<HTMLDivElement>(null);

  const list = lists[tab];
  const selectedId = selected[tab];
  const detail = detailState && detailState.id === selectedId ? detailState : null;
  const ui = uiState.id === selectedId ? uiState : blank(selectedId);
  const { chosen, difference, directOpen, reversing, error } = ui;
  const patch = (p: Partial<UiState>) => setUiState((u) => ({ ...(u.id === selectedId ? u : blank(selectedId)), ...p }));
  const setChosen = (v: number | null) => patch({ chosen: v });
  const setDifference = (v: Difference) => patch({ difference: v });
  const setDirectOpen = (v: boolean) => patch({ directOpen: v });
  const setReversing = (v: boolean) => patch({ reversing: v });
  const setError = (v: string | null) => patch({ error: v });

  const focusRoot = useCallback(() => {
    root.current?.focus({ preventScroll: true });
  }, []);

  // Load the details of the selected transaction (and drop the state that belonged to the previous one).
  useEffect(() => {
    if (!selectedId) return;
    let stale = false;
    void loadTransaction(selectedId).then((r) => {
      if (stale) return;
      if (r.ok) {
        setDetail(r.data);
      } else patch({ error: r.error });
    });
    return () => {
      stale = true;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId) return;
    document.querySelector(`[data-tx-id="${selectedId}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);

  const select = useCallback((id: string | null) => setSelected((s) => ({ ...s, [tab]: id })), [tab]);

  const move = useCallback(
    (delta: number) => {
      const items = lists[tab].items;
      if (items.length === 0) return;
      const i = items.findIndex((t) => t.id === selected[tab]);
      const next = items[Math.min(items.length - 1, Math.max(0, (i < 0 ? 0 : i) + delta))];
      if (next) select(next.id);
    },
    [lists, tab, selected, select],
  );

  async function switchTab(next: Tab, searchTerm = search) {
    if (busy) return;
    setTab(next);
    setLoadingList(true);
    const r = await listTransactions(next, undefined, next === 'processed' ? searchTerm : undefined);
    setLoadingList(false);
    if (!r.ok) return setError(r.error);
    setLists((l) => ({ ...l, [next]: r.data }));
    setSelected((s) => ({ ...s, [next]: r.data.items[0]?.id ?? null }));
    focusRoot();
  }

  /** Removes a transaction from the current list, selects the next one and tops the list up when it runs low. */
  async function afterRemoval(id: string) {
    const current = lists[tab];
    const idx = current.items.findIndex((t) => t.id === id);
    const items = current.items.filter((t) => t.id !== id);
    const nextSel = items[Math.min(idx, items.length - 1)]?.id ?? null;
    setLists((l) => ({ ...l, [tab]: { ...l[tab], items } }));
    setSelected((s) => ({ ...s, [tab]: nextSel }));
    focusRoot();
    if (items.length < 10 && current.nextCursor) {
      const r = await listTransactions(tab, current.nextCursor, tab === 'processed' ? search : undefined);
      if (r.ok) {
        const known = new Set(items.map((t) => t.id));
        setLists((l) => ({ ...l, [tab]: { items: [...l[tab].items, ...r.data.items.filter((t) => !known.has(t.id))], nextCursor: r.data.nextCursor } }));
      }
    }
  }

  async function book(booking: BankBookingInput, label: string) {
    if (!detail || busy) return;
    setBusy(true);
    setError(null);
    const r = await bookTransaction(detail.id, booking);
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      toast.error(r.error);
      focusRoot();
      return;
    }
    toast.success(`${label}: boeking ${r.data.booking?.entryNo ?? ''} aangemaakt.`);
    for (const w of r.data.warnings) toast.warning(w.message);
    await afterRemoval(detail.id);
  }

  async function reverse() {
    if (!detail || busy) return;
    setBusy(true);
    setError(null);
    const r = await reverseTransaction(detail.id);
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    toast.success('Boeking tegengeboekt; de transactie staat weer bij onverwerkt.');
    await afterRemoval(detail.id);
  }

  const suggestions = detail?.suggestions.slice(0, 5) ?? [];
  const chosenSuggestion = chosen !== null ? suggestions[chosen] : undefined;
  const needsDifference = !!detail && !!chosenSuggestion && Math.abs(chosenSuggestion.totalCents) !== Math.abs(detail.amountCents);
  const proposal = detail?.ruleProposal ?? null;

  function bookChosen() {
    if (!chosenSuggestion) return;
    void book(
      {
        type: 'match',
        items: chosenSuggestion.items.map((i) => ({ kind: i.kind, id: i.id })),
        difference: needsDifference ? difference : 'leave_open',
        // The difference the user sees on screen, as the explicit amount to write off.
        ...(needsDifference && difference !== 'leave_open' ? { differenceCents: detail.amountCents - chosenSuggestion.totalCents } : {}),
      },
      'Gekoppeld',
    );
  }

  function bookProposal() {
    if (!proposal) return;
    if (proposal.action === 'private') void book({ type: 'private' }, `Regel ${proposal.ruleName}`);
    else if (proposal.ledgerAccountId) void book({ type: 'direct', ledgerAccountId: proposal.ledgerAccountId, vatCodeId: proposal.vatCodeId }, `Regel ${proposal.ruleName}`);
  }

  function openDirect() {
    setDirectAccount(proposal?.action === 'book' && proposal.ledgerAccountId ? proposal.ledgerAccountId : '');
    setDirectVat(proposal?.action === 'book' ? (proposal.vatCodeId ?? '') : '');
    setDirectOpen(true);
  }

  const vatOptions = useMemo(() => {
    const direction = detail && detail.amountCents < 0 ? 'purchase' : 'sales';
    return [{ value: '', label: 'Geen btw' }, ...vatCodes.filter((v) => v.direction === direction).map((v) => ({ value: v.id, label: `${v.code} - ${v.name}` }))];
  }, [detail, vatCodes]);
  const accountOptions = useMemo(() => ledgerAccounts.map((a) => ({ value: a.id, label: `${a.code} - ${a.name}` })), [ledgerAccounts]);

  function submitDirect(accountId: string, vatId: string) {
    if (!accountId) {
      setError('Kies een grootboekrekening.');
      return;
    }
    setDirectOpen(false);
    void book({ type: 'direct', ledgerAccountId: accountId, vatCodeId: vatId || null }, 'Direct geboekt');
  }

  // Keyboard handling. Typing in fields is never intercepted.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape' && directOpen) {
        e.preventDefault();
        setDirectOpen(false);
        focusRoot();
        return;
      }
      if (isEditable(e.target) || directOpen || busy) return;
      const onButton = e.target instanceof HTMLElement && !!e.target.closest('button, a, [role="button"]');
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const handled = () => e.preventDefault();

      if (key === 'ArrowDown' || key === 'j') return handled(), move(1);
      if (key === 'ArrowUp' || key === 'k') return handled(), move(-1);
      if (tab !== 'unprocessed' || !detail) return;
      if (/^[1-5]$/.test(key)) {
        const i = Number(key) - 1;
        if (suggestions[i]) {
          handled();
          setChosen(i);
          setDifference('leave_open');
        }
        return;
      }
      if (key === 'Enter' && !onButton) {
        handled();
        if (chosenSuggestion) bookChosen();
        else if (suggestions.length === 0 && proposal) bookProposal();
        else if (suggestions.length > 0) toast.info('Kies eerst een suggestie met de toetsen 1 tot en met 5.');
        else toast.info('Er is geen voorstel. Boek met p, t, b of d.');
        return;
      }
      if (key === 'p') return handled(), void book({ type: 'private' }, 'Privé');
      if (key === 't') return handled(), void book({ type: 'transfer' }, 'Tussen eigen rekeningen');
      if (key === 'b') return handled(), void book({ type: 'vat_payment' }, 'Btw-betaling');
      if (key === 'd') return handled(), openDirect();
      if (needsDifference && key === 'r') return handled(), setDifference('leave_open');
      if (needsDifference && key === 'v') return handled(), setDifference('payment_difference');
      if (needsDifference && key === 'f') return handled(), setDifference('fx_difference');
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  const unprocessedCount = lists.unprocessed.items.length;

  return (
    <div ref={root} tabIndex={-1} className="flex flex-col gap-4 outline-none" data-testid="process-flow">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1" role="tablist" aria-label="Status">
          <Button type="button" role="tab" aria-selected={tab === 'unprocessed'} variant={tab === 'unprocessed' ? 'default' : 'outline'} onClick={() => void switchTab('unprocessed')}>
            Onverwerkt{tab === 'unprocessed' ? ` (${unprocessedCount}${lists.unprocessed.nextCursor ? '+' : ''})` : ''}
          </Button>
          <Button type="button" role="tab" aria-selected={tab === 'processed'} variant={tab === 'processed' ? 'default' : 'outline'} onClick={() => void switchTab('processed')}>
            Verwerkt
          </Button>
        </div>
        {tab === 'processed' && (
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void switchTab('processed', search);
            }}
          >
            <Input aria-label="Zoeken in verwerkte transacties" placeholder="Zoek op naam, IBAN of omschrijving" value={search} onChange={(e) => setSearch(e.target.value)} className="w-72" />
            <Button type="submit" variant="outline">Zoeken</Button>
          </form>
        )}
      </div>

      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground" data-testid="key-legend">
        <span><Kbd>↑</Kbd> <Kbd>↓</Kbd> of <Kbd>j</Kbd> <Kbd>k</Kbd> vorige/volgende</span>
        <span><Kbd>1</Kbd>-<Kbd>5</Kbd> kies suggestie</span>
        <span><Kbd>Enter</Kbd> boek</span>
        <span><Kbd>p</Kbd> privé</span>
        <span><Kbd>t</Kbd> tussen eigen rekeningen</span>
        <span><Kbd>b</Kbd> btw-betaling</span>
        <span><Kbd>d</Kbd> direct boeken</span>
        <span><Kbd>r</Kbd> <Kbd>v</Kbd> <Kbd>f</Kbd> bij een verschil: restant open, betalingsverschil, koersverschil</span>
        <span><Kbd>Esc</Kbd> sluit formulier</span>
      </p>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <ul role="listbox" aria-label="Transacties" className="max-h-[70vh] divide-y overflow-auto rounded-xl border" data-testid="tx-list">
          {loadingList && <li className="p-4 text-sm text-muted-foreground">Laden...</li>}
          {!loadingList && list.items.length === 0 && (
            <li className="p-4 text-sm text-muted-foreground" data-testid="tx-empty">
              {tab === 'unprocessed' ? 'Alles is verwerkt.' : 'Geen verwerkte transacties gevonden.'}
            </li>
          )}
          {list.items.map((t) => (
            <li
              key={t.id}
              role="option"
              aria-selected={t.id === selectedId}
              data-testid="tx-row"
              data-tx-id={t.id}
              className={`flex cursor-pointer flex-col gap-0.5 px-3 py-2 text-sm ${t.id === selectedId ? 'bg-muted' : 'hover:bg-muted/50'}`}
              onClick={() => select(t.id)}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">{formatDateNl(t.bookingDate)}</span>
                <Amount cents={t.amountCents} />
              </div>
              <div className="truncate font-medium">{t.counterpartyName ?? t.counterpartyIban ?? 'Onbekend'}</div>
              <div className="truncate text-xs text-muted-foreground">{t.description ?? ''}</div>
              {t.ruleProposal && tab === 'unprocessed' && <Badge variant="secondary" className="w-fit">Voorstel: {t.ruleProposal.ruleName}</Badge>}
            </li>
          ))}
        </ul>

        <section aria-label="Details" data-testid="tx-detail" className="rounded-xl border p-4">
          {!selectedId && <p className="text-sm text-muted-foreground">{tab === 'unprocessed' ? 'Geen transacties meer om te verwerken.' : 'Kies een transactie.'}</p>}
          {selectedId && !detail && !error && <p className="text-sm text-muted-foreground">Laden...</p>}
          {detail && (
            <div className="flex flex-col gap-4">
              <header className="flex flex-col gap-1">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-lg font-semibold" data-testid="tx-counterparty">{detail.counterpartyName ?? detail.counterpartyIban ?? 'Onbekende tegenpartij'}</h2>
                  <span className="text-lg" data-testid="tx-amount"><Amount cents={detail.amountCents} /></span>
                </div>
                <p className="text-sm text-muted-foreground">
                  {formatDateNl(detail.bookingDate)} · {detail.bankAccountName}
                  {detail.counterpartyIban ? ` · ${detail.counterpartyIban}` : ''}
                </p>
                {detail.description && <p className="text-sm">{detail.description}</p>}
                {detail.paymentReference && <p className="text-xs text-muted-foreground">Kenmerk: {detail.paymentReference}</p>}
              </header>

              {detail.booking ? (
                <section className="flex flex-col gap-3">
                  <p className="text-sm text-muted-foreground">Boeking {detail.booking.entryNo} van {formatDateNl(detail.booking.date)}: {detail.booking.description}</p>
                  <Table data-testid="journal-entry">
                    <TableHeader>
                      <TableRow>
                        <TableHead>Rekening</TableHead>
                        <TableHead className="text-right">Debet</TableHead>
                        <TableHead className="text-right">Credit</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {detail.booking.lines.map((l, i) => (
                        <TableRow key={`${l.ledgerAccountId}-${i}`} data-testid="journal-line">
                          <TableCell>{l.ledgerAccountCode} {l.ledgerAccountName}</TableCell>
                          <TableCell className="text-right tabular-nums">{l.amountCents > 0 ? formatEuro(l.amountCents) : ''}</TableCell>
                          <TableCell className="text-right tabular-nums">{l.amountCents < 0 ? formatEuro(-l.amountCents) : ''}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                  {!reversing ? (
                    <div><Button type="button" variant="outline" disabled={busy} onClick={() => setReversing(true)}>Tegenboeken</Button></div>
                  ) : (
                    <div className="flex flex-wrap items-end gap-2" data-testid="reverse-form">
                      <p className="text-sm text-muted-foreground">De tegenboeking krijgt de datum van de transactie ({formatDateNl(detail.bookingDate)}); die periode moet open zijn.</p>
                      <Button type="button" variant="destructive" disabled={busy} onClick={() => void reverse()}>Tegenboeking bevestigen</Button>
                      <Button type="button" variant="ghost" onClick={() => setReversing(false)}>Annuleren</Button>
                    </div>
                  )}
                </section>
              ) : (
                <>
                  <section aria-label="Suggesties" className="flex flex-col gap-2">
                    <h3 className="text-sm font-medium">Suggesties</h3>
                    {suggestions.length === 0 && <p className="text-sm text-muted-foreground" data-testid="no-suggestions">Geen openstaande facturen of bonnen die passen.</p>}
                    <ol className="flex flex-col gap-2">
                      {suggestions.map((s, i) => (
                        <li
                          key={s.items.map((x) => x.id).join('+')}
                          data-testid="suggestion"
                          aria-current={chosen === i}
                          className={`flex cursor-pointer gap-3 rounded-lg border p-3 text-sm ${chosen === i ? 'border-primary bg-muted' : ''}`}
                          onClick={() => {
                            setChosen(i);
                            setDifference('leave_open');
                          }}
                        >
                          <Kbd>{i + 1}</Kbd>
                          <div className="flex flex-1 flex-col gap-0.5">
                            {s.items.map((it) => (
                              <div key={it.id}>
                                <span className="font-medium">{it.kind === 'sales_invoice' ? 'Verkoopfactuur' : 'Inkoopstuk'} {it.number ?? 'zonder nummer'}</span>
                                {it.contactName ? ` · ${it.contactName}` : ''} · {formatDateNl(it.date)}
                                {it.dueDate ? ` · vervalt ${formatDateNl(it.dueDate)}` : ''} · openstaand <Amount cents={it.openCents} />
                              </div>
                            ))}
                            {s.items.length > 1 && <div>Totaal <Amount cents={s.totalCents} /></div>}
                            <div className="text-xs text-muted-foreground">Waarom: {s.reasons.map((r) => REASONS[r]).join(', ')}.</div>
                          </div>
                        </li>
                      ))}
                    </ol>
                  </section>

                  {needsDifference && chosenSuggestion && (
                    <fieldset className="flex flex-col gap-1 rounded-lg border p-3 text-sm" data-testid="difference">
                      <legend className="px-1 font-medium">
                        Het bedrag ({formatEuro(Math.abs(detail.amountCents))}) wijkt af van het openstaande bedrag ({formatEuro(Math.abs(chosenSuggestion.totalCents))})
                      </legend>
                      {(Object.keys(DIFFERENCE_LABELS) as Difference[]).map((d) => (
                        <label key={d} className="flex items-center gap-2">
                          <input type="radio" name="difference" checked={difference === d} onChange={() => setDifference(d)} />
                          {DIFFERENCE_LABELS[d]} <Kbd>{d === 'leave_open' ? 'r' : d === 'payment_difference' ? 'v' : 'f'}</Kbd>
                        </label>
                      ))}
                    </fieldset>
                  )}

                  {proposal && (
                    <section className="flex items-center gap-2 rounded-lg border border-dashed p-3 text-sm" data-testid="rule-proposal">
                      <Badge variant="secondary">Regelvoorstel</Badge>
                      <span>
                        Regel &quot;{proposal.ruleName}&quot;:{' '}
                        {proposal.action === 'private' ? 'privé' : `boeken op ${ledgerAccounts.find((a) => a.id === proposal.ledgerAccountId)?.name ?? 'de gekozen rekening'}`}
                        {suggestions.length === 0 ? ' (Enter boekt dit voorstel)' : ''}
                      </span>
                    </section>
                  )}

                  {directOpen && (
                    <form
                      className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2"
                      data-testid="direct-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        submitDirect(directAccount, directVat);
                      }}
                    >
                      <h3 className="text-sm font-medium sm:col-span-2">Direct boeken: typ om te filteren, Enter bevestigt, Esc sluit</h3>
                      <Combobox
                        id="direct-account"
                        label="Grootboekrekening"
                        options={accountOptions}
                        value={directAccount}
                        autoFocus
                        onChange={(v) => {
                          setDirectAccount(v);
                          const def = ledgerAccounts.find((a) => a.id === v)?.defaultVatCodeId;
                          setDirectVat(def && vatOptions.some((o) => o.value === def) ? def : '');
                        }}
                        onCommit={() => setTimeout(() => document.getElementById('direct-vat')?.focus(), 0)}
                      />
                      <Combobox id="direct-vat" label="Btw-code" options={vatOptions} value={directVat} onChange={setDirectVat} onCommit={(v) => submitDirect(directAccount, v)} />
                    </form>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="button" disabled={busy || (!chosenSuggestion && !(suggestions.length === 0 && proposal))} onClick={() => (chosenSuggestion ? bookChosen() : bookProposal())}>
                      Boeken <Kbd>Enter</Kbd>
                    </Button>
                    <Button type="button" variant="outline" disabled={busy} onClick={() => void book({ type: 'private' }, 'Privé')}>Privé <Kbd>p</Kbd></Button>
                    <Button type="button" variant="outline" disabled={busy} onClick={() => void book({ type: 'transfer' }, 'Tussen eigen rekeningen')}>Tussen eigen rekeningen <Kbd>t</Kbd></Button>
                    <Button type="button" variant="outline" disabled={busy} onClick={() => void book({ type: 'vat_payment' }, 'Btw-betaling')}>Btw-betaling <Kbd>b</Kbd></Button>
                    <Button type="button" variant="outline" disabled={busy} onClick={openDirect}>Direct boeken <Kbd>d</Kbd></Button>
                  </div>
                </>
              )}

              {detail.warnings.length > 0 && (
                <ul className="list-disc pl-5 text-sm text-amber-700 dark:text-amber-400" data-testid="tx-warnings">
                  {detail.warnings.map((w, i) => (
                    <li key={`${w.code}-${i}`}>{w.message}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <div className="mt-3"><FormError error={error} /></div>
        </section>
      </div>
    </div>
  );
}
