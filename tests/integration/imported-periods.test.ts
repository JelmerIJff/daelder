import '../helpers/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type PriorRubrics } from '../../src/core/prior-figures';
import { perRubric, returnOfParts } from '../../src/core/vat-closing';
import { ownerDb } from '../../src/db/admin';
import { renderYearOverviewHtml } from '../../src/lib/pdf/year-overview-html';
import { updateAdministration } from '../../src/services/administration';
import { bookBankTransaction, confirmRuleProposals, createBookingRule, getBankTransaction, importBankFile, listBankAccounts, listBankTransactions, markBankTransactionDuplicate } from '../../src/services/bank';
import { getBankRound } from '../../src/services/bank-round';
import { closeFiscalYear, closeVatQuarter, getVatQuarter, setOwnVatHandled } from '../../src/services/closing';
import { type Ctx, ServiceError } from '../../src/services/context';
import { reverseJournalEntry } from '../../src/services/journal';
import { confirmLedgerImport, uploadLedgerFile } from '../../src/services/ledger-import';
import { createManualEntryDraft, getManualEntry, postManualEntry, reverseManualEntry, updateManualEntryDraft } from '../../src/services/manual-entries';
import { bookPurchaseDocument, getPurchaseDocument, registerPrivatePayment, updatePurchaseDocumentDraft, uploadPurchaseDocument } from '../../src/services/purchases';
import { reopenPeriod } from '../../src/services/reopen';
import { getDashboard, getIcpList, getPeriodStatus, getVatReport, getWorkCounts, getYearOverview } from '../../src/services/reports';
import { createCreditNoteDraft, createSalesInvoiceDraft, finalizeSalesInvoice, getSalesInvoice, updateSalesInvoiceDraft } from '../../src/services/sales-invoices';
import { closeVatSupplement } from '../../src/services/vat-supplement';
import { ingCsv } from '../helpers/bank';
import { accountId, asOwner, createTenant, inAppTransaction, ownerUrl, vatCodeId } from '../helpers/db';
import { insertEarly } from '../helpers/early-entry';
import { importAuditfile, suggestedMapping } from '../helpers/ledger-import';
import { miniXaf } from '../helpers/mini-xaf';
import { startWith, typedInvoice } from '../helpers/opening-balance';
import { closeSplitQuarter, priorFigures, storeReturn } from '../helpers/prior-figures';
import { answer, extractorAnswers, pdfBytes } from '../helpers/purchases';
import { completeSeller, dutchCustomer, finalInvoice } from '../helpers/sales';

// An auditfile over a part of a year, or over a whole one: what Daelder closes itself and what the previous package
// did (B258, B259), and what can be booked around the imported period.

type Tenant = Awaited<ReturnType<typeof createTenant>>;

const OPENING: [string, number][] = [['1300', 50000], ['0500', -50000]];

/** A tenant with an auditfile; it has VAT in the month of each date, with a rubric on the line or without. */
async function imported(name: string, o: { startDate?: string; endDate?: string; withRubric?: string[]; withoutRubric?: string[]; eu?: string[]; sales?: [date: string, vatCents: number][] } = {}): Promise<Tenant> {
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
      ...(o.eu ?? []).map((date) => ({ date, lines: [['1300', 30000, 'A'], ['8000', -30000, undefined, 'BTW2']] as [string, number, string?, 'BTW2'?][] })),
      ...(o.sales ?? []).map(([date, vat]) => ({ date, lines: [['1300', Math.round(vat / 0.21) + vat, 'A'], ['8000', -Math.round(vat / 0.21), undefined, 'BTW1'], ['1500', -vat]] as [string, number, string?, 'BTW1'?][] })),
      ...(o.withRubric ?? []).map((date) => ({ date, lines: [['1300', 12100, 'A'], ['8000', -10000, undefined, 'BTW1'], ['1500', -2100]] as [string, number, string?, 'BTW1'?][] })),
    ],
  });
}

const sale = async (ctx: Ctx, invoiceDate: string, amountCents = 10000) => finalInvoice(ctx, (await dutchCustomer(ctx)).id, { invoiceDate, amountCents });

/** Where a balance on the VAT accounts after a split quarter comes from, and what to do. */
const BALANCE_CAUSES = 'Dat is btw van eerdere kwartalen, of btw van de geïmporteerde dagen die je al zelf naar Btw-afdracht hebt geboekt. Is het het laatste, boek je eigen overboeking dan tegen. Anders boek je het saldo met een memoriaalboeking zonder btw-codes naar Btw-afdracht.';

/** Why a bank transaction from before the first day that takes entries cannot be booked (B271). */
const FROM_BEFORE_START = (day: string) => `Deze transactie is van voor ${day}. Ze zit al in je vorige pakket of in je beginbalans.`;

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

/** A posted memoriaal entry without VAT codes. */
async function memorial(T: Tenant, date: string, lines: [account: string, cents: number][]) {
  const d = await createManualEntryDraft(T.ctx, { date, description: 'Memoriaal', lines: await Promise.all(lines.map(async ([code, amountCents]) => ({ ledgerAccountId: await accountId(T.administrationId, code), amountCents }))) });
  return postManualEntry(T.ctx, { id: d.id });
}

/** A draft memoriaal entry with a sale of EUR 100 at 21%. */
async function vatMemoDraft(T: Tenant, date: string): Promise<string> {
  const [cash, turnover, vat, V21] = [await accountId(T.administrationId, '0510'), await accountId(T.administrationId, '8000'), await accountId(T.administrationId, '1500'), await vatCodeId(T.administrationId, 'V21')];
  return (await createManualEntryDraft(T.ctx, { date, description: 'Omzet', lines: [{ ledgerAccountId: cash, amountCents: 12100 }, { ledgerAccountId: turnover, amountCents: -10000, vatCodeId: V21 }, { ledgerAccountId: vat, amountCents: -2100, vatCodeId: V21 }] })).id;
}

/** A draft purchase document on a date. */
async function purchaseDraft(ctx: Ctx, date: string): Promise<string> {
  extractorAnswers(answer({ invoice_date: date, delivery_date: null, due_date: null, invoice_number: `F-${date}` }));
  const d = await uploadPurchaseDocument(ctx, { filename: `${date}.pdf`, bytes: pdfBytes() });
  return (await updatePurchaseDocumentDraft(ctx, { id: d.id, newSupplier: { companyName: `Leverancier ${date}` } })).id;
}

async function reopen(T: Tenant, target: Parameters<typeof reopenPeriod>[1]['target']) {
  const { db, close } = ownerDb(ownerUrl());
  try {
    return await reopenPeriod(db, { administrationId: T.administrationId, email: `${T.userId}@example.test`, reason: 'Vergissing', target, notFiled: true }, { confirm: true });
  } finally {
    await close();
  }
}

