import '../helpers/storage';
import { beforeAll, describe, expect, it } from 'vitest';
import { type BuyerSnapshot, type SellerSnapshot, type VatSnapshot, renderInvoiceHtml } from '../../src/lib/pdf/invoice-html';
import { renderYearOverviewHtml } from '../../src/lib/pdf/year-overview-html';
import { getAdministration, updateAdministration } from '../../src/services/administration';
import { bookBankTransaction, createBookingRule, getBankTransaction, importBankFile, listBankTransactions, reverseBankBooking } from '../../src/services/bank';
import { closeFiscalYear, closeVatQuarter, getVatQuarter } from '../../src/services/closing';
import { confirmLedgerImport, previewLedgerImport, uploadLedgerFile } from '../../src/services/ledger-import';
import { createManualEntryDraft, getManualEntry, postManualEntry, reverseManualEntry } from '../../src/services/manual-entries';
import { confirmOpeningBalance, previewOpeningBalance } from '../../src/services/opening-balance';
import { bookPurchaseDocument, getPurchaseDocument, reversePurchaseDocument, updatePurchaseDocumentDraft, uploadPurchaseDocument } from '../../src/services/purchases';
import { getDashboard, getPeriodStatus, getVatReport, getYearOverview } from '../../src/services/reports';
import { createCreditNoteDraft, createSalesInvoiceDraft, finalizeSalesInvoice, getSalesInvoice, updateSalesInvoiceDraft } from '../../src/services/sales-invoices';
import { mapDbError } from '../../src/services/run';
import { closeVatSupplement } from '../../src/services/vat-supplement';
import { ingCsv } from '../helpers/bank';
import { accountId, asOwner, createTenant, inAppTransaction, vatCodeId } from '../helpers/db';
import { importAuditfile, suggestedMapping } from '../helpers/ledger-import';
import { miniXaf } from '../helpers/mini-xaf';
import { balancesOf } from '../helpers/opening-balance';
import { answer, extractorAnswers, pdfBytes } from '../helpers/purchases';
import { completeSeller, dutchCustomer } from '../helpers/sales';
import { type RawLine, addEntry, attempt, purchase, sale } from '../helpers/vat-corrections';

// B270: an administration with VAT returns that files none any more from the first day of a quarter.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
type Line = [account: string, amountCents: number, vatCode?: string];

const FROM = '2026-10-01';
const Q3 = { year: 2026, quarter: 3 };
const Q4 = { year: 2026, quarter: 4 };
const NO_VAT = { code: 'validation', message: 'Vanaf 01-10-2026 doe je geen btw-aangifte meer. Boek zonder btw: kies de btw-code zonder btw en neem het hele bedrag als kosten of omzet.' };
const FIXED = 'Er is al geboekt vanaf 01-10-2026, dus deze datum ligt vast. Boek eerst tegen wat je vanaf die dag hebt geboekt.';
const withVatFrom = (entryNo: number, date: string) => `Er is al met btw geboekt vanaf 01-10-2026, zoals boeking ${entryNo} van ${date}. Boek die boekingen tegen of crediteer die facturen, en boek ze opnieuw zonder btw. Daarna kun je deze datum kiezen.`;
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

