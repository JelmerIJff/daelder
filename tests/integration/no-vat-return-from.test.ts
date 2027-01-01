import '../helpers/storage';
import { beforeAll, describe, expect, it } from 'vitest';
import { type BuyerSnapshot, type SellerSnapshot, type VatSnapshot, renderInvoiceHtml } from '../../src/lib/pdf/invoice-html';
import { renderYearOverviewHtml } from '../../src/lib/pdf/year-overview-html';
import { getAdministration, updateAdministration } from '../../src/services/administration';
import { bookBankTransaction, createBookingRule, getBankTransaction, importBankFile, listBankTransactions } from '../../src/services/bank';
import { closeFiscalYear, closeVatQuarter, getVatQuarter } from '../../src/services/closing';
import { createManualEntryDraft, getManualEntry, postManualEntry, reverseManualEntry } from '../../src/services/manual-entries';
import { bookPurchaseDocument, updatePurchaseDocumentDraft, uploadPurchaseDocument } from '../../src/services/purchases';
import { getDashboard, getPeriodStatus, getVatReport, getYearOverview } from '../../src/services/reports';
import { createCreditNoteDraft, createSalesInvoiceDraft, finalizeSalesInvoice, getSalesInvoice } from '../../src/services/sales-invoices';
import { closeVatSupplement } from '../../src/services/vat-supplement';
import { ingCsv } from '../helpers/bank';
import { accountId, asOwner, createTenant, inAppTransaction, vatCodeId } from '../helpers/db';
import { answer, extractorAnswers, pdfBytes } from '../helpers/purchases';
import { completeSeller, dutchCustomer } from '../helpers/sales';
import { type RawLine, addEntry, purchase, sale } from '../helpers/vat-corrections';

// B270: an administration with VAT returns that files none any more from the first day of a quarter.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
type Line = [account: string, amountCents: number, vatCode?: string];

const FROM = '2026-10-01';
const Q3 = { year: 2026, quarter: 3 };
const Q4 = { year: 2026, quarter: 4 };
const NO_VAT = { code: 'validation', message: 'Vanaf 01-10-2026 doe je geen btw-aangifte meer. Boek zonder btw: kies de btw-code zonder btw en neem het hele bedrag als kosten of omzet.' };
const IBAN = 'NL13TEST0123456789';

const app = (t: Tenant) => ({ userId: t.userId, administrationId: t.administrationId });
const account = (t: Tenant, code: string) => accountId(t.administrationId, code);
const vat = (t: Tenant, code: string) => vatCodeId(t.administrationId, code);
const due = (vatCents: number, base = Math.round(vatCents / 0.21)): Line[] => [['0510', base + vatCents], ['8000', -base, 'V21'], ['1500', -vatCents, 'V21']];

async function draft(t: Tenant, date: string, lines: Line[], correctsQuarter?: typeof Q3) {
  return createManualEntryDraft(t.ctx, {
    date,
    description: 'Boeking',
    correctsQuarter,
    lines: await Promise.all(lines.map(async ([code, amountCents, vatCode]) => ({ ledgerAccountId: await account(t, code), amountCents, ...(vatCode ? { vatCodeId: await vat(t, vatCode) } : {}) }))),
  });
}
const memo = async (t: Tenant, date: string, lines: Line[], correctsQuarter?: typeof Q3) => postManualEntry(t.ctx, { id: (await draft(t, date, lines, correctsQuarter)).id });

/** Returns per quarter since 1 January 2026, with the first `closed` quarters closed. */
async function books(name: string, closed: number, from: string | null = FROM): Promise<Tenant> {
  const t = await createTenant(name);
  await completeSeller(t.ctx, name);
  await updateAdministration(t.ctx, { bookkeepingStartDate: '2026-01-01' });
  for (let quarter = 1; quarter <= closed; quarter++) await closeVatQuarter(t.ctx, { year: 2026, quarter, filedOn: '2026-10-20' });
  if (from) await updateAdministration(t.ctx, { vatExemptFrom: from });
  return t;
}

