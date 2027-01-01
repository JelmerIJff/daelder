import '../helpers/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ownerDb } from '../../src/db/admin';
import { renderYearOverviewHtml } from '../../src/lib/pdf/year-overview-html';
import { updateAdministration } from '../../src/services/administration';
import { bookBankTransaction, importBankFile, listBankTransactions } from '../../src/services/bank';
import { closeFiscalYear, closeVatQuarter, getVatQuarter } from '../../src/services/closing';
import { type Ctx, ServiceError } from '../../src/services/context';
import { confirmLedgerImport, uploadLedgerFile } from '../../src/services/ledger-import';
import { createManualEntryDraft, postManualEntry } from '../../src/services/manual-entries';
import { bookPurchaseDocument, registerPrivatePayment, updatePurchaseDocumentDraft, uploadPurchaseDocument } from '../../src/services/purchases';
import { reopenPeriod } from '../../src/services/reopen';
import { getDashboard, getPeriodStatus, getVatReport, getYearOverview } from '../../src/services/reports';
import { closeVatSupplement } from '../../src/services/vat-supplement';
import { ingCsv } from '../helpers/bank';
import { accountId, asOwner, createTenant, ownerUrl, vatCodeId } from '../helpers/db';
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

describe('imported VAT in the reports', () => {
  /** October and November imported with a rubric, a sale in December booked here. */
  const split = async (name: string) => {
    const T = await imported(name, { endDate: '2025-11-30', withRubric: ['2025-02-10', '2025-10-10', '2025-11-12'] });
    await sale(T.ctx, '2025-12-10', 10050);
    return T;
  };
  const Q4 = { year: 2025, quarter: 4 };

  it('the VAT report of a partly imported quarter keeps the imported part apart; the rest is the return', async () => {
    const T = await split('Rapport Q4');
    for (const moment of ['open', 'closed']) {
      const closing = moment === 'open' ? await getVatQuarter(T.ctx, Q4) : await closeVatQuarter(T.ctx, Q4);
      const r = await getVatReport(T.ctx, Q4);
      expect(r, moment).toMatchObject({ rubrics: { '1a': { baseCents: 30050, vatCents: 6311 } }, totalCents: 6311, parts: { '1a': { imported: { baseCents: 20000, vatCents: 4200 } } }, imported: { due5aCents: 4200, input5bCents: 0, totalCents: 4200, message: expect.stringContaining('zit niet in een aangifte die je in Daelder maakt') } });
      for (const [rubric, stored] of Object.entries(closing.vatReturn!.rubrics)) {
        const { quarter, corrections, imported: file } = r.parts[rubric as keyof typeof r.parts];
        for (const c of ['baseCents', 'vatCents'] as const) {
          expect([moment, rubric, c, quarter[c] + corrections[c]]).toEqual([moment, rubric, c, stored.exact[c]]);
          expect(quarter[c] + corrections[c] + file[c]).toBe(r.rubrics[rubric as keyof typeof r.rubrics][c]);
        }
      }
    }
  });

  it('the year is the sum of its quarters, per part', async () => {
    const T = await split('Rapport jaar');
    const sums = async (q: { quarter?: number }) => Object.values((await getVatReport(T.ctx, { year: 2025, ...q })).parts).flatMap((p) => [p.quarter, p.corrections, p.imported].flatMap((a) => [a.baseCents, a.vatCents]));
    const quarters = await Promise.all([1, 2, 3, 4].map((quarter) => sums({ quarter })));
    expect(await sums({})).toEqual(quarters[0]!.map((_, i) => quarters.reduce((a, q) => a + q[i]!, 0)));
    expect((await getVatReport(T.ctx, { year: 2025 })).parts['1a']).toEqual({ quarter: { baseCents: 10050, vatCents: 2111 }, corrections: { baseCents: 0, vatCents: 0 }, imported: { baseCents: 30000, vatCents: 6300 } });
  });

  it('the dashboard and the year overview give what Daelder declares, and the imported part apart', async () => {
    const T = await split('Dashboard en jaaroverzicht');
    const d = await getDashboard(T.ctx, { date: '2025-12-20' });
    expect(d.vat).toMatchObject({ ...Q4, state: 'open', due5aCents: 2111, totalCents: 2111, importedTotalCents: 4200, outsideReturn: { through: '2025-11-30' } });
    // A quarter that was imported as a whole has the figures of the file, and is not open.
    expect(d.previousQuarterVat).toMatchObject({ quarter: 3, state: 'imported', totalCents: 0, importedTotalCents: 0, outsideReturn: null });
    expect((await getDashboard(T.ctx, { date: '2025-04-20' })).previousQuarterVat).toMatchObject({ quarter: 1, state: 'imported', totalCents: 2100, importedTotalCents: 0, outsideReturn: null });

    const o = await getYearOverview(T.ctx, { year: 2025 });
    expect(o.vatQuarters.map((q) => [q.totalCents, q.rubrics['1a'].baseCents, q.importedTotalCents])).toEqual([[2100, 10000, 0], [0, 0, 0], [0, 0, 0], [2111, 10050, 4200]]);
    const html = renderYearOverviewHtml({ ...o, generatedOn: '2026-01-02' });
    expect(html).toMatch(/>geïmporteerd<.*>geïmporteerd<.*>geïmporteerd<.*>open</);
    expect(html).toMatch(/Daarnaast uit de auditfile, niet in het totaal<.*EUR 42,00/);
    expect(html).toContain('Kwartaal 4: De cijfers tot en met 30-11-2025 zitten niet in deze aangifte');
  });

  it('a year without an import says nothing about one, and a quarter before the start is not called open', async () => {
    const T = await createTenant('Halverwege zonder import');
    await updateAdministration(T.ctx, { bookkeepingStartDate: '2025-07-01' });
    const html = renderYearOverviewHtml({ ...(await getYearOverview(T.ctx, { year: 2025 })), generatedOn: '2026-01-02' });
    expect(html).toMatch(/>voor de start<.*>voor de start<.*>open<.*>open</);
    expect(html).not.toMatch(/auditfile|geïmporteerd/);
    expect(await getDashboard(T.ctx, { date: '2025-08-01' })).toMatchObject({ vat: { state: 'open', outsideReturn: null }, previousQuarterVat: { state: 'before_start' } });
  });
});

