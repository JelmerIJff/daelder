import '../helpers/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ownerDb } from '../../src/db/admin';
import { updateAdministration } from '../../src/services/administration';
import { bookBankTransaction, importBankFile, listBankTransactions } from '../../src/services/bank';
import { closeFiscalYear, closeVatQuarter, getVatQuarter } from '../../src/services/closing';
import { type Ctx, ServiceError } from '../../src/services/context';
import { confirmLedgerImport, uploadLedgerFile } from '../../src/services/ledger-import';
import { createManualEntryDraft, postManualEntry } from '../../src/services/manual-entries';
import { bookPurchaseDocument, registerPrivatePayment, updatePurchaseDocumentDraft, uploadPurchaseDocument } from '../../src/services/purchases';
import { reopenPeriod } from '../../src/services/reopen';
import { getPeriodStatus } from '../../src/services/reports';
import { ingCsv } from '../helpers/bank';
import { accountId, asOwner, createTenant, ownerUrl } from '../helpers/db';
import { importAuditfile, suggestedMapping } from '../helpers/ledger-import';
import { miniXaf } from '../helpers/mini-xaf';
import { answer, extractorAnswers, pdfBytes } from '../helpers/purchases';
import { completeSeller, dutchCustomer, finalInvoice } from '../helpers/sales';

// An auditfile over a part of a year, or over a whole one: what Daelder closes itself and what the previous package
// did (B39, B40, B76), and what can be booked around the imported period.

type Tenant = Awaited<ReturnType<typeof createTenant>>;

const OPENING: [string, number][] = [['1300', 50000], ['0500', -50000]];

/** A tenant with an auditfile; it has VAT in the month of each date, with a rubric on the line or without. */
async function imported(name: string, o: { startDate?: string; endDate?: string; withRubric?: string[]; withoutRubric?: string[] } = {}): Promise<Tenant> {
  const T = await createTenant(name);
  await importAuditfile(T.ctx, xaf(o), `${name}.xaf`);
  await completeSeller(T.ctx);
  return T;
}

function xaf(o: Parameters<typeof imported>[1] = {}): Uint8Array {
  return miniXaf({
    startDate: o.startDate,
    endDate: o.endDate,
    opening: OPENING,
    vat: true,
    txs: [
      ...(o.withoutRubric ?? []).map((date) => ({ date, lines: [['1300', 24200, 'A'], ['8000', -20000], ['1500', -4200]] as [string, number, string?][] })),
      ...(o.withRubric ?? []).map((date) => ({ date, lines: [['1300', 12100, 'A'], ['8000', -10000, undefined, 'BTW1'], ['1500', -2100]] as [string, number, string?, 'BTW1'?][] })),
    ],
  });
}

const sale = async (ctx: Ctx, invoiceDate: string, amountCents = 10000) => finalInvoice(ctx, (await dutchCustomer(ctx)).id, { invoiceDate, amountCents });

/** The balance of an account over all entries up to and including `date`. */
async function balance(T: Tenant, code: string, date = '9999-12-31'): Promise<number> {
  const r = await asOwner<{ cents: string }>(
    `select coalesce(sum(l.amount_cents), 0)::text as cents from journal_lines l
       join journal_entries e on e.administration_id = l.administration_id and e.id = l.entry_id
       join ledger_accounts a on a.administration_id = l.administration_id and a.id = l.ledger_account_id
      where l.administration_id = $1 and a.code = $2 and e.date <= $3`, [T.administrationId, code, date]);
  return Number(r.rows[0]!.cents);
}

async function linesOf(entryId: string): Promise<Record<string, number>> {
  const r = await asOwner<{ code: string; cents: string }>('select a.code, l.amount_cents::text as cents from journal_lines l join ledger_accounts a on a.id = l.ledger_account_id where l.entry_id = $1 order by a.code', [entryId]);
  return Object.fromEntries(r.rows.map((x) => [x.code, Number(x.cents)]));
}