async function purchaseDraft(t: Tenant, date: string, number: string) {
  extractorAnswers(answer({ invoice_number: number, invoice_date: date, due_date: null, delivery_date: null, total_amount: '121.00', vat_lines: [{ rate_percent: '21', base_amount: '100.00', vat_amount: '21.00' }] }));
  const d = await uploadPurchaseDocument(t.ctx, { filename: `${number}.pdf`, bytes: pdfBytes() });
  return d.contactId ? d : updatePurchaseDocumentDraft(t.ctx, { id: d.id, newSupplier: { companyName: 'Hosting Voorbeeld', countryCode: 'NL' } });
}

const entryLines = async (entryId: string | null) =>
  (await asOwner<{ code: string; cents: string; rubric: string | null }>(
    `select a.code, l.amount_cents::text as cents, l.vat_rubric as rubric from journal_lines l join ledger_accounts a on a.id = l.ledger_account_id where l.entry_id = $1 order by l.line_no`, [entryId],
  )).rows.map((l) => [l.code, Number(l.cents), l.rubric]);
const vatDateOf = async (entryId: string | null) => (await asOwner<{ d: string }>('select vat_date::text as d from journal_entries where id = $1', [entryId])).rows[0]!.d;

describe('setting the day', () => {
  const set = (t: Tenant, vatExemptFrom: string | null) => updateAdministration(t.ctx, { vatExemptFrom });
  const refused = (p: Promise<unknown>, message: string | RegExp) => expect(p).rejects.toMatchObject({ code: 'validation', message: typeof message === 'string' ? message : expect.stringMatching(message) });

  it('is the first day of a quarter, after every closed return and not before the start of the books', async () => {
    const t = await books('Dag zetten', 2, null);
    await refused(set(t, '2026-10-02'), /eerste dag van een kwartaal/);
    await refused(set(t, '2026-11-01'), /eerste dag van een kwartaal/);
    await refused(set(t, '2026-04-01'), /afgesloten/);
    await refused(set(t, '2025-10-01'), /./);
    expect((await set(t, '2026-07-01')).vatExemptFrom).toBe('2026-07-01');
    expect((await set(t, FROM)).vatExemptFrom).toBe(FROM);
    expect((await getAdministration(t.ctx)).vatExemptFrom).toBe(FROM);
    const { rows } = await asOwner<{ before: string | null; after: string | null }>(
      `select old_values->>'vat_exempt_from' as before, new_values->>'vat_exempt_from' as after from record_changes where administration_id = $1 and new_values ? 'vat_exempt_from' order by id`, [t.administrationId]);
    expect(rows.at(-1)).toEqual({ before: '2026-07-01', after: FROM });
  });

  it('is not before the start of the books', async () => {
    const t = await createTenant('Dag voor de start');
    await updateAdministration(t.ctx, { bookkeepingStartDate: '2026-07-01' });
    await refused(set(t, '2026-04-01'), /begint/);
    await set(t, '2026-07-01');
    await refused(updateAdministration(t.ctx, { bookkeepingStartDate: '2026-10-01' }), /begint/);
  });

  it('needs returns per quarter', async () => {
    const t = await createTenant('Dag zonder aangifte');
    await updateAdministration(t.ctx, { vatPeriod: 'none' });
    await refused(set(t, FROM), /doet geen btw-aangifte/);
  });

  it('is cleared when the administration files no returns at all', async () => {
    const t = await createTenant('Dag en dan geen');
    await updateAdministration(t.ctx, { bookkeepingStartDate: '2026-01-01' });
    await set(t, FROM);
    expect(await updateAdministration(t.ctx, { vatPeriod: 'none' })).toMatchObject({ vatPeriod: 'none', vatExemptFrom: null });
  });

  it('is refused while there is VAT from that day on, but not for a correction or a transfer', async () => {
    const t = await books('Al geboekt', 3, null);
    // The correction gets its VAT date in October.
    await memo(t, '2026-10-05', due(2100), Q3);
    await memo(t, '2026-10-06', [['1500', 100], ['1550', -100]]);
    await set(t, FROM);
    const other = await books('Al geboekt met btw', 3, null);
    await memo(other, '2026-10-05', due(2100));
    await refused(set(other, FROM), /btw/);
    expect((await set(other, '2027-01-01')).vatExemptFrom).toBe('2027-01-01');
  });

  it('can change until the first booking from that day', async () => {
    const t = await books('Dag wijzigen', 3);
    await memo(t, '2026-09-30', [['4200', 100], ['0510', -100]]);
    await set(t, null);
    await set(t, FROM);
    await memo(t, '2026-10-01', [['4200', 100], ['0510', -100]]);
    for (const day of [null, '2027-01-01']) await refused(set(t, day), 'Er is al geboekt vanaf 01-10-2026, dus deze datum ligt vast.');
    // The same day again is no change.
    expect((await updateAdministration(t.ctx, { vatExemptFrom: FROM, city: 'Gouda' })).city).toBe('Gouda');
  });
});