describe('a correction on a partly imported quarter', () => {
  const Q4 = { year: 2025, quarter: 4 };
  const memo = async (T: Tenant, date: string, vatCents: number) => {
    const [cash, turnover, vat] = await Promise.all(['0510', '8000', '1500'].map((code) => accountId(T.administrationId, code)));
    const base = Math.round(vatCents / 0.21);
    const vatCodeIdV21 = await vatCodeId(T.administrationId, 'V21');
    const d = await createManualEntryDraft(T.ctx, {
      date, description: 'Vergeten omzet', correctsQuarter: Q4,
      lines: [{ ledgerAccountId: cash!, amountCents: base + vatCents }, { ledgerAccountId: turnover!, amountCents: -base, vatCodeId: vatCodeIdV21 }, { ledgerAccountId: vat!, amountCents: -vatCents, vatCodeId: vatCodeIdV21 }],
    });
    return postManualEntry(T.ctx, { id: d.id });
  };

  it('goes into a supplement with only the days after the import, and says so', async () => {
    const T = await imported('Suppletie na import', { endDate: '2025-11-30', withRubric: ['2025-10-10', '2025-11-12'] });
    await sale(T.ctx, '2025-12-10', 10000);
    await closeVatQuarter(T.ctx, { ...Q4, filedOn: '2026-01-20' });
    await memo(T, '2025-12-15', 105000);
    const before = await getVatQuarter(T.ctx, Q4);
    const figures = { priorPayableCents: 2100, payableCents: 105000, vatReturn: { rubrics: { '1a': { exact: { baseCents: 510000, vatCents: 107100 } } }, total: { exactCents: 107100 } } };
    const message = expect.stringMatching(/tot en met 30-11-2025 zitten niet in deze aangifte.*ook bij een suppletie/);
    expect(before).toMatchObject({ outsideReturn: { through: '2025-11-30', message }, openCorrections: { netVatCents: 105000, verdict: 'supplement' }, supplement: figures });
    expect(await closeVatSupplement(T.ctx, Q4)).toMatchObject(figures);
    expect(await getVatQuarter(T.ctx, Q4)).toMatchObject({ outsideReturn: { message }, openCorrections: null, supplements: [figures] });
    // The report over the quarter is still the return, with the imported part apart.
    expect(await getVatReport(T.ctx, Q4)).toMatchObject({ parts: { '1a': { quarter: { vatCents: 2100 }, corrections: { vatCents: 0 }, imported: { vatCents: 4200 } } }, supplements: [{ ...Q4, payableCents: 105000 }] });
  });

  it('a small one goes along in the next return, which the import does not touch', async () => {
    const T = await imported('Correctie na import', { endDate: '2025-11-30', withRubric: ['2025-10-10'] });
    await closeVatQuarter(T.ctx, Q4);
    await memo(T, '2025-12-15', 8400);
    expect(await closeVatQuarter(T.ctx, { year: 2026, quarter: 1, corrections: [{ ...Q4, include: true }] })).toMatchObject({ payableCents: 8400, outsideReturn: null });
    await expect(memo(T, '2025-11-15', 8400)).rejects.toBeInstanceOf(ServiceError);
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