const setClock = (day: string) => vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T11:00:00Z`) });
afterEach(() => void vi.useRealTimers());

describe('a quarter of which the first part was imported', () => {
  it('has a return over the days after the import, and then the year and the next quarter close', async () => {
    const T = await imported('Deel van Q4', { endDate: '2025-11-30', withoutRubric: ['2025-10-10'], withRubric: ['2025-11-12'] });
    await sale(T.ctx, '2025-12-10', 10050);
    expect(await balance(T, '1500')).toBe(-4200 - 2100 - 2111);

    const open = await getVatQuarter(T.ctx, { year: 2025, quarter: 4 });
    expect(open).toMatchObject({ canClose: true, closed: false, vatReturn: { rubrics: { '1a': { exact: { baseCents: 10050, vatCents: 2111 } } }, total: { exactCents: 2111, roundedCents: 2100 } } });
    await expect(closeFiscalYear(T.ctx, { year: 2025 })).rejects.toThrow('Sluit eerst de btw-kwartalen af: Q4 2025.');
    await expect(closeVatQuarter(T.ctx, { year: 2026, quarter: 1 })).rejects.toThrow('sluit eerst Q4 2025 af');

    const closed = await closeVatQuarter(T.ctx, { year: 2025, quarter: 4 });
    expect(closed).toMatchObject({ closed: true, payableCents: 2100, roundingCents: -11, vatReturn: { total: { exactCents: 2111 } } });
    expect(await linesOf(closed.journalEntryId!)).toEqual({ '1500': 2111, '1550': -2100, '4930': -11 });
    // What the previous package booked on the VAT accounts stays there.
    expect(await balance(T, '1500')).toBe(-4200 - 2100);

    expect(await closeFiscalYear(T.ctx, { year: 2025 })).toMatchObject({ year: 2025, resultCents: 20000 + 10000 + 10050 + 11 });
    expect(await closeVatQuarter(T.ctx, { year: 2026, quarter: 1 })).toMatchObject({ closed: true, payableCents: 0 });
  });
});

describe('a quarter that ends with the import', () => {
  it('is not closed here, and the next one closes as usual', async () => {
    const T = await imported('Tot en met Q3', { endDate: '2025-09-30', withoutRubric: ['2025-08-10'] });
    await sale(T.ctx, '2025-10-10');
    await expect(closeVatQuarter(T.ctx, { year: 2025, quarter: 3 })).rejects.toThrow('Q3 2025 komt uit de auditfile en is al afgesloten');
    expect(await getVatQuarter(T.ctx, { year: 2025, quarter: 3 })).toMatchObject({ state: 'imported', canClose: false, closed: false, vatReturn: null, payableCents: null, blockers: null, outsideReturn: null });
    expect(await closeVatQuarter(T.ctx, { year: 2025, quarter: 4 })).toMatchObject({ state: 'closed', payableCents: 2100, outsideReturn: null });
  });
});

describe('what is said about a quarter that Daelder has in part', () => {
  it('names the last imported day, before and after closing', async () => {
    const T = await imported('Melding import', { endDate: '2025-11-30' });
    const expected = { reason: 'imported', through: '2025-11-30', message: expect.stringContaining('De cijfers tot en met 30-11-2025 zitten niet in deze aangifte') };
    expect((await getVatQuarter(T.ctx, { year: 2025, quarter: 4 })).outsideReturn).toEqual(expected);
    expect((await closeVatQuarter(T.ctx, { year: 2025, quarter: 4 })).outsideReturn).toEqual(expected);
  });

  it('names the day before the start, or before an earlier entry with VAT', async () => {
    const T = await createTenant('Melding start');
    await completeSeller(T.ctx);
    await updateAdministration(T.ctx, { bookkeepingStartDate: '2025-11-15' });
    const q4 = async () => (await getVatQuarter(T.ctx, { year: 2025, quarter: 4 })).outsideReturn;
    expect(await q4()).toMatchObject({ reason: 'before_start', through: '2025-11-14', message: expect.stringContaining('je boekhouding in Daelder begint op 15-11-2025') });
    await sale(T.ctx, '2025-11-10');
    expect(await q4()).toMatchObject({ through: '2025-11-09' });
    await sale(T.ctx, '2025-10-01');
    expect(await q4()).toBeNull();
  });

  it('is in the preview and the result of the import, only for a file that stops inside a quarter and with VAT returns', async () => {
    const warnings = async (name: string, endDate: string, vatPeriod: 'quarter' | 'none' = 'quarter') => {
      const T = await createTenant(name);
      if (vatPeriod === 'none') await updateAdministration(T.ctx, { vatPeriod });
      const preview = await uploadLedgerFile(T.ctx, { filename: 'a.xaf', bytes: miniXaf({ endDate, opening: OPENING, txs: [] }) });
      expect(preview.blockers).toEqual([]);
      const result = await confirmLedgerImport(T.ctx, { documentId: preview.documentId, ...suggestedMapping(preview) });
      return [preview.warnings, result.warnings].map((w) => w.filter((x) => x.includes('twee pakketten')));
    };
    const warning = expect.stringContaining('De aangifte over kwartaal 4 van 2025 stel je daarom samen uit twee pakketten: tot en met 30-11-2025 uit je vorige pakket, vanaf 01-12-2025 uit Daelder.');
    expect(await warnings('Halverwege', '2025-11-30')).toEqual([[warning], [warning]]);
    expect(await warnings('Heel kwartaal', '2025-09-30')).toEqual([[], []]);
    expect(await warnings('Zonder btw', '2025-11-30', 'none')).toEqual([[], []]);
  });
});

describe('the screen and closing go by the same rule', () => {
  /** What closing the quarter does now: null when it closes. */
  const refusal = (ctx: Ctx, year: number, quarter: number) => closeVatQuarter(ctx, { year, quarter }).then(() => null, (e: unknown) => (e as ServiceError).message);

  it('canClose is false wherever closing refuses', async () => {
    const T = await imported('Zelfde regel', { startDate: '2025-02-15', endDate: '2025-11-30' });
    setClock('2025-12-20');
    const seen = [];
    for (const [year, quarter] of [[2024, 4], [2025, 1], [2025, 3], [2025, 4], [2026, 1]] as const) {
      const q = await getVatQuarter(T.ctx, { year, quarter });
      const why = await refusal(T.ctx, year, quarter);
      expect([year, quarter, q.canClose]).toEqual([year, quarter, why === null]);
      seen.push([q.state, why]);
    }
    expect(seen).toEqual([
      ['before_start', expect.stringContaining('voor de startdatum')],
      ['imported', expect.stringContaining('komt uit de auditfile')],
      ['imported', expect.stringContaining('komt uit de auditfile')],
      ['open', expect.stringContaining('het kwartaal is nog niet voorbij')],
      ['open', expect.stringContaining('sluit eerst Q4 2025 af')],
    ]);
    setClock('2026-01-02');
    expect((await getVatQuarter(T.ctx, { year: 2025, quarter: 4 })).canClose).toBe(true);
    expect(await refusal(T.ctx, 2025, 4)).toBeNull();
  });

  it('the year waits for the quarters that closing it asks for', async () => {
    const whole = await imported('Heel jaar');
    const status = await getPeriodStatus(whole.ctx, { year: 2025 });
    expect(status.quarters.map((q) => q.state)).toEqual(['imported', 'imported', 'imported', 'imported']);
    expect(status.quartersToClose).toEqual([]);
    expect(await closeFiscalYear(whole.ctx, { year: 2025 })).toMatchObject({ year: 2025 });
    expect((await getPeriodStatus(whole.ctx, { year: 2025 })).quarters.map((q) => q.state)).toEqual(['imported', 'imported', 'imported', 'imported']);

    const halfway = await createTenant('Halverwege begonnen');
    await updateAdministration(halfway.ctx, { bookkeepingStartDate: '2025-08-15' });
    const at = () => getPeriodStatus(halfway.ctx, { year: 2025 });
    expect((await at()).quarters.map((q) => q.state)).toEqual(['before_start', 'before_start', 'open', 'open']);
    expect((await at()).quartersToClose).toEqual([3, 4]);
    await expect(closeFiscalYear(halfway.ctx, { year: 2025 })).rejects.toThrow('Sluit eerst de btw-kwartalen af: Q3, Q4 2025.');
    for (const quarter of [3, 4]) await closeVatQuarter(halfway.ctx, { year: 2025, quarter });
    expect((await at()).quartersToClose).toEqual([]);
    expect(await closeFiscalYear(halfway.ctx, { year: 2025 })).toMatchObject({ year: 2025 });
  });
});

describe('a partly imported quarter with work left', () => {
  it('waits for the transactions after the import, not for the ones in it', async () => {
    const T = await createTenant('Bank in de import');
    await importBankFile(T.ctx, { filename: 'bank.csv', bytes: ingCsv('NL69TEST0000000098', [{ date: '2025-11-20', amountCents: -1000, name: 'In de import' }, { date: '2025-12-20', amountCents: -1000, name: 'Erna' }]) });
    await importAuditfile(T.ctx, xaf({ endDate: '2025-11-30' }), 'bank.xaf');
    expect((await getVatQuarter(T.ctx, { year: 2025, quarter: 4 })).blockers).toMatchObject({ unprocessedBankTransactions: 1 });
    const { items } = await listBankTransactions(T.ctx, { status: 'all', limit: 100 });
    const book = async (date: string) => bookBankTransaction(T.ctx, { id: items.find((t) => t.bookingDate === date)!.id, booking: { type: 'direct', ledgerAccountId: await accountId(T.administrationId, '4900') } });
    await expect(book('2025-11-20')).rejects.toThrow('Geïmporteerde historie is alleen-lezen');
    await book('2025-12-20');
    await closeVatQuarter(T.ctx, { year: 2025, quarter: 4 });
    expect(await closeFiscalYear(T.ctx, { year: 2025 })).toMatchObject({ year: 2025 });
  });

  it('can be reopened and closed again', async () => {
    const T = await imported('Heropenen', { endDate: '2025-11-30', withRubric: ['2025-10-10'] });
    await sale(T.ctx, '2025-12-10');
    await closeVatQuarter(T.ctx, { year: 2025, quarter: 4 });
    const { db, close } = ownerDb(ownerUrl());
    try {
      await reopenPeriod(db, { administrationId: T.administrationId, email: `${T.userId}@example.test`, reason: 'Vergissing', target: { kind: 'quarter', year: 2025, quarter: 4 }, notFiled: true }, { confirm: true });
    } finally {
      await close();
    }
    expect(await getVatQuarter(T.ctx, { year: 2025, quarter: 4 })).toMatchObject({ state: 'open', canClose: true, payableCents: 2100 });
    expect(await closeVatQuarter(T.ctx, { year: 2025, quarter: 4 })).toMatchObject({ payableCents: 2100 });
  });
});

describe('booking around an imported period', () => {
  const REFUSED = 'Deze datum ligt voor de geïmporteerde periode. Wat daarvoor is gebeurd, zit al in de beginbalans van de auditfile.';

  /** What can be booked on a date of its own, on `date`. The purchase and the bank transaction are stored beforehand. */
  async function bookings(T: Tenant, date: string): Promise<Record<string, () => Promise<unknown>>> {
    const { ctx } = T;
    const purchase = async (invoiceDate: string, tag: string) => {
      extractorAnswers(answer({ invoice_date: invoiceDate, delivery_date: null, due_date: null, invoice_number: `${tag}-${invoiceDate}` }));
      const d = await uploadPurchaseDocument(ctx, { filename: `${tag}-${invoiceDate}.pdf`, bytes: pdfBytes() });
      await updatePurchaseDocumentDraft(ctx, { id: d.id, newSupplier: { companyName: `Leverancier ${tag} ${date}` } });
      return d.id;
    };
    const costs = await accountId(T.administrationId, '4900');
    const equity = await accountId(T.administrationId, '0500');
    const bought = await purchase(date, 'inkoop');
    const paid = await purchase('2026-02-03', `betaald ${date}`);
    await bookPurchaseDocument(ctx, { id: paid });
    const manual = await createManualEntryDraft(ctx, { date, description: 'Memoriaal', lines: [{ ledgerAccountId: costs, amountCents: 100 }, { ledgerAccountId: equity, amountCents: -100 }] });
    const transaction = (await listBankTransactions(ctx, { status: 'all', limit: 100 })).items.find((t) => t.bookingDate === date)!;
    return {
      purchase: () => bookPurchaseDocument(ctx, { id: bought }),
      'private payment': () => registerPrivatePayment(ctx, { id: paid, date }),
      'sales invoice': () => sale(ctx, date),
      'manual entry': () => postManualEntry(ctx, { id: manual.id }),
      'bank transaction': () => bookBankTransaction(ctx, { id: transaction.id, booking: { type: 'direct', ledgerAccountId: costs } }),
    };
  }

  it.each([
    ['a whole year', '2025-01-01', '2025-12-31', '2024-12-31', '2026-01-01'],
    ['a part that starts in the middle of a quarter', '2025-02-15', '2025-11-30', '2025-02-14', '2025-12-01'],
  ])('with an auditfile of %s: nothing before it, everything after it', async (name, startDate, endDate, before, after) => {
    const T = await createTenant(`Rond ${name}`);
    // Stored before the import: a later bank file leaves these days out.
    await importBankFile(T.ctx, { filename: 'bank.csv', bytes: ingCsv('NL69TEST0000000099', [{ date: before, amountCents: -1000, name: 'Ervoor' }, { date: after, amountCents: -1000, name: 'Erna' }]) });
    await importAuditfile(T.ctx, xaf({ startDate, endDate, withoutRubric: ['2025-05-10'] }), 'rond.xaf');
    await completeSeller(T.ctx);
    for (const [what, book] of Object.entries(await bookings(T, before))) {
      const e = await book().then(() => 'booked', (x: unknown) => x);
      expect(e, what).toBeInstanceOf(ServiceError);
      expect([what, (e as ServiceError).code, (e as ServiceError).message, (e as ServiceError).details]).toEqual([what, 'validation', REFUSED, [{ code: 'before_imported_period', message: REFUSED }]]);
    }
    for (const [what, book] of Object.entries(await bookings(T, after))) expect(await book().then(() => 'booked', (x: unknown) => x), what).toBe('booked');
    // The start of the bookkeeping did not move back, so no year before it has to be closed.
    for (const quarter of [1, 2, 3, 4]) if (quarter === 4 && endDate < '2025-12-31') await closeVatQuarter(T.ctx, { year: 2025, quarter });
    expect(await closeFiscalYear(T.ctx, { year: 2025 })).toMatchObject({ year: 2025 });
  });
});