describe('the database, for the app role', () => {
  const change = (t: Tenant, from: string | null) => inAppTransaction(app(t), async (c) => void (await c.query('update administrations set vat_exempt_from = $2 where id = $1', [t.administrationId, from])));

  it('checks the day itself', async () => {
    const t = await books('Db dag', 3, null);
    expect((await change(t, '2026-11-01'))?.message).toMatch(/administrations_vat_exempt_from_check/);
    expect((await change(t, '2026-07-01'))?.message).toMatch(/must lie after the last closed VAT return/);
    expect((await change(t, '2025-10-01'))?.message).toMatch(/must lie after the last closed VAT return/);
    const start = await createTenant('Db dag start');
    await updateAdministration(start.ctx, { bookkeepingStartDate: '2026-07-01' });
    expect((await change(start, '2026-04-01'))?.message).toMatch(/lies before the start of the bookkeeping/);
    const none = await createTenant('Db dag zonder');
    await updateAdministration(none.ctx, { vatPeriod: 'none' });
    expect((await change(none, FROM))?.message).toMatch(/administrations_vat_exempt_from_check/);

    await memo(t, '2026-12-05', due(2100));
    expect((await change(t, FROM))?.message).toMatch(/there are entries with VAT from it/);
    expect(await change(t, '2027-01-01')).toBeUndefined();
    await memo(t, '2027-01-02', [['4200', 100], ['0510', -100]]);
    for (const day of [null, '2027-04-01']) expect((await change(t, day))?.message).toMatch(/is fixed: there are entries from 2027-01-01/);
  });

  it('refuses VAT from that day on, on a rubric and on a VAT account, unless it is a correction or a transfer', async () => {
    const t = await books('Db boeken', 3);
    const add = (lines: RawLine[], date = '2026-10-10', vatDate = date) => inAppTransaction(app(t), async (c) => void (await addEntry(c, t, { date, vatDate, lines })));
    for (const lines of [sale(2100), purchase(2100), [['8000', -100, 'V0', '1e', 'base'], ['0510', 100]] as RawLine[], [['1500', -100], ['0510', 100]] as RawLine[]]) {
      expect((await add(lines))?.message).toMatch(/No VAT return from 2026-10-01 any more: entry .* cannot have VAT/);
    }
    // The VAT date counts, not the day it was booked.
    expect((await add(sale(2100), '2026-09-30', '2026-10-01'))?.message).toMatch(/No VAT return from/);
    expect(await add([['0510', 100], ['8000', -100]])).toBeUndefined();
    expect(await add([['1500', 100], ['1550', -100]])).toBeUndefined();
    expect(await add([['1550', 100], ['0510', -100]])).toBeUndefined();
    const correction = (periodStart: string | null) => inAppTransaction(app(t), async (c) => {
      const id = await addEntry(c, t, { date: '2026-10-10', lines: sale(2100) });
      if (periodStart) await c.query('insert into vat_corrections (administration_id, entry_id, period_start) values ($1, $2, $3)', [t.administrationId, id, periodStart]);
    });
    expect(await correction('2026-07-01')).toBeUndefined();
    expect((await correction(null))?.message).toMatch(/No VAT return from/);
  });

  it('refuses a return over a quarter from that day on', async () => {
    const t = await books('Db afsluiten', 3);
    const error = await inAppTransaction(app(t), async (c) => {
      await c.query(
        `insert into vat_returns (administration_id, period_start, period_end, rubrics, payable_cents, created_via)
         select administration_id, '2026-10-01', '2026-12-31', rubrics, payable_cents, created_via from vat_returns where administration_id = $1 and period_start = '2026-07-01'`, [t.administrationId]);
    });
    expect(error?.message).toMatch(/No VAT return from that day any more: the quarter from 2026-10-01 cannot be closed/);
  });
});