const entryNoOf = async (entryId: string | null) => (await asOwner<{ n: number }>('select entry_no::int as n from journal_entries where id = $1', [entryId])).rows[0]!.n;
/** Setting the day with raw SQL as the app role, rolled back: the message it is refused with, or 'allowed'. */
const tryDay = (t: Tenant, from: string | null) => attempt(app(t), (c) => c.query('update administrations set vat_exempt_from = $2 where id = $1', [t.administrationId, from]));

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
    for (const day of [null, '2027-01-01']) await refused(set(t, day), FIXED);
    // The same day again is no change.
    expect((await updateAdministration(t.ctx, { vatExemptFrom: FROM, city: 'Gouda' })).city).toBe('Gouda');
  });

  it('can be set once what was booked with VAT from that day is undone', async () => {
    const t = await books('Brief komt later', 3, null);
    const d = await purchaseDraft(t, '2026-10-12', 'P-btw');
    expect(d).toMatchObject({ vatCents: 2100 });
    const withVat = await bookPurchaseDocument(t.ctx, { id: d.id });
    const contact = await dutchCustomer(t.ctx);
    const invoice = await finalizeSalesInvoice(t.ctx, { id: (await createSalesInvoiceDraft(t.ctx, { contactId: contact.id, invoiceDate: '2026-10-15', lines: [{ description: 'Advies', unitPriceCents: 50000, vatCodeId: await vat(t, 'V21') }] })).id });
    expect(invoice.vatCents).toBe(10500);
    const [purchaseNo, invoiceNo] = [await entryNoOf(withVat.journalEntryId), await entryNoOf(invoice.journalEntryId)];
    await refused(set(t, FROM), withVatFrom(purchaseNo, '12-10-2026'));
    expect(await tryDay(t, FROM)).toMatch(/there are entries with VAT from it/);

    await reversePurchaseDocument(t.ctx, { id: d.id, date: '2026-10-20' });
    // The invoice is left; the message names it, not the purchase.
    await refused(set(t, FROM), withVatFrom(invoiceNo, '15-10-2026'));
    expect(await tryDay(t, FROM)).toMatch(/there are entries with VAT from it/);

    await finalizeSalesInvoice(t.ctx, { id: (await createCreditNoteDraft(t.ctx, { invoiceId: invoice.id, invoiceDate: '2026-10-21' })).id });
    const again = await purchaseDraft(t, '2026-10-12', 'P-btw');
    await updatePurchaseDocumentDraft(t.ctx, { id: again.id, lines: [{ ledgerAccountId: again.lines[0]!.ledgerAccountId, description: 'Hosting', vatCodeId: await vat(t, 'IGEEN'), amountCents: 12100 }] });
    await bookPurchaseDocument(t.ctx, { id: again.id, confirmDuplicate: true });
    expect(await tryDay(t, FROM)).toBe('allowed');
    expect((await set(t, FROM)).vatExemptFrom).toBe(FROM);
    expect((await getPeriodStatus(t.ctx, { year: 2026 })).quarters[3]!.state).toBe('no_return');
    const report = await getVatReport(t.ctx, { year: 2026, quarter: 4 });
    expect(report.totalCents).toBe(0);
    expect(Object.values(report.rubrics).every((r) => r.baseCents === 0 && r.vatCents === 0)).toBe(true);
  });

  it('can be put right once what was booked from that day is reversed', async () => {
    const t = await books('Verkeerd kwartaal', 2);
    const imp = await importBankFile(t.ctx, { filename: 'okt.csv', bytes: ingCsv(IBAN, [{ date: '2026-10-03', amountCents: -5000, name: 'Winkel' }]) });
    const [item] = (await listBankTransactions(t.ctx, { bankAccountId: imp.bankAccountId, status: 'all' })).items;
    await bookBankTransaction(t.ctx, { id: item!.id, booking: { type: 'direct', ledgerAccountId: await account(t, '4200') } });
    await refused(set(t, '2026-07-01'), FIXED);
    expect(await tryDay(t, '2026-07-01')).toMatch(/is fixed: there are entries from 2026-10-01/);
    await reverseBankBooking(t.ctx, { id: item!.id });
    for (const day of [null, '2026-07-01']) expect(await tryDay(t, day)).toBe('allowed');
    await set(t, null);
    await set(t, FROM);

    const contact = await dutchCustomer(t.ctx);
    const invoice = await finalizeSalesInvoice(t.ctx, { id: (await createSalesInvoiceDraft(t.ctx, { contactId: contact.id, invoiceDate: '2026-10-15', lines: [{ description: 'Advies', unitPriceCents: 50000 }] })).id });
    await refused(set(t, null), FIXED);
    // A credit note is no reversal: both stay final.
    await finalizeSalesInvoice(t.ctx, { id: (await createCreditNoteDraft(t.ctx, { invoiceId: invoice.id, invoiceDate: '2026-10-16' })).id });
    await refused(set(t, null), FIXED);
    expect(await tryDay(t, null)).toMatch(/is fixed: there are entries from 2026-10-01/);
  });

  it('is fixed by a VAT date from that day too', async () => {
    const t = await books('Btw-datum telt', 3);
    // Booked in September; as a correction on the third quarter its VAT counts in October.
    const late = await memo(t, '2026-09-28', due(2100), Q3);
    expect(await vatDateOf(late.journalEntryId)).toBe(FROM);
    await refused(set(t, null), FIXED);
    expect(await tryDay(t, null)).toMatch(/is fixed: there are entries from 2026-10-01/);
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

  it('refuses a line on a VAT account without a rubric in a manual entry, in the service and in the database', async () => {
    const ONLY_TRANSFER = { code: 'validation', message: 'Vanaf 01-10-2026 doe je geen btw-aangifte meer. Op Te betalen btw en Te vorderen btw boek je dan alleen nog een overboeking naar Btw-afdracht of een correctie op een kwartaal van ervoor.' };
    await expect(memo(t, '2026-10-21', [['4200', 2100], ['1500', -2100]])).rejects.toMatchObject(ONLY_TRANSFER);
    await expect(memo(t, '2026-10-21', [['1500', 2100], ['1550', -2000], ['4200', -100]])).rejects.toMatchObject(ONLY_TRANSFER);
    await expect(memo(t, '2026-10-21', [['4200', 2100], ['1500', -2100, 'VGEEN']])).rejects.toMatchObject(ONLY_TRANSFER);
    // Before the day the entry still asks for a VAT code.
    await expect(memo(t, '2026-09-21', [['4200', 2100], ['1500', -2100]])).rejects.toMatchObject({ message: expect.stringContaining('heeft een btw-code nodig') });
    const raw = await inAppTransaction(app(t), async (c) => {
      await addEntry(c, t, { date: '2026-10-21', lines: [['4200', 2100], ['1500', -2100]] });
    });
    expect(mapDbError(raw)).toMatchObject(ONLY_TRANSFER);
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

it('a reversal after that day of VAT in a period that is closed without a return: says beforehand why it is refused', async () => {
  const t = await createTenant('Tegenboeken zonder aangifte');
  await completeSeller(t.ctx, 'Tegenboeken zonder aangifte');
  await updateAdministration(t.ctx, { bookkeepingStartDate: '2025-01-01' });
  const { id } = await memo(t, '2025-11-10', due(2100));
  const purchase = await purchaseDraft(t, '2025-11-12', 'P-dicht');
  await bookPurchaseDocument(t.ctx, { id: purchase.id });
  await updateAdministration(t.ctx, { vatExemptFrom: '2026-01-01' });
  await asOwner(`insert into period_locks (administration_id, kind, start_date, end_date) values ($1, 'full', '2025-01-01', '2025-12-31')`, [t.administrationId]);

  const message = 'Vanaf 01-01-2026 doe je geen btw-aangifte meer. De tegenboeking zou btw op die datum zetten, en dat kan niet meer. Herstel de kosten of de omzet met een memoriaalboeking zonder btw-code.';
  const { reversal } = await getManualEntry(t.ctx, id);
  expect(reversal).toMatchObject({ correctsQuarter: null, notice: message });
  await expect(reverseManualEntry(t.ctx, { id, date: reversal!.date })).rejects.toMatchObject({ code: 'validation', message });
  expect((await getPurchaseDocument(t.ctx, purchase.id)).reversal).toMatchObject({ notice: message });
  await expect(reversePurchaseDocument(t.ctx, { id: purchase.id })).rejects.toMatchObject({ code: 'validation', message });
});

it('a correction with nothing to declare is not in the open list: no return follows to count it in (B253)', async () => {
  const t = await books('Correctie heft op', 3);
  const open = async () => [(await getVatQuarter(t.ctx, Q3)).openCorrections, (await getPeriodStatus(t.ctx, { year: 2026 })).quarters[2]!.openCorrections];
  expect(await open()).toEqual([null, null]);
  const { id } = await memo(t, '2026-10-29', due(8400), Q3);
  expect(await open()).toMatchObject([{ verdict: 'supplement' }, { verdict: 'supplement' }]);
  await reverseManualEntry(t.ctx, { id, date: '2026-10-30', vatCorrection: true });
  expect(await open()).toEqual([null, null]);
  expect((await getDashboard(t.ctx, { date: '2026-11-01' })).vatCorrections).toEqual([]);
  // While a return follows they wait for its closing.
  const other = await books('Correctie wacht', 2, null);
  await memo(other, '2026-08-10', due(8400), { year: 2026, quarter: 2 });
  await memo(other, '2026-08-11', due(-8400, -40000), { year: 2026, quarter: 2 });
  expect((await getVatQuarter(other.ctx, { year: 2026, quarter: 2 })).openCorrections).toMatchObject({ verdict: 'nothing_to_declare', joinsQuarter: Q3 });
});

describe('an import after the day was set', () => {
  const fresh = async (name: string, from: string) => {
    const t = await createTenant(name);
    await updateAdministration(t.ctx, { vatExemptFrom: from });
    return t;
  };
  const textOf = (day: string, what: string, start: string) =>
    `Bij Instellingen staat dat je vanaf ${day} geen btw-aangifte meer doet, maar met ${what} begint je boekhouding in Daelder pas op ${start}. Maak die dag daar eerst leeg, of kies de eerste dag van een later kwartaal.`;

  it('says in the preview of an auditfile that the day comes first, and goes through with a later day', async () => {
    const t = await fresh('Auditfile na de dag', '2025-10-01');
    const bytes = miniXaf({ startDate: '2025-01-01', endDate: '2025-11-30', opening: [['1300', 2000], ['0500', -2000]], txs: [{ date: '2025-04-10', lines: [['1300', 10000, 'A'], ['8000', -10000]] }] });
    const preview = await uploadLedgerFile(t.ctx, { filename: 'a.xaf', bytes });
    const message = textOf('01-10-2025', 'deze auditfile', '01-12-2025');
    expect(preview.blockers).toEqual([message]);
    const input = { documentId: preview.documentId, ...suggestedMapping(preview) };
    await expect(confirmLedgerImport(t.ctx, input)).rejects.toMatchObject({ code: 'validation', message });
    await updateAdministration(t.ctx, { vatExemptFrom: '2026-01-01' });
    expect((await previewLedgerImport(t.ctx, { documentId: preview.documentId })).blockers).toEqual([]);
    expect(await confirmLedgerImport(t.ctx, input)).toMatchObject({ bookkeepingStartDate: '2025-12-01' });
    expect((await getAdministration(t.ctx)).vatExemptFrom).toBe('2026-01-01');
  });

  it('says it in the preview of an opening balance, and takes the day itself as the start', async () => {
    const t = await fresh('Beginbalans na de dag', '2025-10-01');
    const input = { startYear: 2026, balances: await balancesOf(t.ctx, { '1190': 5000, '0500': -5000 }) };
    const message = textOf('01-10-2025', 'deze beginbalans', '01-01-2026');
    expect((await previewOpeningBalance(t.ctx, input)).problems).toContainEqual({ step: 'start', key: null, message });
    await expect(confirmOpeningBalance(t.ctx, input)).rejects.toMatchObject({ code: 'conflict' });
    await updateAdministration(t.ctx, { vatExemptFrom: '2026-01-01' });
    expect(await confirmOpeningBalance(t.ctx, input)).toMatchObject({ startDate: '2026-01-01' });
  });
});

describe('the VAT report', () => {
  it('says that no return is filed any more over a period wholly from the day, and nothing over any other', async () => {
    const t = await books('Overzicht na de dag', 2);
    const notice = { code: 'no_vat_return', message: 'Vanaf 01-10-2026 doe je geen btw-aangifte meer.' };
    for (const q of [Q4, { year: 2027 }, { from: '2026-10-01', to: '2026-10-31' }, { from: '2026-11-10', to: '2026-11-20' }]) expect((await getVatReport(t.ctx, q)).notices).toContainEqual(notice);
    for (const q of [Q3, { year: 2026 }, { from: '2026-09-30', to: '2026-12-31' }]) expect((await getVatReport(t.ctx, q)).notices.map((n) => n.code)).not.toContain('no_vat_return');
    // Without a return there is none to check the yearly corrections with.
    expect((await getVatReport(t.ctx, Q4)).notices.map((n) => n.code)).not.toContain('year_end_corrections');
    // Private use goes in the last return of the year, which is the one over the third quarter (B287).
    for (const q of [Q3, { year: 2026 }]) {
      expect((await getVatReport(t.ctx, q)).notices.find((n) => n.code === 'year_end_corrections')?.message).toMatch(/Dat is het derde kwartaal van 2026, want vanaf 01-10-2026 doe je geen btw-aangifte meer\.$/);
    }
    expect((await getVatReport(t.ctx, { year: 2027 })).notices.map((n) => n.code)).not.toContain('year_end_corrections');
    await updateAdministration(t.ctx, { vatExemptFrom: null });
    expect((await getVatReport(t.ctx, Q4)).notices.map((n) => n.code)).not.toContain('no_vat_return');
  });
});

describe('the last day for a supplement of up to EUR 1,000', () => {
  const dueDates = async (t: Tenant) => (await getVatQuarter(t.ctx, { year: 2026, quarter: 1 })).supplements.map((s) => s.dueDate);

  it('stays when the supplement was closed while returns followed, and falls away only when none did', async () => {
    const t = await books('Suppletie voor de dag', 2, null);
    const Q1 = { year: 2026, quarter: 1 };
    await memo(t, '2026-07-05', due(2100), Q1);
    const closed = await closeVatSupplement(t.ctx, Q1);
    expect(closed.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // The return over the third quarter followed it, also after that one is closed.
    await updateAdministration(t.ctx, { vatExemptFrom: FROM });
    expect(await dueDates(t)).toEqual([closed.dueDate]);
    await closeVatQuarter(t.ctx, { ...Q3, filedOn: '2026-10-20' });
    expect(await dueDates(t)).toEqual([closed.dueDate]);
    // With the day at the start of the third quarter none had followed.
    const early = await books('Suppletie na de dag', 2, '2026-07-01');
    await memo(early, '2026-07-05', due(2100), Q1);
    expect((await closeVatSupplement(early.ctx, Q1)).dueDate).toBeNull();
    expect(await dueDates(early)).toEqual([null]);
  });
});

describe('a service from abroad around the day (B166)', () => {
  const service = async (t: Tenant, deliveryDate: string, number: string) => {
    const d = await purchaseDraft(t, '2026-10-05', number);
    const line = { ledgerAccountId: d.lines[0]!.ledgerAccountId, description: 'Advies', vatCodeId: await vat(t, 'IEUD'), amountCents: 10000 };
    return updatePurchaseDocumentDraft(t.ctx, { id: d.id, deliveryDate, lines: [line] });
  };
  const withoutVat = (d: { warnings: { code: string }[] }) => d.warnings.some((w) => w.code === 'no_vat_return');

  it('has its VAT when it was delivered before the day, and is refused when it was not', async () => {
    const t = await books('Dienst open kwartaal', 2);
    const before = await service(t, '2026-09-20', 'EU-1');
    expect(withoutVat(before)).toBe(false);
    const booked = await bookPurchaseDocument(t.ctx, { id: before.id });
    expect(await vatDateOf(booked.journalEntryId)).toBe('2026-09-20');
    expect((await entryLines(booked.journalEntryId)).map((l) => l[2]).filter(Boolean).sort()).toEqual(['4b', '4b', '5b']);

    const after = await service(t, '2026-10-05', 'EU-2');
    expect(withoutVat(after)).toBe(true);
    await expect(bookPurchaseDocument(t.ctx, { id: after.id })).rejects.toMatchObject(NO_VAT);
  });

  it('is a correction when the third quarter is closed', async () => {
    const t = await books('Dienst dicht kwartaal', 3);
    const d = await service(t, '2026-09-20', 'EU-3');
    expect(d.correctsQuarter).toEqual(Q3);
    await expect(bookPurchaseDocument(t.ctx, { id: d.id })).rejects.toMatchObject({ details: { vatCorrection: Q3 } });
    const booked = await bookPurchaseDocument(t.ctx, { id: d.id, vatCorrection: true });
    expect(booked.correctsQuarter).toEqual(Q3);
    expect(await vatDateOf(booked.journalEntryId)).toBe('2026-10-05');
  });
});

describe('a service delivered in a period that is closed without a return in Daelder, invoiced from the day', () => {
  const DAY = '2026-07-01';
  const INVOICED = '2026-08-10';
  const closeYear = (t: Tenant) => asOwner(`insert into period_locks (administration_id, kind, start_date, end_date) values ($1, 'full', '2025-01-01', '2025-12-31')`, [t.administrationId]);
  const withCode = async (t: Tenant, id: string, code: string) => {
    const { lines } = await getPurchaseDocument(t.ctx, id);
    return updatePurchaseDocumentDraft(t.ctx, { id, lines: [{ ledgerAccountId: lines[0]!.ledgerAccountId, description: 'Advies', vatCodeId: await vat(t, code), amountCents: 10000 }] });
  };
  const service = async (t: Tenant, invoiceDate: string, deliveryDate: string) => {
    const d = await purchaseDraft(t, invoiceDate, 'EU-dicht');
    await updatePurchaseDocumentDraft(t.ctx, { id: d.id, deliveryDate });
    return withCode(t, d.id, 'IEUD');
  };
  const years = async (name: string) => {
    const t = await createTenant(name);
    await updateAdministration(t.ctx, { bookkeepingStartDate: '2025-01-01', vatExemptFrom: DAY });
    return t;
  };
  const supplement = (quarter: string) =>
    `op de factuurdatum doe je geen btw-aangifte meer, dus die btw gaat met een suppletie bij de Belastingdienst, ook als het om EUR 1.000 of minder gaat. Die maak je buiten Daelder, want de aangifte over ${quarter} is niet in Daelder afgesloten. Kies daarna in dit concept de code zonder btw: de btw staat dan in de suppletie en komt niet nog eens in Daelder.`;

  /** Booking is refused with this text, emptying the delivery date does not help, and the code without VAT does. */
  async function expectOnlyWithoutVat(t: Tenant, id: string, deliveryDate: string, message: string) {
    await expect(bookPurchaseDocument(t.ctx, { id })).rejects.toMatchObject({ code: 'conflict', message });
    await updatePurchaseDocumentDraft(t.ctx, { id, deliveryDate: null });
    await withCode(t, id, 'IEUD');
    await expect(bookPurchaseDocument(t.ctx, { id })).rejects.toMatchObject({ code: 'validation', message: expect.stringMatching(/^Vanaf 01-07-2026 doe je geen btw-aangifte meer\./) });
    await updatePurchaseDocumentDraft(t.ctx, { id, deliveryDate });
    await withCode(t, id, 'IGEEN');
    const booked = await bookPurchaseDocument(t.ctx, { id });
    expect(booked).toMatchObject({ status: 'booked', invoiceDate: INVOICED, deliveryDate, vatCents: 0, totalCents: 10000, correctsQuarter: null });
    expect((await entryLines(booked.journalEntryId)).map(([, cents, rubric]) => [cents, rubric])).toEqual([[10000, null], [-10000, null]]);
  }

  it('in an imported quarter: a supplement outside Daelder, and then the code without VAT', async () => {
    const t = await createTenant('Dienst geimporteerd kwartaal');
    await importAuditfile(t.ctx, miniXaf({ startDate: '2026-01-01', endDate: '2026-03-31', opening: [['1300', 2000], ['0500', -2000]], txs: [{ date: '2026-02-10', lines: [['1300', 10000, 'A'], ['8000', -10000]] }] }));
    await updateAdministration(t.ctx, { vatExemptFrom: DAY });
    const d = await service(t, INVOICED, '2026-03-31');
    await expectOnlyWithoutVat(t, d.id, '2026-03-31', `De btw van dit stuk hoort bij de leverdatum 31-03-2026, en die periode is geïmporteerd uit een auditfile. Is die btw al aangegeven, kies dan de code zonder btw. Zo niet: ${supplement('het eerste kwartaal van 2026')}`);
  });

  it('in a closed fiscal year: the same', async () => {
    const t = await years('Dienst dicht boekjaar');
    await closeYear(t);
    const d = await service(t, INVOICED, '2025-12-31');
    await expectOnlyWithoutVat(t, d.id, '2025-12-31', `De btw van dit stuk hoort bij de leverdatum 31-12-2025, en de btw van die periode is al afgesloten. Is die btw al aangegeven, kies dan de code zonder btw. Zo niet: ${supplement('het vierde kwartaal van 2025')}`);
  });

  it('in place of a document that was reversed in that quarter: the same', async () => {
    const t = await years('Dienst vervangt stuk');
    const first = await service(t, '2026-01-10', '2025-12-31');
    await bookPurchaseDocument(t.ctx, { id: first.id });
    const again = await reversePurchaseDocument(t.ctx, { id: first.id });
    await closeYear(t);
    await updatePurchaseDocumentDraft(t.ctx, { id: again.id, invoiceDate: INVOICED });
    await withCode(t, again.id, 'IEUD');
    const text = supplement('het vierde kwartaal van 2025');
    await expectOnlyWithoutVat(t, again.id, '2025-12-31', `De btw van dit stuk hoort bij de leverdatum 31-12-2025, en de btw van die periode is al afgesloten. De tegenboeking van het vorige stuk heeft de btw uit de aangifte gehaald. ${text[0]!.toUpperCase()}${text.slice(1)}`);
  });
});

describe('a purchase draft whose date moves across the day', () => {
  const CHECK = { code: 'lines_without_vat', message: 'De regels van deze bon hebben geen btw, maar met deze datum doe je nog btw-aangifte. Controleer de btw-codes.' };

  it('is proposed again for the new date, both ways', async () => {
    const t = await books('Datum schuift', 2);
    const d = await purchaseDraft(t, '2026-10-12', 'P-1');
    expect(d.lines).toMatchObject([{ vatCode: 'IGEEN', amountCents: 12100 }]);
    const september = await updatePurchaseDocumentDraft(t.ctx, { id: d.id, invoiceDate: '2026-09-12' });
    expect(september).toMatchObject({ vatCents: 2100, totalCents: 12100, lines: [{ vatCode: 'I21', amountCents: 10000, vatCents: 2100 }] });
    expect(september.warnings).not.toContainEqual(CHECK);
    const october = await updatePurchaseDocumentDraft(t.ctx, { id: d.id, invoiceDate: '2026-10-12' });
    expect(october).toMatchObject({ vatCents: 0, totalCents: 12100, lines: [{ vatCode: 'IGEEN', amountCents: 12100 }] });
    // A date on the same side changes no line.
    await updatePurchaseDocumentDraft(t.ctx, { id: d.id, lines: [{ ledgerAccountId: d.lines[0]!.ledgerAccountId, description: 'Zelf', amountCents: 12000 }] });
    expect((await updatePurchaseDocumentDraft(t.ctx, { id: d.id, invoiceDate: '2026-10-13' })).lines).toMatchObject([{ description: 'Zelf', amountCents: 12000 }]);
  });

  it('keeps lines that were changed, and says to check their VAT codes', async () => {
    const t = await books('Regels blijven', 2);
    const d = await purchaseDraft(t, '2026-10-12', 'P-2');
    const line = { ledgerAccountId: d.lines[0]!.ledgerAccountId, description: 'Zelf', amountCents: 12100 };
    expect((await updatePurchaseDocumentDraft(t.ctx, { id: d.id, lines: [line] })).warnings).not.toContainEqual(CHECK);
    const moved = await updatePurchaseDocumentDraft(t.ctx, { id: d.id, invoiceDate: '2026-09-12' });
    expect(moved.lines).toMatchObject([{ description: 'Zelf', vatCode: 'IGEEN', amountCents: 12100 }]);
    expect(moved.warnings).toContainEqual(CHECK);
    const fixed = await updatePurchaseDocumentDraft(t.ctx, { id: d.id, lines: [{ ...line, vatCodeId: await vat(t, 'I21'), amountCents: 10000 }] });
    expect(fixed.warnings).not.toContainEqual(CHECK);
  });

  it('says nothing without the day, or when the document itself has no VAT', async () => {
    const plain = await books('Geen dag', 2, null);
    const d = await purchaseDraft(plain, '2026-09-12', 'P-3');
    const line = { ledgerAccountId: d.lines[0]!.ledgerAccountId, description: 'Zelf', vatCodeId: await vat(plain, 'IGEEN'), amountCents: 12100 };
    expect((await updatePurchaseDocumentDraft(plain.ctx, { id: d.id, lines: [line] })).warnings).not.toContainEqual(CHECK);
    const t = await books('Bon zonder btw', 2);
    extractorAnswers(answer({ invoice_number: 'P-4', invoice_date: '2026-09-12', due_date: null, delivery_date: null, total_amount: '50.00', vat_lines: [], vat_treatment: 'none' }));
    const without = await uploadPurchaseDocument(t.ctx, { filename: 'P-4.pdf', bytes: pdfBytes() });
    expect(without.lines).toMatchObject([{ vatCode: 'IGEEN' }]);
    expect(without.warnings).not.toContainEqual(CHECK);
  });
});

describe('a supply of before the day, invoiced from it', () => {
  const REFUSED = expect.stringMatching(/^De leverdatum ligt voor 01-10-2026, .* of vraag de Belastingdienst hoe je deze btw aangeeft\.$/);
  const invoice = async (t: Tenant, invoiceDate: string, deliveryDate: string | null, code?: string) => {
    const contact = await dutchCustomer(t.ctx);
    return createSalesInvoiceDraft(t.ctx, { contactId: contact.id, invoiceDate, deliveryDate, lines: [{ description: 'Training', unitPriceCents: 10000, ...(code ? { vatCodeId: await vat(t, code) } : {}) }] });
  };

  it('has VAT by default, and says why it cannot become final', async () => {
    const t = await books('Levering ervoor', 2);
    const d = await invoice(t, '2026-10-05', '2026-09-20');
    expect(d).toMatchObject({ vatCents: 2100, totalCents: 12100, vatDate: null, lateInvoice: null, correctsQuarter: null, notices: [REFUSED], lines: [{ vatCode: 'V21' }] });
    await expect(finalizeSalesInvoice(t.ctx, { id: d.id })).rejects.toMatchObject({ code: 'validation', message: REFUSED });
    // The supply of October, and one without a delivery date, have no VAT as before.
    for (const deliveryDate of ['2026-10-01', null]) expect(await invoice(t, '2026-10-05', deliveryDate)).toMatchObject({ vatCents: 0, lines: [{ vatCode: 'VGEEN' }] });

    // With the date on which it was really issued it is in the third quarter.
    await updateSalesInvoiceDraft(t.ctx, { id: d.id, invoiceDate: '2026-09-30' });
    const final = await finalizeSalesInvoice(t.ctx, { id: d.id });
    expect(final).toMatchObject({ vatCents: 2100, vatDate: '2026-09-30', notices: [] });
    expect(await getVatQuarter(t.ctx, Q3)).toMatchObject({ payableCents: 2100 });
  });

  it('becomes final without VAT for a return, as in an administration with returns', async () => {
    const t = await books('Levering vrijgesteld', 2);
    const d = await invoice(t, '2026-10-05', '2026-09-20', 'VVRIJ');
    expect(d).toMatchObject({ vatCents: 0, notices: [] });
    expect(await finalizeSalesInvoice(t.ctx, { id: d.id })).toMatchObject({ status: 'final', vatCents: 0 });
    const [row] = (await asOwner<{ vat: VatSnapshot }>('select vat_snapshot as vat from sales_invoices where id = $1', [d.id])).rows;
    expect(row!.vat.withoutVat).toBeUndefined();
  });
});

describe('a credit note from the day on an invoice with VAT of before it (B199)', () => {
  const NOTICE = 'Deze creditfactuur heeft geen btw, omdat je vanaf 01-10-2026 geen btw-aangifte meer doet. De btw van de oorspronkelijke factuur vraag je zelf terug bij de Belastingdienst.';
  const september = async (t: Tenant, lines: { description: string; quantityMilli?: number; unitPriceCents: number }[], code = 'V21') => {
    const contact = await dutchCustomer(t.ctx);
    const vatCode = await vat(t, code);
    const d = await createSalesInvoiceDraft(t.ctx, { contactId: contact.id, invoiceDate: '2026-09-10', lines: lines.map((l) => ({ ...l, vatCodeId: vatCode })) });
    return finalizeSalesInvoice(t.ctx, { id: d.id });
  };

  it('has no VAT and takes the whole amount off the revenue', async () => {
    const t = await books('Credit erna', 2);
    // 3 x 33,33 and 2 x 0,01 at 21%: 100,01 + 21,00. No price per unit gives the amount with VAT of both lines.
    const orig = await september(t, [{ description: 'Uren', quantityMilli: 3000, unitPriceCents: 3333 }, { description: 'Korrel', quantityMilli: 2000, unitPriceCents: 1 }]);
    expect(orig).toMatchObject({ subtotalCents: 10001, vatCents: 2100, totalCents: 12101 });
    const d = await createCreditNoteDraft(t.ctx, { invoiceId: orig.id, invoiceDate: '2026-10-20' });
    expect(d).toMatchObject({ vatCents: 0, totalCents: 12101, vatDate: null, notices: [NOTICE] });
    expect(d.lines.map((l) => [l.vatCode, l.lineTotalCents])).toEqual([['VGEEN', 12099], ['VGEEN', 2]]);
    const credit = await finalizeSalesInvoice(t.ctx, { id: d.id });
    expect(credit).toMatchObject({ status: 'final', vatCents: 0, totalCents: 12101, notices: [NOTICE] });
    expect(await entryLines(credit.journalEntryId)).toEqual(expect.arrayContaining([['1100', -12101, null], ['8000', 12101, null]]));
    expect((await getSalesInvoice(t.ctx, orig.id)).openCents).toBe(0);
    // The VAT stays in the return of the third quarter.
    expect(await getVatQuarter(t.ctx, Q3)).toMatchObject({ payableCents: 2100 });
  });

  it('keeps the quantity when the price per unit with VAT is exact', async () => {
    const t = await books('Credit aantal', 2);
    const orig = await september(t, [{ description: 'Uren', quantityMilli: 3000, unitPriceCents: 1000 }]);
    const d = await createCreditNoteDraft(t.ctx, { invoiceId: orig.id, invoiceDate: '2026-10-20' });
    expect(d.lines).toMatchObject([{ quantityMilli: 3000, unitPriceCents: 1210, lineTotalCents: 3630 }]);
    // Not more than the invoice.
    await updateSalesInvoiceDraft(t.ctx, { id: d.id, lines: [{ description: 'Te veel', unitPriceCents: 3631 }] });
    await expect(finalizeSalesInvoice(t.ctx, { id: d.id })).rejects.toMatchObject({ message: 'Er wordt meer gecrediteerd dan de oorspronkelijke factuur.' });
  });

  it('with a VAT code it is refused, and before the day it has the VAT of the invoice', async () => {
    const t = await books('Credit met code', 2);
    const orig = await september(t, [{ description: 'Uren', unitPriceCents: 10000 }]);
    const before = await createCreditNoteDraft(t.ctx, { invoiceId: orig.id, invoiceDate: '2026-09-30' });
    expect(before).toMatchObject({ vatCents: 2100, totalCents: 12100, notices: [], lines: [{ vatCode: 'V21' }] });
    const moved = await updateSalesInvoiceDraft(t.ctx, { id: before.id, invoiceDate: '2026-10-20' });
    expect(moved.notices).toEqual(['Vanaf 01-10-2026 doe je geen btw-aangifte meer. Met deze datum boek je zonder btw.']);
    await expect(finalizeSalesInvoice(t.ctx, { id: before.id })).rejects.toMatchObject(NO_VAT);
  });

  it('a draft that gets a date of before the day says that its lines have no VAT', async () => {
    const t = await books('Credit terug', 2);
    const orig = await september(t, [{ description: 'Uren', unitPriceCents: 10000 }]);
    const d = await createCreditNoteDraft(t.ctx, { invoiceId: orig.id, invoiceDate: '2026-10-20' });
    const moved = await updateSalesInvoiceDraft(t.ctx, { id: d.id, invoiceDate: '2026-09-30' });
    expect(moved.lines).toMatchObject([{ vatCode: 'VGEEN', lineTotalCents: 12100 }]);
    expect(moved.notices).toEqual(['De regels van deze creditfactuur hebben geen btw, maar de factuur had btw en met deze datum doe je nog btw-aangifte. Controleer de btw-codes en de bedragen.']);
    // With the code of the invoice again it says nothing.
    const fixed = await updateSalesInvoiceDraft(t.ctx, { id: d.id, lines: [{ description: 'Uren', unitPriceCents: 10000, vatCodeId: await vat(t, 'V21') }] });
    expect(fixed).toMatchObject({ vatCents: 2100, notices: [] });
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