const setClock = (day: string) => vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T11:00:00Z`) });
afterEach(() => void vi.useRealTimers());

describe('a quarter of which the first part was imported', () => {
  it('has a return over the whole quarter, and then the year and the next quarter close', async () => {
    const T = await imported('Deel van Q4', { endDate: '2025-11-30', withoutRubric: ['2025-10-10'], withRubric: ['2025-11-12'] });
    await sale(T.ctx, '2025-12-10', 10050);
    expect(await balance(T, '1500')).toBe(-4200 - 2100 - 2111);

    const open = await getVatQuarter(T.ctx, { year: 2025, quarter: 4 });
    expect(open).toMatchObject({ canClose: true, closed: false, vatReturn: { rubrics: { '1a': { exact: { baseCents: 20050, vatCents: 4211 } } }, total: { exactCents: 4211, roundedCents: 4200 } } });
    await expect(closeFiscalYear(T.ctx, { year: 2025 })).rejects.toThrow('Sluit eerst de btw-kwartalen af: Q4 2025.');
    await expect(closeVatQuarter(T.ctx, { year: 2026, quarter: 1 })).rejects.toThrow('sluit eerst Q4 2025 af');

    const closed = await closeSplitQuarter(T.ctx, { year: 2025, quarter: 4 });
    expect(closed).toMatchObject({ closed: true, payableCents: 4200, roundingCents: -11, vatReturn: { total: { exactCents: 4211 } } });
    expect(await linesOf(closed.journalEntryId!)).toEqual({ '1500': 4211, '1550': -4200, '4930': -11 });
    // What the auditfile has there without a rubric is not in the figures, and stays.
    expect(await balance(T, '1500')).toBe(-4200);

    expect(await closeFiscalYear(T.ctx, { year: 2025 })).toMatchObject({ year: 2025, resultCents: 20000 + 10000 + 10050 + 11 });
    expect(await closeVatQuarter(T.ctx, { year: 2026, quarter: 1 })).toMatchObject({ closed: true, payableCents: 0 });
  });

  it('leaves the imported VAT of earlier quarters on the VAT accounts, for a manual entry without VAT codes to Btw-afdracht', async () => {
    const T = await imported('Saldo van de import', { endDate: '2025-11-30', withRubric: ['2025-08-10', '2025-10-10', '2025-11-12'] });
    await sale(T.ctx, '2025-12-10');
    const closed = await closeSplitQuarter(T.ctx, { year: 2025, quarter: 4 });
    const LEFT = `Er staat nog een saldo op Te betalen btw of Te vorderen btw. ${BALANCE_CAUSES}`;
    expect(closed.outsideReturn!.message).toBe(`De cijfers tot en met 30-11-2025 komen uit je vorige pakket en zitten in deze aangifte. ${LEFT}`);
    expect([await balance(T, '1500'), await balance(T, '1550')]).toEqual([-2100, -6300]);
    await memorial(T, '2026-01-20', [['1500', 2100], ['1550', -2100]]);
    expect([await balance(T, '1500'), await balance(T, '1550')]).toEqual([0, -8400]);
    expect((await getVatQuarter(T.ctx, { year: 2025, quarter: 4 })).outsideReturn!.message).not.toContain(LEFT);
    await sale(T.ctx, '2026-02-10');
    const q1 = { year: 2026, quarter: 1 };
    expect((await getVatQuarter(T.ctx, q1)).blockers).toMatchObject({ vatAccountsMismatch: false });
    expect(await closeVatQuarter(T.ctx, q1)).toMatchObject({ closed: true, payableCents: 2100 });
  });

  it('closes, and so does the year, with a draft purchase document dated inside the import', async () => {
    const T = await imported('Concept in de import', { endDate: '2025-11-30' });
    await purchaseDraft(T.ctx, '2025-11-12');
    expect(await getVatQuarter(T.ctx, { year: 2025, quarter: 4 })).toMatchObject({ canClose: true, blockers: { draftPurchaseDocuments: 0 } });
    expect(await closeSplitQuarter(T.ctx, { year: 2025, quarter: 4 })).toMatchObject({ closed: true });
    expect(await closeFiscalYear(T.ctx, { year: 2025 })).toMatchObject({ year: 2025 });
  });
});

describe('the figures of the previous package in the return of a split quarter (B268)', () => {
  const Q4 = { year: 2025, quarter: 4 };
  const accounts = async (T: Tenant) => [await balance(T, '1500'), await balance(T, '1400'), await balance(T, '1550')];
  const split = async (name: string) => {
    const T = await imported(name, { endDate: '2025-11-30', withRubric: ['2025-10-10', '2025-11-12'] });
    await sale(T.ctx, '2025-12-10', 10050);
    return T;
  };

  it('proposes what the auditfile has, and closing with it leaves the VAT accounts at 0', async () => {
    const T = await split('Voorstel overnemen');
    const open = await getVatQuarter(T.ctx, Q4);
    expect(open.prior).toMatchObject({ through: '2025-11-30', proposal: true, source: 'auditfile', rubrics: { '1a': { baseCents: 20000, vatCents: 4200 }, '5b': { vatCents: 0 } }, due5aCents: 4200, input5bCents: 0, totalCents: 4200, onVatAccounts: { dueCents: 4200, deductibleCents: 0 }, warning: null });
    const closed = await closeSplitQuarter(T.ctx, Q4);
    // EUR 63.11 in all: rounded once, after adding.
    expect(closed).toMatchObject({ payableCents: 6300, roundingCents: -11, prior: { proposal: false, source: 'auditfile', totalCents: 4200, warning: null }, parts: { '1a': { quarter: { baseCents: 10050, vatCents: 2111 } } } });
    expect(closed.vatReturn).toEqual(open.vatReturn);
    expect(await linesOf(closed.journalEntryId!)).toEqual({ '1500': 6311, '1550': -6300, '4930': -11 });
    expect(await accounts(T)).toEqual([0, 0, -6300]);
  });

  it('says before and after closing that VAT of the imported days was transferred already, until that entry is reversed', async () => {
    const T = await imported('Zelf al overgeboekt', { endDate: '2025-11-30', withRubric: ['2025-11-12'] });
    expect((await getVatQuarter(T.ctx, Q4)).outsideReturn!.message).not.toContain('nog een saldo');
    const own = await memorial(T, '2025-12-05', [['1500', 2100], ['1550', -2100]]);
    expect((await getVatQuarter(T.ctx, Q4)).outsideReturn!.message).toContain(`Na het afsluiten staat er nog een saldo op Te betalen btw of Te vorderen btw. ${BALANCE_CAUSES}`);
    const closed = await closeSplitQuarter(T.ctx, Q4);
    expect(closed).toMatchObject({ payableCents: 2100, outsideReturn: { message: expect.stringContaining(`Er staat nog een saldo op Te betalen btw of Te vorderen btw. ${BALANCE_CAUSES}`) } });
    expect(await accounts(T)).toEqual([2100, 0, -4200]);
    await reverseManualEntry(T.ctx, { id: own.id, date: '2026-01-20' });
    expect(await accounts(T)).toEqual([0, 0, -2100]);
    expect((await getVatQuarter(T.ctx, Q4)).outsideReturn!.message).not.toContain('nog een saldo');
  });

  it('takes other figures, and then the VAT accounts hold what the auditfile has more', async () => {
    const T = await split('Andere cijfers');
    const prior = await priorFigures(T.ctx, Q4, { '1a': { baseCents: 20000, vatCents: 4000 }, '5b': { baseCents: 0, vatCents: 1050 } });
    // The figures can still change, so nothing is said about a balance yet.
    expect((await getVatQuarter(T.ctx, Q4)).outsideReturn).not.toHaveProperty('balanceLeft');
    const closed = await closeVatQuarter(T.ctx, { ...Q4, prior });
    expect(closed).toMatchObject({ payableCents: 5000, prior: { source: 'entered', rubrics: prior, totalCents: 2950, warning: expect.stringContaining('EUR 40,00 verschuldigde btw en EUR 10,50 voorbelasting') }, vatReturn: { total: { exactCents: 5061 } } });
    expect(closed.outsideReturn).toMatchObject({
      balanceLeft: true,
      message: expect.stringContaining('Er staat nog een saldo op Te betalen btw of Te vorderen btw: de btw in de cijfers van je vorige pakket is anders dan wat de auditfile in die dagen op de btw-rekeningen zette. Zoek in je vorige pakket uit waar dat verschil vandaan komt'),
    });
    expect(await accounts(T)).toEqual([-200, -1050, -5000]);

    const r = await getVatReport(T.ctx, Q4);
    expect(r).toMatchObject({ totalCents: 6311, declared: { due5aCents: 6111, input5bCents: 1050, totalCents: 5061 }, imported: { totalCents: 4200 }, prior: [{ proposal: false, totalCents: 2950, message: expect.stringContaining('andere cijfers dan in de auditfile: EUR 29,50 te betalen in plaats van EUR 42,00 te betalen') }] });
    expect((await getDashboard(T.ctx, { date: '2025-12-20' })).vat).toMatchObject({ totalCents: 5061, importedTotalCents: 0 });
    const overview = await getYearOverview(T.ctx, { year: 2025 });
    expect(overview.vatQuarters.map((q) => q.priorMessage)).toEqual([null, null, null, r.prior[0]!.message]);
    expect(renderYearOverviewHtml({ ...overview, generatedOn: '2026-01-02' })).toContain('andere cijfers dan in de auditfile');
    // A period with a part of those days cannot divide the figures.
    const november = await getVatReport(T.ctx, { from: '2025-11-01', to: '2025-12-31' });
    expect(november).toMatchObject({ declared: { totalCents: 2111 }, prior: [] });
    expect(november.notices).toContainEqual({ code: 'prior_left_out', message: expect.stringContaining('Kies het hele kwartaal') });
  });

  it('refuses to close without the figures, with invalid ones, and with figures for a quarter without imported days', async () => {
    const T = await split('Cijfers verplicht');
    await expect(closeVatQuarter(T.ctx, Q4)).rejects.toMatchObject({ code: 'validation', message: expect.stringContaining('Vul bij het afsluiten de cijfers van je vorige pakket over die dagen in') });
    const prior = await priorFigures(T.ctx, Q4);
    const { '1a': _, ...incomplete } = prior;
    for (const wrong of [incomplete as PriorRubrics, { ...prior, '5b': { baseCents: 100, vatCents: 0 } }, { ...prior, '3b': { baseCents: 0, vatCents: 100 } }, { ...prior, '1a': { baseCents: 0.5, vatCents: 0 } }]) {
      await expect(closeVatQuarter(T.ctx, { ...Q4, prior: wrong })).rejects.toMatchObject({ code: 'validation', message: 'Ongeldige invoer.' });
    }
    expect(await getVatQuarter(T.ctx, Q4)).toMatchObject({ state: 'open' });
    await closeVatQuarter(T.ctx, { ...Q4, prior });
    expect((await getVatQuarter(T.ctx, { year: 2026, quarter: 1 })).prior).toBeNull();
    await expect(closeVatQuarter(T.ctx, { year: 2026, quarter: 1, prior })).rejects.toThrow('Van Q1 2026 komen geen dagen uit een auditfile');
  });

  it('a quarter that was closed before these figures counted keeps its return and its text', async () => {
    const T = await split('Van voor de regel');
    const { parts } = await getVatQuarter(T.ctx, Q4);
    const vatReturn = returnOfParts(parts!, perRubric(() => ({ baseCents: 0, vatCents: 0 })));
    expect(await inAppTransaction(T, async (c) => void (await storeReturn(c, T, { ...Q4, rubrics: { ...vatReturn, roundingCents: -11, parts }, payableCents: 2100, lines: [['1500', 2111], ['1550', -2100], ['4930', -11]] })))).toBeUndefined();
    const closed = await getVatQuarter(T.ctx, Q4);
    expect(closed).toMatchObject({ state: 'closed', payableCents: 2100, prior: null, outsideReturn: { message: expect.stringMatching(/^De cijfers tot en met 30-11-2025 zitten niet in deze aangifte.*Boek dat saldo met een memoriaalboeking/) } });
    expect(await getVatReport(T.ctx, Q4)).toMatchObject({ declared: { totalCents: 2111 }, prior: [], imported: { totalCents: 4200, message: expect.stringContaining('zit niet in een aangifte die je in Daelder maakt') } });
    expect((await getDashboard(T.ctx, { date: '2025-12-20' })).vat).toMatchObject({ totalCents: 2111, importedTotalCents: 4200 });
    // Opened again, it takes the figures.
    await reopen(T, { kind: 'quarter', ...Q4 });
    expect(await closeSplitQuarter(T.ctx, Q4)).toMatchObject({ payableCents: 6300 });
    expect(await accounts(T)).toEqual([0, 0, -6300]);
  });
});

describe('VAT of its own in a quarter that the previous package filed', () => {
  const q1 = { year: 2025, quarter: 1 };
  const own = (T: Tenant, date: string, lines: [string, number, ('base' | 'vat' | 'input')?][]) => insertEarly(T, { date, lines });
  const purchase: [string, number, 'input'?][] = [['4900', 100000], ['1400', 21000, 'input'], ['0520', -121000]];

  it('is named at the quarter and at the year, with what to do, and holds nothing up', async () => {
    const T = await imported('Eigen btw in Q1', { startDate: '2025-02-15', endDate: '2025-11-30', withRubric: ['2025-03-10'] });
    const at = async () => [(await getVatQuarter(T.ctx, q1)).ownVatNotDeclared, (await getPeriodStatus(T.ctx, { year: 2025 })).warnings.filter((w) => w.startsWith('Kwartaal'))];
    expect(await at()).toEqual([null, []]);
    await own(T, '2025-01-09', [['4900', 500], ['0520', -500]]);
    // A transfer to Btw-afdracht is about an earlier return.
    await own(T, '2025-01-09', [['1500', 700], ['1550', -700]]);
    expect(await at()).toEqual([null, []]);

    const id = await own(T, '2025-01-10', purchase);
    const message = expect.stringContaining('In dit kwartaal staat 1 boeking van jezelf met btw, per saldo EUR 210,00 terug.');
    const q = await getVatQuarter(T.ctx, q1);
    expect(q).toMatchObject({ state: 'imported', canClose: false, blockers: null, outsideReturn: null, ownVatNotDeclared: { count: 1, netVatCents: -21000, message } });
    expect((await getPeriodStatus(T.ctx, { year: 2025 })).warnings).toContain(`Kwartaal 1: ${q.ownVatNotDeclared!.message}`);
    expect((await getVatQuarter(T.ctx, { year: 2025, quarter: 2 })).ownVatNotDeclared).toBeNull();
    // Without a rubric, on a VAT account, next to an entry that has one.
    await own(T, '2025-01-11', [['1100', 12100], ['8000', -10000], ['1500', -2100]]);
    expect((await getVatQuarter(T.ctx, q1)).ownVatNotDeclared).toMatchObject({ count: 2, netVatCents: -18900 });

    await closeSplitQuarter(T.ctx, { year: 2025, quarter: 4 });
    expect(await closeFiscalYear(T.ctx, { year: 2025 })).toMatchObject({ year: 2025 });
    expect((await at())[1]).toHaveLength(1);
    expect(id).toBeTruthy();
  });

  it('leaves out an entry that was reversed in the same quarter', async () => {
    const T = await imported('Eigen btw tegengeboekt', { startDate: '2025-02-15', endDate: '2025-11-30' });
    const id = await own(T, '2025-01-10', purchase);
    await reverseJournalEntry(T.ctx, { entryId: id, date: '2025-01-10' });
    expect((await getVatQuarter(T.ctx, q1)).ownVatNotDeclared).toBeNull();
  });
});

describe('own VAT in an imported quarter that was dealt with (B266)', () => {
  const Q1 = { year: 2025, quarter: 1 };
  const START = '2025-01-01';
  const INSERT = `insert into own_vat_settlements (administration_id, period_start, period_end, handled, entry_count, net_vat_cents, created_via) values ($1, $2, $3, true, 1, 100, 'ui')`;
  const own = (T: Tenant, date: string) => insertEarly(T, { date, lines: [['4900', 100000], ['1400', 21000, 'input'], ['0520', -121000]] });
  const ownVat = async (T: Tenant) => (await getVatQuarter(T.ctx, Q1)).ownVatNotDeclared;
  const yearWarnings = async (T: Tenant) => (await getPeriodStatus(T.ctx, { year: 2025 })).warnings;
  const withOwnVat = async (name: string) => {
    const T = await imported(name, { startDate: '2025-02-15', endDate: '2025-11-30' });
    await own(T, '2025-01-10');
    return T;
  };

  it('is no warning any more, until the entries change or the user takes it back', async () => {
    const T = await withOwnVat('Eigen btw afgehandeld');
    const open = (await ownVat(T))!;
    expect(open.handled).toBeNull();
    expect(await yearWarnings(T)).toEqual([`Kwartaal 1: ${open.message}`]);

    const handled = { at: expect.stringMatching(/^\d{4}-\d\d-\d\d$/), by: expect.any(String), note: 'Verbeterd in de aangifte van Q4' };
    const r = await setOwnVatHandled(T.ctx, { periodStart: START, handled: true, note: '  Verbeterd in de aangifte van Q4 ' });
    expect(r.ownVatNotDeclared).toMatchObject({ count: 1, netVatCents: -21000, handled });
    expect(await ownVat(T)).toEqual(r.ownVatNotDeclared);
    expect(r.ownVatNotDeclared!.message).toMatch(/^In dit kwartaal staat 1 boeking .* Afgehandeld op \d\d-\d\d-\d{4} door .+\. Notitie: Verbeterd in de aangifte van Q4$/);
    expect(await yearWarnings(T)).toEqual([]);

    // Another entry, and then the same number with another balance: what was recorded is about something else.
    const second = await own(T, '2025-01-11');
    expect(await ownVat(T)).toMatchObject({ count: 2, netVatCents: -42000, handled: null });
    expect(await yearWarnings(T)).toHaveLength(1);
    await setOwnVatHandled(T.ctx, { periodStart: START, handled: true });
    expect(await ownVat(T)).toMatchObject({ count: 2, handled: { note: null } });
    await reverseJournalEntry(T.ctx, { entryId: second, date: '2025-01-11' });
    expect(await ownVat(T)).toMatchObject({ count: 1, netVatCents: -21000, handled: null });

    await setOwnVatHandled(T.ctx, { periodStart: START, handled: true });
    expect(await yearWarnings(T)).toEqual([]);
    expect((await setOwnVatHandled(T.ctx, { periodStart: START, handled: false })).ownVatNotDeclared).toMatchObject({ handled: null, message: open.message });
    expect(await yearWarnings(T)).toEqual([`Kwartaal 1: ${open.message}`]);
  });

  it('is refused for another quarter, for another day and without own VAT', async () => {
    const T = await withOwnVat('Eigen btw geweigerd');
    const set = (periodStart: string, handled = true) => setOwnVatHandled(T.ctx, { periodStart, handled });
    await expect(set('2025-10-01')).rejects.toMatchObject({ code: 'validation', message: expect.stringContaining('Q4 2025 komt niet uit de auditfile.') });
    await expect(set('2025-01-02')).rejects.toMatchObject({ code: 'validation' });
    await expect(set('2025-04-01')).rejects.toMatchObject({ code: 'validation', message: expect.stringContaining('In Q2 2025 staan geen boekingen van jezelf met btw.') });
    await expect(setOwnVatHandled(T.ctx, { periodStart: START, handled: true, note: 'x'.repeat(501) })).rejects.toMatchObject({ code: 'validation' });
    expect((await asOwner('select 1 from own_vat_settlements where administration_id = $1', [T.administrationId])).rowCount).toBe(0);
  });

  it('the database takes an imported quarter only, and changes or deletes no row', async () => {
    const T = await withOwnVat('Eigen btw in de database');
    const insert = (from: string, to: string) => asOwner(INSERT, [T.administrationId, from, to]);
    await expect(insert('2025-10-01', '2025-12-31')).rejects.toThrow(/auditfile closed/);
    await expect(insert('2025-01-01', '2025-02-28')).rejects.toThrow(/per calendar quarter/);
    await expect(insert('2025-02-01', '2025-04-30')).rejects.toThrow(/per calendar quarter/);
    await insert('2025-01-01', '2025-03-31');
    await expect(asOwner('update own_vat_settlements set handled = false where administration_id = $1', [T.administrationId])).rejects.toThrow(/immutable/);
    await expect(asOwner('delete from own_vat_settlements where administration_id = $1', [T.administrationId])).rejects.toThrow(/immutable/);
    const start = await createTenant('Eigen btw bij een beginbalans');
    await startWith(start.ctx, 2026, { '1000': 100, '0500': -100 });
    await expect(asOwner(INSERT, [start.administrationId, '2025-10-01', '2025-12-31'])).rejects.toThrow(/auditfile closed/);
  });

  it('keeps two administrations apart', async () => {
    const [A, B] = [await withOwnVat('Eigen btw A'), await withOwnVat('Eigen btw B')];
    await setOwnVatHandled(A.ctx, { periodStart: START, handled: true });
    expect([(await ownVat(A))!.handled !== null, (await ownVat(B))!.handled]).toEqual([true, null]);
    const as = { userId: B.userId, administrationId: B.administrationId };
    expect(await inAppTransaction(as, async (c) => expect((await c.query('select 1 from own_vat_settlements')).rowCount).toBe(0))).toBeUndefined();
    expect((await inAppTransaction(as, async (c) => void (await c.query(INSERT, [A.administrationId, '2025-01-01', '2025-03-31']))))?.message).toMatch(/outside the active administration/);
  });
});

describe('a year of which a part was imported', () => {
  const WARNING = 'Het laatste deel van dit boekjaar komt uit de auditfile. Na het afsluiten kan dit boekjaar niet meer worden heropend.';
  const NOT_REOPENED = 'Boekjaar 2025 is geïmporteerd uit een ander pakket en kan niet worden heropend. Corrigeer in een open periode.';
  const warnings = async (T: Tenant, year = 2025) => (await getPeriodStatus(T.ctx, { year })).warnings;

  it('can be reopened when 31 December is not imported; the imported days and the closed quarter stay closed (B269)', async () => {
    const T = await imported('Eerste deel van het jaar', { endDate: '2025-11-30', withRubric: ['2025-03-10'] });
    await memorial(T, '2025-12-10', [['4900', 700], ['0500', -700]]);
    expect(await warnings(T)).toEqual([]);
    await closeSplitQuarter(T.ctx, { year: 2025, quarter: 4 });
    const closed = await closeFiscalYear(T.ctx, { year: 2025 });
    await expect(memorial(T, '2025-12-11', [['4900', 100], ['0500', -100]])).rejects.toThrow();

    expect(await reopen(T, { kind: 'year', year: 2025 })).toMatchObject({ confirmed: true });
    const status = await getPeriodStatus(T.ctx, { year: 2025 });
    expect([status.yearClosed, status.quarters[3]!.vatLocked, status.quarters.map((q) => q.state)]).toEqual([null, true, ['imported', 'imported', 'imported', 'closed']]);
    await memorial(T, '2025-12-11', [['4900', 100], ['0500', -100]]);
    await expect(memorial(T, '2025-11-30', [['4900', 100], ['0500', -100]])).rejects.toThrow('Geïmporteerde historie is alleen-lezen');
    await expect(sale(T.ctx, '2025-11-30')).rejects.toThrow('Geïmporteerde historie is alleen-lezen');
    const again = await closeFiscalYear(T.ctx, { year: 2025 });
    expect(again.resultCents).toBe(closed.resultCents - 100);
  });

  it('cannot be reopened when 31 December is imported, and says so before it is closed', async () => {
    const T = await imported('Laatste deel van het jaar', { startDate: '2025-02-15', endDate: '2025-12-31' });
    expect([await warnings(T), await warnings(T, 2026)]).toEqual([[WARNING], []]);
    await closeFiscalYear(T.ctx, { year: 2025 });
    expect(await warnings(T)).toEqual([]);
    await expect(reopen(T, { kind: 'year', year: 2025 })).rejects.toThrow(NOT_REOPENED);
    await expect(asOwner(`update fiscal_year_closings set reopened_at = now(), reopened_by_user_id = $2, reopen_reason = 'x' where administration_id = $1`, [T.administrationId, T.userId])).rejects.toThrow(/imported ledger history/);
  });

  it('nor can the year before an opening balance', async () => {
    const T = await createTenant('Jaar voor de beginbalans');
    await startWith(T.ctx, 2026, { '1000': 100, '0500': -100 });
    await expect(reopen(T, { kind: 'year', year: 2025 })).rejects.toThrow(NOT_REOPENED);
  });

  it('a year that was imported as a whole, or has no import, does not say so', async () => {
    expect(await warnings(await imported('Heel het jaar'))).toEqual([]);
    expect(await warnings(await createTenant('Geen import'))).toEqual([]);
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

  it('the VAT report of a partly imported quarter keeps the imported part apart; declared is the return', async () => {
    const T = await split('Rapport Q4');
    for (const moment of ['open', 'closed']) {
      const closing = moment === 'open' ? await getVatQuarter(T.ctx, Q4) : await closeSplitQuarter(T.ctx, Q4);
      const r = await getVatReport(T.ctx, Q4);
      expect(r, moment).toMatchObject({ rubrics: { '1a': { baseCents: 30050, vatCents: 6311 } }, totalCents: 6311, parts: { '1a': { imported: { baseCents: 20000, vatCents: 4200 } } }, imported: { due5aCents: 4200, input5bCents: 0, totalCents: 4200, message: 'De dagen van 01-10-2025 tot en met 30-11-2025 tellen mee in de aangifte over kwartaal 4 van 2025.' }, prior: [{ ...Q4, through: '2025-11-30', proposal: moment === 'open', totalCents: 4200, message: null }] });
      const { due5a, input5b, total } = closing.vatReturn!;
      expect(r.declared).toEqual({ due5aCents: due5a.exactCents, input5bCents: input5b.exactCents, totalCents: total.exactCents });
      expect(total.exactCents).toBe(6311);
      for (const [rubric, stored] of Object.entries(closing.vatReturn!.rubrics)) {
        const { quarter, corrections, imported: file, prior } = r.parts[rubric as keyof typeof r.parts];
        for (const c of ['baseCents', 'vatCents'] as const) {
          expect([moment, rubric, c, quarter[c] + corrections[c] + prior[c]]).toEqual([moment, rubric, c, stored.exact[c]]);
          expect(quarter[c] + corrections[c] + file[c]).toBe(r.rubrics[rubric as keyof typeof r.rubrics][c]);
        }
      }
    }
  });

  it('the year is the sum of its quarters, per part', async () => {
    const T = await split('Rapport jaar');
    const sums = async (q: { quarter?: number }) => Object.values((await getVatReport(T.ctx, { year: 2025, ...q })).parts).flatMap((p) => [p.quarter, p.corrections, p.imported, p.prior].flatMap((a) => [a.baseCents, a.vatCents]));
    const quarters = await Promise.all([1, 2, 3, 4].map((quarter) => sums({ quarter })));
    expect(await sums({})).toEqual(quarters[0]!.map((_, i) => quarters.reduce((a, q) => a + q[i]!, 0)));
    expect((await getVatReport(T.ctx, { year: 2025 })).parts['1a']).toEqual({ quarter: { baseCents: 10050, vatCents: 2111 }, corrections: { baseCents: 0, vatCents: 0 }, imported: { baseCents: 30000, vatCents: 6300 }, prior: { baseCents: 20000, vatCents: 4200 } });
  });

  it('the dashboard gives what Daelder declares, with the imported days of that quarter, and the year overview has the imported part apart', async () => {
    const T = await split('Dashboard en jaaroverzicht');
    const d = await getDashboard(T.ctx, { date: '2025-12-20' });
    expect(d.vat).toMatchObject({ ...Q4, state: 'open', due5aCents: 6311, totalCents: 6311, importedTotalCents: 0, outsideReturn: { through: '2025-11-30' } });
    // A quarter that was imported as a whole has the figures of the file, and is not open.
    expect(d.previousQuarterVat).toMatchObject({ quarter: 3, state: 'imported', totalCents: 0, importedTotalCents: 0, outsideReturn: null });
    expect((await getDashboard(T.ctx, { date: '2025-04-20' })).previousQuarterVat).toMatchObject({ quarter: 1, state: 'imported', totalCents: 2100, importedTotalCents: 0, outsideReturn: null });

    const o = await getYearOverview(T.ctx, { year: 2025 });
    expect(o.vatQuarters.map((q) => [q.totalCents, q.rubrics['1a'].baseCents, q.importedTotalCents])).toEqual([[2100, 10000, 2100], [0, 0, 0], [0, 0, 0], [6311, 30050, 4200]]);
    const html = renderYearOverviewHtml({ ...o, generatedOn: '2026-01-02' });
    expect(html).toMatch(/>geïmporteerd<.*>geïmporteerd<.*>geïmporteerd<.*>open</);
    expect(html).toMatch(/Waarvan uit de auditfile<.*EUR 21,00.*EUR 0,00.*EUR 0,00.*EUR 42,00.*EUR 63,00</);
    expect(html).toContain('Kwartaal 4: De dagen tot en met 30-11-2025 komen uit de auditfile. Hun cijfers tellen mee in deze aangifte.');

    const closed = await closeSplitQuarter(T.ctx, Q4);
    expect((await getDashboard(T.ctx, { date: '2025-12-20' })).vat).toMatchObject({ state: 'closed', totalCents: closed.vatReturn!.total.exactCents, importedTotalCents: 0 });
  });

  /** The cells of a row of the year overview: the four quarters and the year. */
  const row = (html: string, label: string) => {
    const tr = html.split('<tr>').find((r) => r.includes(`>${label}<`));
    return tr ? [...tr.matchAll(/<td class="num[^"]*">([^<]*)</g)].map((m) => m[1]) : null;
  };
  const TOTAL = 'Totaal te betalen of terug te vragen';

  it('the year overview adds up to the year by the books, with what comes from the auditfile as a part of it', async () => {
    const T = await imported('Jaaroverzicht gedeeld', { endDate: '2025-11-30', sales: [['2025-02-10', 300000], ['2025-05-10', 300000], ['2025-08-10', 300000], ['2025-10-10', 105000], ['2025-11-10', 105000]] });
    await sale(T.ctx, '2025-12-10', 500000);
    const o = await getYearOverview(T.ctx, { year: 2025 });
    const html = renderYearOverviewHtml({ ...o, generatedOn: '2026-01-02' });
    expect(row(html, TOTAL)).toEqual(['EUR 3.000,00', 'EUR 3.000,00', 'EUR 3.000,00', 'EUR 3.150,00', 'EUR 12.150,00']);
    expect(row(html, 'Waarvan uit de auditfile')).toEqual(['EUR 3.000,00', 'EUR 3.000,00', 'EUR 3.000,00', 'EUR 2.100,00', 'EUR 11.100,00']);
    expect(row(html, 'Waarvan correcties op eerdere kwartalen')).toBeNull();
    const report = await getVatReport(T.ctx, { year: 2025 });
    expect([report.totalCents, report.imported?.totalCents]).toEqual([1215000, 1110000]);
  });

  it('the year overview has the row also when the auditfile only has a rubric without VAT', async () => {
    const T = await imported('Jaaroverzicht 3b', { endDate: '2025-11-30', eu: ['2025-10-10'] });
    const html = renderYearOverviewHtml({ ...(await getYearOverview(T.ctx, { year: 2025 })), generatedOn: '2026-01-02' });
    expect(row(html, 'Waarvan uit de auditfile')).toEqual(Array(5).fill('EUR 0,00'));
  });

  it('the ICP list holds the lines of the auditfile and says so, in the report and on its own', async () => {
    const T = await imported('ICP uit de auditfile', { endDate: '2025-11-30', eu: ['2025-10-10'] });
    const message = 'Op de ICP-lijst staan ook de regels uit de auditfile. De dagen van 01-10-2025 tot en met 30-11-2025 tellen mee in de aangifte over kwartaal 4 van 2025.';
    for (const [period, expected] of [[Q4, message], [{ year: 2025, quarter: 3 }, null], [{ year: 2026, quarter: 1 }, null]] as const) {
      const r = await getVatReport(T.ctx, period);
      expect(r.icp.importedNotice).toBe(expected);
      expect(r.notices.filter((n) => n.code === 'icp_imported')).toEqual(expected ? [{ code: 'icp_imported', message: expected }] : []);
      expect(await getIcpList(T.ctx, period)).toEqual(r.icp);
    }
    expect((await getIcpList(T.ctx, Q4)).totalCents).toBe(30000);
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

  it('goes into a supplement over the whole quarter, with the figures of the previous package', async () => {
    const T = await imported('Suppletie na import', { endDate: '2025-11-30', withRubric: ['2025-10-10', '2025-11-12'] });
    await sale(T.ctx, '2025-12-10', 10000);
    await closeSplitQuarter(T.ctx, { ...Q4, filedOn: '2026-01-20' });
    await memo(T, '2025-12-15', 105000);
    const before = await getVatQuarter(T.ctx, Q4);
    const figures = { priorPayableCents: 6300, payableCents: 105000, vatReturn: { rubrics: { '1a': { exact: { baseCents: 530000, vatCents: 111300 } } }, total: { exactCents: 111300 } } };
    const message = 'De cijfers tot en met 30-11-2025 komen uit je vorige pakket en zitten in deze aangifte.';
    expect(before).toMatchObject({ outsideReturn: { through: '2025-11-30', message }, openCorrections: { netVatCents: 105000, verdict: 'supplement' }, supplement: figures });
    expect(await closeVatSupplement(T.ctx, Q4)).toMatchObject(figures);
    expect(await getVatQuarter(T.ctx, Q4)).toMatchObject({ outsideReturn: { message }, openCorrections: null, supplements: [figures] });
    // The report over the quarter is still the return, with the imported part apart.
    expect(await getVatReport(T.ctx, Q4)).toMatchObject({ parts: { '1a': { quarter: { vatCents: 2100 }, corrections: { vatCents: 0 }, imported: { vatCents: 4200 }, prior: { vatCents: 4200 } } }, declared: { totalCents: 6300 }, supplements: [{ ...Q4, payableCents: 105000 }] });
  });

  it('a small one goes along in the next return, which the import does not touch', async () => {
    const T = await imported('Correctie na import', { endDate: '2025-11-30', withRubric: ['2025-10-10'] });
    await closeSplitQuarter(T.ctx, Q4);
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
    const expected = (message: string) => ({ reason: 'imported', through: '2025-11-30', message });
    expect((await getVatQuarter(T.ctx, { year: 2025, quarter: 4 })).outsideReturn).toEqual(expected('De dagen tot en met 30-11-2025 komen uit de auditfile. Hun cijfers tellen mee in deze aangifte. Vergelijk ze bij het afsluiten met het btw-overzicht van je vorige pakket over die dagen.'));
    expect((await closeSplitQuarter(T.ctx, { year: 2025, quarter: 4 })).outsideReturn).toEqual(expected('De cijfers tot en met 30-11-2025 komen uit je vorige pakket en zitten in deze aangifte.'));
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

  it('names the whole of an open quarter before the start, before and after closing', async () => {
    const T = await createTenant('Kwartaal voor de start');
    await updateAdministration(T.ctx, { bookkeepingStartDate: '2025-11-15' });
    await memorial(T, '2025-09-30', [['4900', 1000], ['0500', -1000]]);
    const expected = { reason: 'before_start', through: '2025-09-30', message: expect.stringContaining('Dit hele kwartaal ligt voor de dag waarop je boekhouding in Daelder begint, 15-11-2025') };
    const q3 = { year: 2025, quarter: 3 };
    expect(await getVatQuarter(T.ctx, q3)).toMatchObject({ state: 'open', outsideReturn: expected });
    expect(await closeVatQuarter(T.ctx, q3)).toMatchObject({ state: 'closed', payableCents: 0, outsideReturn: expected });
  });

  it('names the last day without VAT when the start is set after the end of the auditfile', async () => {
    const T = await imported('Gat na de import', { endDate: '2025-10-31' });
    await updateAdministration(T.ctx, { bookkeepingStartDate: '2025-12-15' });
    expect((await getVatQuarter(T.ctx, { year: 2025, quarter: 4 })).outsideReturn).toMatchObject({ reason: 'imported', through: '2025-12-14', message: expect.stringMatching(/^De dagen tot en met 31-10-2025 komen uit de auditfile\. Hun cijfers tellen mee in deze aangifte\..*De dagen daarna tot en met 14-12-2025 zitten er niet in/) });
  });

  it('names the last imported day of an auditfile that lies strictly inside one quarter', async () => {
    const T = await imported('Binnen een kwartaal', { startDate: '2025-10-10', endDate: '2025-11-20', withRubric: ['2025-10-20'] });
    await sale(T.ctx, '2025-12-10');
    expect(await getVatQuarter(T.ctx, { year: 2025, quarter: 4 })).toMatchObject({ state: 'open', payableCents: 4200, outsideReturn: { reason: 'imported', through: '2025-11-20' } });
    expect(await getVatQuarter(T.ctx, { year: 2025, quarter: 3 })).toMatchObject({ state: 'before_start', outsideReturn: null });
    expect(await closeSplitQuarter(T.ctx, { year: 2025, quarter: 4 })).toMatchObject({ payableCents: 4200, outsideReturn: { through: '2025-11-20' } });
  });

  it('is in the preview and the result of the import, only for a file that stops inside a quarter and with VAT returns', async () => {
    const warnings = async (name: string, endDate: string, vatPeriod: 'quarter' | 'none' = 'quarter') => {
      const T = await createTenant(name);
      if (vatPeriod === 'none') await updateAdministration(T.ctx, { vatPeriod });
      const preview = await uploadLedgerFile(T.ctx, { filename: 'a.xaf', bytes: miniXaf({ endDate, opening: OPENING, txs: [] }) });
      expect(preview.blockers).toEqual([]);
      const result = await confirmLedgerImport(T.ctx, { documentId: preview.documentId, ...suggestedMapping(preview) });
      return [preview.warnings, result.warnings].map((w) => w.filter((x) => x.includes('De auditfile loopt tot en met')));
    };
    const warning = expect.stringContaining('Kwartaal 4 van 2025 sluit je af in Daelder, met de cijfers van de dagen tot en met 30-11-2025 erbij.');
    expect(await warnings('Halverwege', '2025-11-30')).toEqual([[warning], [warning]]);
    expect(await warnings('Heel kwartaal', '2025-09-30')).toEqual([[], []]);
    expect(await warnings('Zonder btw', '2025-11-30', 'none')).toEqual([[], []]);
  });
});

describe('the screen and closing go by the same rule', () => {
  /** What closing the quarter does now: null when it closes. */
  const refusal = async (ctx: Ctx, year: number, quarter: number, prior?: PriorRubrics) => closeVatQuarter(ctx, { year, quarter, prior }).then(() => null, (e: unknown) => (e as ServiceError).message);

  it('canClose is false wherever closing refuses', async () => {
    const T = await imported('Zelfde regel', { startDate: '2025-02-15', endDate: '2025-11-30' });
    setClock('2025-12-20');
    const seen = [];
    for (const [year, quarter] of [[2024, 4], [2025, 1], [2025, 3], [2025, 4], [2026, 1]] as const) {
      const q = await getVatQuarter(T.ctx, { year, quarter });
      const why = await refusal(T.ctx, year, quarter, q.prior?.rubrics);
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
    expect(await refusal(T.ctx, 2025, 4, await priorFigures(T.ctx, { year: 2025, quarter: 4 }))).toBeNull();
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
    await expect(book('2025-11-20')).rejects.toThrow(FROM_BEFORE_START('01-12-2025'));
    await book('2025-12-20');
    await closeSplitQuarter(T.ctx, { year: 2025, quarter: 4 });
    expect(await closeFiscalYear(T.ctx, { year: 2025 })).toMatchObject({ year: 2025 });
  });

  it('can be reopened and closed again', async () => {
    const T = await imported('Heropenen', { endDate: '2025-11-30', withRubric: ['2025-10-10'] });
    await sale(T.ctx, '2025-12-10');
    await closeSplitQuarter(T.ctx, { year: 2025, quarter: 4 });
    await reopen(T, { kind: 'quarter', year: 2025, quarter: 4 });
    expect(await getVatQuarter(T.ctx, { year: 2025, quarter: 4 })).toMatchObject({ state: 'open', canClose: true, payableCents: 4200, prior: { proposal: true } });
    expect(await closeSplitQuarter(T.ctx, { year: 2025, quarter: 4 })).toMatchObject({ payableCents: 4200, prior: { proposal: false } });
    expect([await balance(T, '1500'), await balance(T, '1550')]).toEqual([0, -4200]);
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
      const expected = what === 'bank transaction' ? [FROM_BEFORE_START(`${after.slice(8, 10)}-${after.slice(5, 7)}-${after.slice(0, 4)}`), undefined] : [REFUSED, [{ code: 'before_imported_period', message: REFUSED }]];
      expect([what, (e as ServiceError).code, (e as ServiceError).message, (e as ServiceError).details]).toEqual([what, 'validation', ...expected]);
    }
    for (const [what, book] of Object.entries(await bookings(T, after))) expect(await book().then(() => 'booked', (x: unknown) => x), what).toBe('booked');
    // The start of the bookkeeping did not move back, so no year before it has to be closed.
    for (const quarter of [1, 2, 3, 4]) if (quarter === 4 && endDate < '2025-12-31') await closeSplitQuarter(T.ctx, { year: 2025, quarter });
    expect(await closeFiscalYear(T.ctx, { year: 2025 })).toMatchObject({ year: 2025 });
  });
});

describe('booking inside an imported period after its quarter was closed here', () => {
  const READ_ONLY = 'Geïmporteerde historie is alleen-lezen; corrigeer met een memoriaalboeking in een open periode.';
  const Q4 = { year: 2025, quarter: 4 };

  it('is refused before anything is asked, and the draft names no correction', async () => {
    const T = await createTenant('Boeken in de import');
    await importBankFile(T.ctx, { filename: 'bank.csv', bytes: ingCsv('NL69TEST0000000097', [{ date: '2025-11-20', amountCents: -1210, name: 'In de import' }]) });
    await importAuditfile(T.ctx, xaf({ endDate: '2025-11-30' }), 'boeken.xaf');
    await completeSeller(T.ctx);
    await closeSplitQuarter(T.ctx, Q4);
    const unnamed = await vatMemoDraft(T, '2025-11-12');
    const inImport = await purchaseDraft(T.ctx, '2025-11-12');
    expect((await getPurchaseDocument(T.ctx, inImport)).correctsQuarter).toBeNull();
    const [transaction] = (await listBankTransactions(T.ctx, { status: 'all', limit: 100 })).items;
    const costs = await accountId(T.administrationId, '4900');
    const i21 = await vatCodeId(T.administrationId, 'I21');
    const attempts: Record<string, () => Promise<unknown>> = {
      purchase: () => bookPurchaseDocument(T.ctx, { id: inImport }),
      'purchase, confirmed': () => bookPurchaseDocument(T.ctx, { id: inImport, vatCorrection: true }),
      'sales invoice': () => sale(T.ctx, '2025-11-12'),
      'bank transaction': () => bookBankTransaction(T.ctx, { id: transaction!.id, booking: { type: 'direct', ledgerAccountId: costs, vatCodeId: i21 } }),
      'manual entry': () => postManualEntry(T.ctx, { id: unnamed }),
    };
    for (const [what, attempt] of Object.entries(attempts)) {
      const e = await attempt().then(() => null, (x: unknown) => x as ServiceError);
      expect([what, e?.code, e?.message]).toEqual([what, 'validation', what === 'bank transaction' ? FROM_BEFORE_START('01-12-2025') : READ_ONLY]);
      expect(e?.details, what).not.toMatchObject({ vatCorrection: expect.anything() });
    }
    // After the import the quarter takes corrections as any other.
    const after = await purchaseDraft(T.ctx, '2025-12-12');
    expect((await getPurchaseDocument(T.ctx, after)).correctsQuarter).toEqual(Q4);
    await expect(bookPurchaseDocument(T.ctx, { id: after })).rejects.toMatchObject({ details: { vatCorrection: Q4 } });
  });

  it('is refused the same way before an import that starts inside that quarter', async () => {
    const T = await imported('Boeken voor de import', { startDate: '2025-10-10', endDate: '2025-11-20' });
    const early = await insertEarly(T, { date: '2025-10-05', lines: [['4900', 10000], ['1400', 2100, 'input'], ['0520', -12100]] });
    await closeSplitQuarter(T.ctx, Q4);
    await expect(reverseJournalEntry(T.ctx, { entryId: early, date: '2025-10-15' })).rejects.toMatchObject({ code: 'validation', message: READ_ONLY });
    // On its own date the entry can still be reversed, as a correction.
    await expect(reverseJournalEntry(T.ctx, { entryId: early, date: '2025-10-05' })).rejects.toMatchObject({ details: { vatCorrection: Q4 } });
    expect(await reverseJournalEntry(T.ctx, { entryId: early, date: '2025-10-05', vatCorrection: true })).toMatchObject({ entryNo: expect.any(Number) });
    await expect(bookPurchaseDocument(T.ctx, { id: await purchaseDraft(T.ctx, '2025-10-05') })).rejects.toMatchObject({ message: expect.stringMatching(/^Deze datum ligt voor de geïmporteerde periode\./), details: [{ code: 'before_imported_period' }] });
  });
});

describe('a draft with a date around an imported period (B267)', () => {
  const Q4 = { year: 2025, quarter: 4 };
  const INSIDE = (what: string) => `Deze datum ligt in de periode die uit je vorige pakket komt, tot en met 30-11-2025. Met deze datum kan ${what} niet definitief worden. Kies een datum vanaf 01-12-2025.`;
  const BEFORE = 'Deze datum ligt voor de geïmporteerde periode. Wat daarvoor is gebeurd, zit al in de beginbalans van de auditfile.';
  const READ_ONLY = 'Geïmporteerde historie is alleen-lezen; corrigeer met een memoriaalboeking in een open periode.';

  it('says that it cannot become final, instead of announcing a correction on the closed quarter', async () => {
    const T = await imported('Concepten rond de import', { startDate: '2025-02-15', endDate: '2025-11-30' });
    await closeSplitQuarter(T.ctx, Q4);
    const contactId = (await dutchCustomer(T.ctx)).id;
    const V21 = await vatCodeId(T.administrationId, 'V21');
    const revenue = await accountId(T.administrationId, '8000');
    const drafts = async (date: string) => {
      const sales = await createSalesInvoiceDraft(T.ctx, { contactId, invoiceDate: date, lines: [{ description: 'Werk', quantityMilli: 1000, unitPriceCents: 10000, vatCodeId: V21, revenueAccountId: revenue }] });
      const purchase = await getPurchaseDocument(T.ctx, await purchaseDraft(T.ctx, date));
      const manual = await getManualEntry(T.ctx, await vatMemoDraft(T, date));
      const warning = (w: { code: string; message: string }[]) => w.filter((x) => x.code === 'imported_date').map((x) => x.message);
      return { corrects: [sales.correctsQuarter, purchase.correctsQuarter], notices: [sales.notices, warning(purchase.warnings), warning(manual.warnings)] };
    };
    expect(await drafts('2025-11-30')).toEqual({ corrects: [null, null], notices: [[INSIDE('de factuur')], [INSIDE('de bon')], [INSIDE('de boeking')]] });
    expect(await drafts('2025-02-14')).toEqual({ corrects: [null, null], notices: [[BEFORE], [BEFORE], [BEFORE]] });
    const after = await drafts('2025-12-01');
    expect(after).toMatchObject({ corrects: [Q4, Q4], notices: [[expect.stringContaining('boekt daarom een correctie op die aangifte')], [], []] });
  });

  it('a sales invoice is refused before it takes a number, also a credit note and one without VAT', async () => {
    const T = await imported('Definitief in de import', { endDate: '2025-11-30' });
    const first = await sale(T.ctx, '2025-12-10');
    const credit = await createCreditNoteDraft(T.ctx, { invoiceId: first.id });
    await updateSalesInvoiceDraft(T.ctx, { id: credit.id, invoiceDate: '2025-11-20' });
    expect((await getSalesInvoice(T.ctx, credit.id)).notices).toEqual([INSIDE('de factuur')]);
    await expect(finalizeSalesInvoice(T.ctx, { id: credit.id })).rejects.toMatchObject({ code: 'validation', message: READ_ONLY });
    await expect(sale(T.ctx, '2025-11-20')).rejects.toMatchObject({ code: 'validation', message: READ_ONLY });

    const none = await createTenant('Zonder btw in de import');
    await updateAdministration(none.ctx, { vatPeriod: 'none' });
    await importAuditfile(none.ctx, miniXaf({ endDate: '2025-11-30', opening: OPENING, txs: [] }), 'zonder.xaf');
    await completeSeller(none.ctx);
    const draft = await createSalesInvoiceDraft(none.ctx, { contactId: (await dutchCustomer(none.ctx)).id, invoiceDate: '2025-11-20', lines: [{ description: 'Werk', quantityMilli: 1000, unitPriceCents: 10000, revenueAccountId: await accountId(none.administrationId, '8000') }] });
    expect(draft.notices).toEqual([INSIDE('de factuur')]);
    await expect(finalizeSalesInvoice(none.ctx, { id: draft.id })).rejects.toMatchObject({ code: 'validation', message: READ_ONLY });
  });

  it('a manual entry that names the closed quarter is refused the same way', async () => {
    const T = await imported('Memoriaal met kwartaal', { startDate: '2025-02-15', endDate: '2025-11-30' });
    await closeSplitQuarter(T.ctx, Q4);
    for (const [date, refused] of [['2025-11-20', READ_ONLY], ['2025-02-14', BEFORE]] as const) {
      const id = await vatMemoDraft(T, date);
      await updateManualEntryDraft(T.ctx, { id, correctsQuarter: Q4 });
      await expect(postManualEntry(T.ctx, { id })).rejects.toMatchObject({ code: 'validation', message: refused });
    }
  });
});

it('no supplement over a quarter that was imported or lies before the import', async () => {
  const T = await imported('Suppletie voor de import', { startDate: '2025-02-15', endDate: '2025-11-30' });
  for (const [year, quarter] of [[2024, 4], [2025, 1], [2025, 3]] as const) {
    expect(await getVatQuarter(T.ctx, { year, quarter })).toMatchObject({ supplement: null, supplements: [], openCorrections: null });
    await expect(closeVatSupplement(T.ctx, { year, quarter })).rejects.toThrow(`Van Q${quarter} ${year} is in Daelder geen btw-aangifte afgesloten, dus er is geen suppletie over te maken.`);
  }
});

describe('a bank transaction from before the start (B271)', () => {
  const ACCOUNT = 'NL69TEST0000000096';
  const day = (date: string, iban?: string) => ({ date, amountCents: -1000, name: 'Hosting', iban });

  /** Two transactions that a rule fits, and one day that two files give with and without the counter account. */
  async function withBank(name: string): Promise<Tenant> {
    const T = await createTenant(name);
    await importBankFile(T.ctx, { filename: 'a.csv', bytes: ingCsv(ACCOUNT, [day('2025-11-20'), day('2025-11-21'), day('2025-12-20')]) });
    await importBankFile(T.ctx, { filename: 'b.csv', bytes: ingCsv(ACCOUNT, [{ ...day('2025-11-21', 'NL91TEST0000000099'), name: 'Hosting BV' }], 99000) });
    await createBookingRule(T.ctx, { name: 'Hosting', matchField: 'counterparty_name', matchValue: 'hosting', action: 'book', ledgerAccountId: await accountId(T.administrationId, '4900') });
    return T;
  }

  const counts = async ({ ctx }: Tenant) => {
    const [account] = (await listBankAccounts(ctx)).items;
    const [round] = (await getBankRound(ctx)).items;
    return {
      account: [account!.unprocessedCount, account!.transactionCount],
      dashboard: (await getDashboard(ctx)).bank.unprocessedCount,
      menu: (await getWorkCounts(ctx)).unprocessedCount,
      round: [round!.unprocessedCount, round!.proposalCount, round!.possibleDuplicateCount, round!.firstPossibleDuplicateId !== null],
      quarter: (await getVatQuarter(ctx, { year: 2025, quarter: 4 })).blockers?.unprocessedBankTransactions,
      unbooked: (await getPeriodStatus(ctx, { year: 2025 })).quarters[3]!.bankBalances.map((b) => b.unbookedCents),
      listed: (await listBankTransactions(ctx, { status: 'unprocessed' })).items.length,
    };
  };

  it('is in no count, no balance check and no proposal, and only in its own list', async () => {
    const T = await withBank('Bank van voor de start');
    expect(await counts(T)).toEqual({ account: [4, 4], dashboard: 4, menu: 4, round: [4, 4, 1, true], quarter: 4, unbooked: [-4000], listed: 4 });
    await importAuditfile(T.ctx, xaf({ endDate: '2025-11-30' }), 'start.xaf');
    expect(await counts(T)).toEqual({ account: [1, 4], dashboard: 1, menu: 1, round: [1, 1, 0, false], quarter: 1, unbooked: [-1000], listed: 1 });

    const list = async (status: 'before_start' | 'processed' | 'all') => (await listBankTransactions(T.ctx, { status })).items.map((t) => [t.bookingDate, t.status, t.ruleProposal?.ruleName ?? null]);
    const early = [['2025-11-21', 'before_start', null], ['2025-11-21', 'before_start', null], ['2025-11-20', 'before_start', null]];
    expect(await list('before_start')).toEqual(early);
    expect(await list('processed')).toEqual([]);
    expect(await list('all')).toEqual([['2025-12-20', 'unprocessed', 'Hosting'], ...early]);

    const { items } = await listBankTransactions(T.ctx, { status: 'before_start' });
    expect((await confirmRuleProposals(T.ctx, { ids: items.map((t) => t.id) }))).toEqual({ booked: [], failed: [] });
    expect((await confirmRuleProposals(T.ctx)).booked).toHaveLength(1);
    expect(await counts(T)).toMatchObject({ account: [0, 4], dashboard: 0, round: [0, 0, 0, false], unbooked: [0] });
  });

  it('gets no suggestions and is not booked, and can still be marked as a duplicate', async () => {
    const T = await withBank('Niet te boeken');
    const open = typedInvoice('F-20', 1000, { contactName: 'Hosting', invoiceDate: '2025-11-20', dueDate: '2025-12-20' });
    await startWith(T.ctx, 2026, { '1000': 96000, '1600': -1000, '0500': -95000 }, { purchases: [open] });
    await importBankFile(T.ctx, { filename: 'c.csv', bytes: ingCsv(ACCOUNT, [day('2026-01-10')], 96000) });
    const view = async (status: 'unprocessed' | 'before_start') => getBankTransaction(T.ctx, (await listBankTransactions(T.ctx, { status })).items.at(-1)!.id);
    expect(await view('unprocessed')).toMatchObject({ status: 'unprocessed', suggestions: [{ items: [{ number: 'F-20' }] }], ruleProposal: { ruleName: 'Hosting' } });
    const early = await view('before_start');
    expect(early).toMatchObject({ bookingDate: '2025-11-20', status: 'before_start', suggestions: [], ruleProposal: null });
    await expect(bookBankTransaction(T.ctx, { id: early.id, booking: { type: 'private' } })).rejects.toMatchObject({ code: 'validation', message: FROM_BEFORE_START('01-01-2026') });
    const [a, b] = (await listBankTransactions(T.ctx, { status: 'before_start' })).items.filter((t) => t.bookingDate === '2025-11-21');
    expect(await markBankTransactionDuplicate(T.ctx, { id: a!.id, duplicateOfId: b!.id })).toMatchObject({ status: 'processed', duplicateOfId: b!.id });
  });
});