describe('an administration that stops after the third quarter', () => {
  let t: Tenant;
  let september: string;
  let later: string;

  beforeAll(async () => {
    t = await books('Stopt met btw', 2);
    await memo(t, '2026-08-10', due(21000));
    september = (await memo(t, '2026-09-20', due(4200))).id;
    later = (await memo(t, '2026-09-21', due(2100))).id;
  }, 60_000);

  it('takes a reversal in October back to the third quarter while that is open', async () => {
    const r = await reverseManualEntry(t.ctx, { id: september, date: '2026-10-02' });
    expect(await vatDateOf(r.reversalEntryId)).toBe('2026-09-20');
    expect(await getVatQuarter(t.ctx, Q3)).toMatchObject({ payableCents: 23100 });
  });

  it('closes the third quarter in October and books its payment', async () => {
    expect(await closeVatQuarter(t.ctx, { ...Q3, filedOn: '2026-10-20' })).toMatchObject({ payableCents: 23100 });
    const imp = await importBankFile(t.ctx, { filename: 'okt.csv', bytes: ingCsv(IBAN, [{ date: '2026-10-25', amountCents: -23100, name: 'Belastingdienst' }, { date: '2026-10-26', amountCents: -12100, name: 'Hoster' }, { date: '2026-09-28', amountCents: -12100, name: 'Hoster' }]) });
    const items = (await listBankTransactions(t.ctx, { bankAccountId: imp.bankAccountId, status: 'all' })).items;
    const paid = await bookBankTransaction(t.ctx, { id: items.find((i) => i.amountCents === -23100)!.id, booking: { type: 'vat_payment' } });
    expect(await entryLines(paid.journalEntryId)).toEqual(expect.arrayContaining([['1550', 23100, null]]));
  });

  it('has a fourth quarter without a return, that cannot be closed', async () => {
    expect((await getPeriodStatus(t.ctx, { year: 2026 })).quarters.map((q) => q.state)).toEqual(['closed', 'closed', 'closed', 'no_return']);
    expect(await getVatQuarter(t.ctx, Q4)).toMatchObject({ state: 'no_return', payableCents: null, blockers: null, waitingCorrections: [] });
    await expect(closeVatQuarter(t.ctx, Q4)).rejects.toMatchObject({ code: 'conflict', message: 'Over Q4 2026 doe je geen btw-aangifte meer, dus er is niets af te sluiten.' });
    expect(await getDashboard(t.ctx, { date: '2026-11-15' })).toMatchObject({ vat: { state: 'no_return', totalCents: 0 }, previousQuarterVat: { state: 'closed', totalCents: 23100 } });
    expect((await getVatReport(t.ctx, { year: 2026, quarter: 4 })).totalCents).toBe(0);
  });

  it('takes the VAT of an October purchase into the costs', async () => {
    const d = await purchaseDraft(t, '2026-10-12', 'P-okt');
    expect(d).toMatchObject({ vatCents: 0, totalCents: 12100, lines: [{ vatCode: 'IGEEN', amountCents: 12100 }] });
    expect(d.warnings).toContainEqual({ code: 'no_vat_return', message: 'Vanaf 01-10-2026 doe je geen btw-aangifte meer. Met deze datum boek je zonder btw.' });
    const line = { ledgerAccountId: d.lines[0]!.ledgerAccountId, description: 'Hosting' };
    // A draft can have a VAT code, for a date that is still wrong; booking refuses it.
    await updatePurchaseDocumentDraft(t.ctx, { id: d.id, lines: [{ ...line, vatCodeId: await vat(t, 'I21'), amountCents: 10000 }] });
    await expect(bookPurchaseDocument(t.ctx, { id: d.id })).rejects.toMatchObject(NO_VAT);
    // Without a code it gets the one without VAT.
    await updatePurchaseDocumentDraft(t.ctx, { id: d.id, lines: [{ ...line, amountCents: 12100 }] });
    const booked = await bookPurchaseDocument(t.ctx, { id: d.id });
    const lines = await entryLines(booked.journalEntryId);
    expect(lines.map((l) => l[1])).toEqual(expect.arrayContaining([12100, -12100]));
    expect(lines.every((l) => l[2] === null)).toBe(true);
    expect(booked.warnings.some((w) => w.code === 'no_vat_return')).toBe(false);
  });

  it('makes an October invoice without VAT, also on its pdf', async () => {
    const contact = await dutchCustomer(t.ctx, { defaultSalesVatCodeId: await vat(t, 'V21') });
    const line = { description: 'Advies', unitPriceCents: 50000 };
    const withVat = await createSalesInvoiceDraft(t.ctx, { contactId: contact.id, invoiceDate: '2026-10-15', lines: [{ ...line, vatCodeId: await vat(t, 'V21') }] });
    expect(withVat.notices).toEqual(['Vanaf 01-10-2026 doe je geen btw-aangifte meer. Met deze datum boek je zonder btw.']);
    await expect(finalizeSalesInvoice(t.ctx, { id: withVat.id })).rejects.toMatchObject(NO_VAT);
    // The VAT code of the customer does not count.
    const d = await createSalesInvoiceDraft(t.ctx, { contactId: contact.id, invoiceDate: '2026-10-15', lines: [line] });
    expect(d).toMatchObject({ vatCents: 0, totalCents: 50000, vatDate: null, lines: [{ vatCode: 'VGEEN' }] });
    const i = await finalizeSalesInvoice(t.ctx, { id: d.id });
    expect(i).toMatchObject({ status: 'final', vatCents: 0, totalCents: 50000, vatDate: null, notices: [] });
    const [row] = (await asOwner<{ seller: SellerSnapshot; buyer: BuyerSnapshot; vat: VatSnapshot }>('select seller_snapshot as seller, buyer_snapshot as buyer, vat_snapshot as vat from sales_invoices where id = $1', [i.id])).rows;
    expect(row!.vat.withoutVat).toBe(true);
    const html = renderInvoiceHtml({
      language: 'nl', kind: 'invoice', status: 'final', number: i.number, invoiceDate: i.invoiceDate, deliveryDate: null, dueDate: i.dueDate, reference: null, notes: null, seller: { ...row!.seller, vatId: null }, buyer: row!.buyer,
      lines: [{ description: 'Advies', quantityMilli: 1000, unit: null, unitPriceCents: 50000, lineTotalCents: 50000, vatRateBps: 0, vatCode: 'VGEEN' }],
      vat: row!.vat, subtotalCents: 50000, vatCents: 0, totalCents: 50000,
    });
    expect(html.replaceAll('Stopt met btw', '')).not.toMatch(/btw|\b0%/i);
  });

  it('a credit note counts on its own date, so it has no VAT code from that day on', async () => {
    const contact = await dutchCustomer(t.ctx, { companyName: 'Klant credit' });
    const old = await createSalesInvoiceDraft(t.ctx, { contactId: contact.id, invoiceDate: '2026-10-16', lines: [{ description: 'Les', unitPriceCents: 1000 }] });
    await finalizeSalesInvoice(t.ctx, { id: old.id });
    const credit = await createCreditNoteDraft(t.ctx, { invoiceId: old.id, invoiceDate: '2026-10-20' });
    expect(await finalizeSalesInvoice(t.ctx, { id: credit.id })).toMatchObject({ status: 'final', vatCents: 0 });
  });

  it('refuses a VAT code on a bank booking, and a rule leaves its VAT code out', async () => {
    await createBookingRule(t.ctx, { name: 'Hosting', matchField: 'counterparty_name', matchValue: 'Hoster', ledgerAccountId: await account(t, '4220'), vatCodeId: await vat(t, 'I21') });
    const { items } = await listBankTransactions(t.ctx, { status: 'unprocessed' });
    const [october, before] = ['2026-10-26', '2026-09-28'].map((d) => items.find((i) => i.bookingDate === d)!);
    expect(october!.ruleProposal).toMatchObject({ vatCodeId: null });
    expect(before!.ruleProposal).toMatchObject({ vatCodeId: await vat(t, 'I21') });
    const direct = { type: 'direct' as const, ledgerAccountId: await account(t, '4220') };
    await expect(bookBankTransaction(t.ctx, { id: october!.id, booking: { ...direct, vatCodeId: await vat(t, 'I21') } })).rejects.toMatchObject(NO_VAT);
    const booked = await bookBankTransaction(t.ctx, { id: october!.id, booking: direct });
    expect((await entryLines(booked.journalEntryId)).map((l) => l[1]).sort()).toEqual([-12100, 12100].sort());
    // Before that day the same booking still is a correction on the closed quarter.
    await expect(bookBankTransaction(t.ctx, { id: before!.id, booking: { ...direct, vatCodeId: await vat(t, 'I21') } })).rejects.toMatchObject({ code: 'validation', details: { vatCorrection: Q3 } });
    expect((await getBankTransaction(t.ctx, before!.id)).status).toBe('unprocessed');
  });

  it('refuses a VAT code in a manual entry, and takes a transfer and a correction', async () => {
    const d = await draft(t, '2026-10-20', due(2100));
    expect((await getManualEntry(t.ctx, d.id)).warnings.map((w) => w.code)).toEqual(['no_vat_return']);
    await expect(postManualEntry(t.ctx, { id: d.id })).rejects.toMatchObject(NO_VAT);
    expect(await memo(t, '2026-10-20', [['1500', 100], ['1550', -100]])).toMatchObject({ status: 'posted' });
    expect(await memo(t, '2026-10-20', [['1500', -100], ['1550', 100]])).toMatchObject({ status: 'posted' });
  });

  it('makes a late purchase of August a correction on the third quarter, that takes a supplement', async () => {
    const d = await purchaseDraft(t, '2026-08-14', 'P-aug');
    // Its VAT still is deductible.
    expect(d).toMatchObject({ vatCents: 2100, totalCents: 12100, correctsQuarter: Q3 });
    expect(d.warnings.some((w) => w.code === 'no_vat_return')).toBe(false);
    await updatePurchaseDocumentDraft(t.ctx, { id: d.id, invoiceDate: '2026-08-14' });
    await expect(bookPurchaseDocument(t.ctx, { id: d.id })).rejects.toMatchObject({ code: 'validation', details: { vatCorrection: Q3 } });
    const booked = await bookPurchaseDocument(t.ctx, { id: d.id, vatCorrection: true });
    expect(await vatDateOf(booked.journalEntryId)).toBe('2026-10-01');
    const q = await getVatQuarter(t.ctx, Q3);
    expect(q.openCorrections).toMatchObject({ verdict: 'supplement', supplementDueDate: null, joinsQuarter: null, netVatCents: -2100 });
    expect(q.supplement).toMatchObject({ payableCents: -2100, dueDate: null });
    expect((await getVatQuarter(t.ctx, Q4)).waitingCorrections).toEqual([]);
  });

  it('a late invoice for September is a correction too, and says that it goes with a supplement', async () => {
    const contact = await dutchCustomer(t.ctx, { companyName: 'Klant laat' });
    const d = await createSalesInvoiceDraft(t.ctx, { contactId: contact.id, invoiceDate: '2026-10-28', deliveryDate: '2026-08-20', lines: [{ description: 'Training', unitPriceCents: 10000, vatCodeId: await vat(t, 'V21') }] });
    expect(d.correctsQuarter).toEqual(Q3);
    expect(d.notices[0]).toMatch(/Je doet geen btw-aangifte meer, dus die gaat met een suppletie\.$/);
    await finalizeSalesInvoice(t.ctx, { id: d.id, vatCorrection: true });
    expect(await getSalesInvoice(t.ctx, d.id)).toMatchObject({ vatCents: 2100, correctsQuarter: Q3, vatDate: '2026-10-28' });
  });

  it('closes the supplement and books its payment', async () => {
    await memo(t, '2026-10-29', due(8400), Q3);
    expect(await closeVatSupplement(t.ctx, Q3)).toMatchObject({ payableCents: 8400, dueDate: null });
    expect((await getVatQuarter(t.ctx, Q3)).openCorrections).toBeNull();
    const imp = await importBankFile(t.ctx, { filename: 'nov.csv', bytes: ingCsv(IBAN, [{ date: '2026-11-25', amountCents: -8400, name: 'Belastingdienst' }]) });
    const tx = (await listBankTransactions(t.ctx, { bankAccountId: imp.bankAccountId, status: 'unprocessed' })).items.find((i) => i.amountCents === -8400)!;
    await bookBankTransaction(t.ctx, { id: tx.id, booking: { type: 'vat_payment' } });
    const { rows } = await asOwner<{ cents: string }>(`select sum(l.amount_cents)::text as cents from journal_lines l join ledger_accounts a on a.id = l.ledger_account_id where l.administration_id = $1 and a.system_role in ('vat_payable', 'vat_receivable', 'vat_settlement')`, [t.administrationId]);
    expect(Number(rows[0]!.cents)).toBe(0);
  });

  it('a reversal of September is a correction too now that the quarter is closed', async () => {
    const { reversal } = await getManualEntry(t.ctx, later);
    expect(reversal).toMatchObject({ correctsQuarter: Q3, notice: expect.stringContaining('dus die gaat met een suppletie') });
    await expect(reverseManualEntry(t.ctx, { id: later, date: '2026-11-30' })).rejects.toMatchObject({ details: { vatCorrection: Q3 } });
    const r = await reverseManualEntry(t.ctx, { id: later, date: '2026-11-30', vatCorrection: true });
    expect(await vatDateOf(r.reversalEntryId)).toBe('2026-11-30');
    expect((await getVatQuarter(t.ctx, Q3)).openCorrections).toMatchObject({ verdict: 'supplement', netVatCents: -2100, supplementDueDate: null });
  });
});

describe('the fiscal year', () => {
  it('closes without the quarters that have no return, and a later correction counts in the next year', async () => {
    const t = await createTenant('Jaar zonder Q4');
    await completeSeller(t.ctx, 'Jaar zonder Q4');
    await updateAdministration(t.ctx, { bookkeepingStartDate: '2025-01-01' });
    await memo(t, '2025-08-10', due(21000));
    for (const quarter of [1, 2]) await closeVatQuarter(t.ctx, { year: 2025, quarter, filedOn: '2025-10-20' });
    await updateAdministration(t.ctx, { vatExemptFrom: '2025-10-01' });
    // The third quarter still waits for its return.
    await expect(closeFiscalYear(t.ctx, { year: 2025 })).rejects.toMatchObject({ message: expect.stringMatching(/Q3/) });
    await closeVatQuarter(t.ctx, { year: 2025, quarter: 3, filedOn: '2025-10-20' });
    await closeFiscalYear(t.ctx, { year: 2025 });
    expect(await getPeriodStatus(t.ctx, { year: 2025 })).toMatchObject({ quarters: [{}, {}, {}, { fullLocked: true, vatReturn: null }] });

    const overview = await getYearOverview(t.ctx, { year: 2025 });
    expect(overview.vatQuarters.map((q) => q.quarter)).toEqual([1, 2, 3]);
    const html = renderYearOverviewHtml({ ...overview, generatedOn: '2026-01-05' });
    expect(html).toContain('Vanaf 01-10-2025 doe je geen btw-aangifte meer.');
    expect(html).not.toContain('K4');

    const q3 = { year: 2025, quarter: 3 };
    const late = await memo(t, '2026-02-03', due(150000), q3);
    expect(await vatDateOf(late.journalEntryId)).toBe('2026-02-03');
    // More than EUR 1,000: the eight weeks count.
    expect((await getVatQuarter(t.ctx, q3)).openCorrections).toMatchObject({ verdict: 'supplement', supplementDueDate: expect.any(String), joinsQuarter: null });
    const next = await getYearOverview(t.ctx, { year: 2026 });
    expect(next.vatQuarters).toEqual([]);
    expect(renderYearOverviewHtml({ ...next, generatedOn: '2027-01-05' })).toContain('suppletie nodig, uiterlijk');
    expect(await closeVatSupplement(t.ctx, q3)).toMatchObject({ payableCents: 150000 });
  });
});
