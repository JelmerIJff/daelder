import '../helpers/storage';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MAX_PAID_FOUND } from '../../src/core/bank-pick';
import { setExtractor } from '../../src/lib/extraction';
import { updateAdministration } from '../../src/services/administration';
import { type BankBookingInput, bookBankTransaction, getBankTransaction, importBankFile, listBankTransactions, listPickableItems, reverseBankBooking, searchPaidItems } from '../../src/services/bank';
import { closeVatQuarter, getVatQuarter } from '../../src/services/closing';
import { ServiceError } from '../../src/services/context';
import { getJournalEntry } from '../../src/services/journal';
import { bookPurchaseDocument, getPurchaseDocument, reversePurchaseDocument, updatePurchaseDocumentDraft, uploadPurchaseDocument } from '../../src/services/purchases';
import { createManualEntryDraft, postManualEntry } from '../../src/services/manual-entries';
import { getDashboard, listOpenItems } from '../../src/services/reports';
import { createSalesInvoiceDraft, finalizeSalesInvoice, getSalesInvoice } from '../../src/services/sales-invoices';
import { ingCsv } from '../helpers/bank';
import { accountId, asOwner, createTenant, vatCodeId } from '../helpers/db';
import { answer, extractorAnswers, pdfBytes } from '../helpers/purchases';
import { completeSeller, dutchCustomer, finalInvoice } from '../helpers/sales';

// One bank transaction over several ledger accounts (B283), and a payment that is too high as a credit on the document (B284).

type Tenant = Awaited<ReturnType<typeof createTenant>>;
const IBAN = 'NL13TEST0123456789';
const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e instanceof ServiceError ? { code: e.code, message: e.message, details: e.details } : String(e)));

afterEach(() => setExtractor(null));

/** One new transaction. */
async function importTx(T: Tenant, date: string, amountCents: number, name = 'Tegenpartij', description?: string) {
  const before = new Set((await listBankTransactions(T.ctx, { status: 'all', limit: 100 })).items.map((t) => t.id));
  await importBankFile(T.ctx, { filename: 'ing.csv', bytes: ingCsv(IBAN, [{ date, amountCents, name, ...(description ? { description } : {}) }]) });
  return (await listBankTransactions(T.ctx, { status: 'all', limit: 100 })).items.find((t) => !before.has(t.id))!.id;
}

/** [account, amount, rubric, description] of every line of every entry of the transaction, oldest entry first. */
async function entries(transactionId: string) {
  const r = await asOwner<{ entry_no: number; code: string; amount: number; rubric: string | null; description: string | null }>(
    `select e.entry_no::int, a.code, l.amount_cents::int as amount, l.vat_rubric as rubric, l.description
       from journal_entries e join journal_lines l on l.entry_id = e.id join ledger_accounts a on a.id = l.ledger_account_id
      where e.bank_transaction_id = $1 order by e.entry_no, l.line_no`,
    [transactionId],
  );
  return [...new Set(r.rows.map((x) => x.entry_no))].map((no) => r.rows.filter((x) => x.entry_no === no).map((x) => [x.code, x.amount, x.rubric, x.description]));
}

describe('one bank transaction over several ledger accounts (B283)', () => {
  let T: Tenant;
  beforeAll(async () => {
    T = await createTenant('Bank verdelen');
  });
  const line = async (code: string, amountCents: number, vat?: string, description?: string, t = T) => ({ ledgerAccountId: await accountId(t.administrationId, code), vatCodeId: vat ? await vatCodeId(t.administrationId, vat) : null, amountCents, ...(description ? { description } : {}) });
  const split = async (...lines: Parameters<typeof line>[]): Promise<BankBookingInput> => ({ type: 'split', lines: await Promise.all(lines.map((l) => line(...l))) });

  it('books each line on its account in one entry, with its description, and reverses it as a whole', async () => {
    const id = await importTx(T, '2026-04-01', -50_000, 'Bank lening');
    const booked = await bookBankTransaction(T.ctx, { id, booking: await split(['4900', 12_345, undefined, 'Rente april'], ['1690', 37_655]) });
    expect(booked).toMatchObject({ status: 'processed', warnings: [] });
    const lines = [['1000', -50_000, null, null], ['4900', 12_345, null, 'Rente april'], ['1690', 37_655, null, null]];
    expect(await entries(id)).toEqual([lines]);
    expect((await reverseBankBooking(T.ctx, { id })).status).toBe('unprocessed');
    expect(await entries(id)).toEqual([lines, lines.map(([code, amount, rubric, text]) => [code, -(amount as number), rubric, text])]);
  });

  it('a payout with the costs withheld: turnover and minus costs, each with its own VAT and warning', async () => {
    const id = await importTx(T, '2026-04-02', 10_890, 'Betaaldienst');
    const booked = await bookBankTransaction(T.ctx, { id, booking: await split(['8000', 12_100, 'V21'], ['4220', -1210, 'I21']) });
    expect(booked.warnings.map((w) => w.code)).toEqual(['revenue_without_invoice', 'vat_without_document']);
    expect(await entries(id)).toEqual([[['1000', 10_890, null, null], ['8000', -10_000, '1a', null], ['1500', -2100, '1a', null], ['4220', 1000, null, null], ['1400', 210, '5b', null]]]);
  });

  it('refuses what a direct booking refuses, on any line, and lines that do not add up', async () => {
    const id = await importTx(T, '2026-04-03', -10_000);
    const refused = async (...lines: Parameters<typeof line>[]) => refusal(bookBankTransaction(T.ctx, { id, booking: await split(...lines) }));
    for (const [lines, message] of [
      [[['4220', 5000], ['1600', 5000]], /via een factuur of bon/],
      [[['4220', 5000], ['1000', 5000]], /tussen eigen rekeningen/],
      [[['4220', 5000, 'V21'], ['4900', 5000]], /verkoopcode en hoort bij een omzetrekening/],
      [[['8000', 5000, 'I21'], ['4900', 5000]], /inkoopcode en hoort bij een kosten/],
      // Money out on a negative line comes in: the text is that of a sale.
      [[['4220', 15_000], ['8000', -5000, 'VEUD']], /Maak een verkoopfactuur voor deze klant en koppel/],
      [[['4220', 5000], ['4900', 4000]], /nog EUR 10,00 te verdelen/],
      [[['4220', 5000], ['4900', 6000]], /EUR 10,00 te veel verdeeld/],
    ] as [Parameters<typeof line>[], RegExp][]) {
      expect(await refused(...lines)).toMatchObject({ code: 'validation', message: expect.stringMatching(message) });
    }
    expect(await refused(['4220', 10_000])).toMatchObject({ code: 'validation' });
    expect(await refused(['4220', 10_000], ['4900', 0])).toMatchObject({ code: 'validation' });
    const other = await createTenant('Bank verdelen ander');
    const foreign = { type: 'split' as const, lines: [await line('4220', 5000), await line('4900', 5000, undefined, undefined, other)] };
    expect(await refusal(bookBankTransaction(T.ctx, { id, booking: foreign }))).toMatchObject({ code: 'not_found' });
    expect(await entries(id)).toEqual([]);
  });

  it('with VAT on one line in a closed quarter it is a correction on that quarter, after confirmation (B250)', async () => {
    const t = await createTenant('Bank verdelen correctie');
    await updateAdministration(t.ctx, { bookkeepingStartDate: '2026-01-01' });
    await closeVatQuarter(t.ctx, { year: 2026, quarter: 1 });
    const id = await importTx(t, '2026-02-10', -12_100);
    const booking = { type: 'split' as const, lines: [await line('4220', 6050, 'I21', undefined, t), await line('4900', 6050, undefined, undefined, t)] };
    expect(await refusal(bookBankTransaction(t.ctx, { id, booking }))).toMatchObject({ code: 'validation', details: { vatCorrection: { year: 2026, quarter: 1 } } });
    const booked = await bookBankTransaction(t.ctx, { id, booking, vatCorrection: true });
    expect((await getJournalEntry(t.ctx, booked.journalEntryId!)).date).toBe('2026-02-10');
    expect((await getVatQuarter(t.ctx, { year: 2026, quarter: 1 })).openCorrections).toMatchObject({ netVatCents: -1050 });
  });

  it('a VAT code from the day that no return is filed is refused on a line, as in a direct booking (B270)', async () => {
    const t = await createTenant('Bank verdelen KOR');
    await updateAdministration(t.ctx, { vatExemptFrom: '2026-07-01' });
    const id = await importTx(t, '2026-08-01', -12_100);
    const direct = await refusal(bookBankTransaction(t.ctx, { id, booking: { type: 'direct', ledgerAccountId: await accountId(t.administrationId, '4220'), vatCodeId: await vatCodeId(t.administrationId, 'I21') } }));
    expect(direct).toMatchObject({ code: 'validation' });
    expect(await refusal(bookBankTransaction(t.ctx, { id, booking: { type: 'split', lines: [await line('4220', 6050, 'I21', undefined, t), await line('4900', 6050, undefined, undefined, t)] } }))).toEqual(direct);
  });
});

describe('a payment that is too high stays as a credit on the document (B284)', () => {
  let T: Tenant;
  let customer: string;
  beforeAll(async () => {
    T = await createTenant('Bank tegoed');
    await completeSeller(T.ctx);
    customer = (await dutchCustomer(T.ctx)).id;
  });
  const sale = (id: string) => ({ kind: 'sales_invoice' as const, id });
  const bought = (id: string) => ({ kind: 'purchase_document' as const, id });
  const match = (id: string, items: (ReturnType<typeof sale> | ReturnType<typeof bought>)[], over: object = {}) => bookBankTransaction(T.ctx, { id, booking: { type: 'match', items, ...over } });
  const openOf = async (id: string) => (await listOpenItems(T.ctx, { limit: 100 })).items.find((i) => i.documentId === id);

  let purchases = 0;
  async function purchase() {
    extractorAnswers(answer({ invoice_number: `VH-${++purchases}` }));
    const doc = await uploadPurchaseDocument(T.ctx, { filename: 'bon.pdf', bytes: pdfBytes() });
    if (!doc.contactId) await updatePurchaseDocumentDraft(T.ctx, { id: doc.id, newSupplier: { companyName: 'Voorbeeld Hosting B.V.', countryCode: 'NL' } });
    return bookPurchaseDocument(T.ctx, { id: doc.id });
  }

  it('the whole payment is on debtors, the invoice is paid and shows with a negative open amount', async () => {
    const inv = await finalInvoice(T.ctx, customer);
    const before = (await getDashboard(T.ctx)).sales;
    const id = await importTx(T, '2026-06-20', 13_000, 'Klant BV');
    expect(await refusal(match(id, [sale(inv.id)]))).toMatchObject({ code: 'validation', message: expect.stringMatching(/meer betaald.*tegoed.*betalingsverschil.*meer facturen/) });
    expect(await refusal(match(id, [sale(inv.id)], { difference: 'keep_credit', differenceCents: 800 }))).toMatchObject({ message: expect.stringContaining('EUR 9,00, niet EUR 8,00') });
    const booked = await match(id, [sale(inv.id)], { difference: 'keep_credit' });
    expect(booked.warnings).toEqual([{ code: 'sales_credit', message: expect.stringMatching(/tegoed van de klant.*geen btw geboekt.*vooruitbetaling/) }]);
    expect(await entries(id)).toEqual([[['1000', 13_000, null, null], ['1100', -13_000, null, null]]]);
    expect(await getSalesInvoice(T.ctx, inv.id)).toMatchObject({ openCents: -900, paid: true });
    expect(await openOf(inv.id)).toMatchObject({ openCents: -900, documentTotalCents: 12_100, daysOverdue: 0 });
    expect((await listPickableItems(T.ctx)).items.find((i) => i.id === inv.id)).toMatchObject({ openCents: -900, creditNote: false, overpaid: true });
    // As an open credit note: it lowers what is open, and it is never overdue.
    expect((await getDashboard(T.ctx)).sales).toEqual({ openCount: before.openCount, openCents: before.openCents - 13_000, overdueCount: before.overdueCount - 1, overdueCents: before.overdueCents - 12_100 });
    await reverseBankBooking(T.ctx, { id });
    expect(await getSalesInvoice(T.ctx, inv.id)).toMatchObject({ openCents: 12_100, paid: false });
  });

  it('paying it back is a payment on that invoice, and the app proposes it', async () => {
    const inv = await finalInvoice(T.ctx, customer);
    await match(await importTx(T, '2026-06-21', 13_234, 'Klant BV'), [sale(inv.id)], { difference: 'keep_credit', differenceCents: 1134 });
    const refund = await importTx(T, '2026-06-22', -1134, 'Klant BV', `Terug factuur ${inv.number}`);
    expect((await getBankTransaction(T.ctx, refund)).suggestions[0]).toMatchObject({ items: [{ id: inv.id, openCents: -1134 }] });
    expect((await match(refund, [sale(inv.id)])).warnings).toEqual([]);
    expect(await getSalesInvoice(T.ctx, inv.id)).toMatchObject({ openCents: 0, paid: true });
    expect(await openOf(inv.id)).toBeUndefined();
  });

  it('a later invoice is settled with it, in one booking', async () => {
    const [first, later] = [await finalInvoice(T.ctx, customer), await finalInvoice(T.ctx, customer, { amountCents: 20_000 })];
    await match(await importTx(T, '2026-06-23', 13_000), [sale(first.id)], { difference: 'keep_credit' });
    const id = await importTx(T, '2026-06-24', 24_200 - 900);
    await match(id, [sale(later.id), sale(first.id)]);
    expect(await entries(id)).toEqual([[['1000', 23_300, null, null], ['1100', -24_200, null, null], ['1100', 900, null, null]]]);
    for (const i of [first, later]) expect(await getSalesInvoice(T.ctx, i.id)).toMatchObject({ openCents: 0, paid: true });
  });

  it('with more invoices the latest one gets the credit; with less paid it is refused', async () => {
    const [a, b] = [await finalInvoice(T.ctx, customer), await finalInvoice(T.ctx, customer)];
    const less = await importTx(T, '2026-06-25', 24_000);
    expect(await refusal(match(less, [sale(a.id), sale(b.id)], { difference: 'keep_credit' }))).toMatchObject({ code: 'validation', message: expect.stringContaining('niet meer betaald') });
    await match(await importTx(T, '2026-06-26', 24_500), [sale(b.id), sale(a.id)], { difference: 'keep_credit' });
    expect((await getSalesInvoice(T.ctx, a.id)).openCents).toBe(0);
    expect((await getSalesInvoice(T.ctx, b.id)).openCents).toBe(-300);
  });

  it('a purchase document: the credit is ours at the supplier, and the warning says nothing about VAT', async () => {
    const doc = await purchase();
    const total = doc.totalCents!;
    const id = await importTx(T, '2026-06-27', -(total + 500), 'Voorbeeld Hosting B.V.');
    expect((await match(id, [bought(doc.id)], { difference: 'keep_credit', differenceCents: -500 })).warnings).toEqual([{ code: 'purchase_credit', message: expect.not.stringContaining('btw') }]);
    expect(await entries(id)).toEqual([[['1000', -(total + 500), null, null], ['1600', total + 500, null, null]]]);
    expect(await getPurchaseDocument(T.ctx, doc.id)).toMatchObject({ openCents: -500, paid: true });
    expect(await openOf(doc.id)).toMatchObject({ kind: 'purchase_document', openCents: -500, daysOverdue: 0 });
    expect((await listPickableItems(T.ctx)).items.find((i) => i.id === doc.id)).toMatchObject({ openCents: 500, overpaid: true });
    await match(await importTx(T, '2026-06-28', 500, 'Voorbeeld Hosting B.V.'), [bought(doc.id)]);
    expect(await getPurchaseDocument(T.ctx, doc.id)).toMatchObject({ openCents: 0, paid: true });
  });

  it('the credit lands on the sales invoice, not on the purchase invoice of the payout service that is settled with it', async () => {
    const inv = await finalInvoice(T.ctx, customer, { amountCents: 100_000 });
    const doc = await purchase();
    const id = await importTx(T, '2026-06-29', 121_000 - doc.totalCents! + 700);
    const booked = await match(id, [sale(inv.id), bought(doc.id)], { difference: 'keep_credit' });
    expect(booked.warnings.map((w) => w.code)).toEqual(['sales_credit']);
    expect((await getSalesInvoice(T.ctx, inv.id)).openCents).toBe(-700);
    expect((await getPurchaseDocument(T.ctx, doc.id)).openCents).toBe(0);
  });

  it('a second payment of a paid invoice: proposed, kept as a credit, and the refund brings it back to zero', async () => {
    const inv = await finalInvoice(T.ctx, customer, { amountCents: 77_700 });
    const total = inv.totalCents;
    await match(await importTx(T, '2026-07-01', total, 'Klant BV'), [sale(inv.id)]);
    expect((await listPickableItems(T.ctx)).items.some((i) => i.id === inv.id)).toBe(false);
    const again = await importTx(T, '2026-07-02', total, 'Klant BV', `Factuur ${inv.number}`);
    const view = await getBankTransaction(T.ctx, again);
    expect(view.suggestions.flatMap((s) => s.items.map((i) => i.id))).not.toContain(inv.id);
    expect(view.paidTwice).toEqual({ kind: 'sales_invoice', id: inv.id, number: inv.number, contactName: 'Klant BV', date: '2026-06-15', reasons: expect.arrayContaining(['number', 'amount', 'name']) });
    for (const over of [{}, { difference: 'payment_difference', differenceCents: total }]) {
      expect(await refusal(match(again, [sale(inv.id)], over))).toMatchObject({ code: 'validation', message: expect.stringMatching(/niets open.*tegoed/) });
    }
    const booked = await match(again, [sale(inv.id)], { difference: 'keep_credit', differenceCents: total });
    expect(booked.warnings.map((w) => w.code)).toEqual(['sales_credit']);
    expect(booked.paidTwice).toBeNull();
    expect(await entries(again)).toEqual([[['1000', total, null, null], ['1100', -total, null, null]]]);
    expect(await getSalesInvoice(T.ctx, inv.id)).toMatchObject({ openCents: -total, paid: true });
    expect(await openOf(inv.id)).toMatchObject({ openCents: -total, daysOverdue: 0 });
    await match(await importTx(T, '2026-07-03', -total, 'Klant BV'), [sale(inv.id)]);
    expect(await getSalesInvoice(T.ctx, inv.id)).toMatchObject({ openCents: 0, paid: true });
  });

  it('a purchase document that was paid twice, and not one that was reversed', async () => {
    const doc = await purchase();
    const total = doc.totalCents!;
    await match(await importTx(T, '2026-07-04', -total), [bought(doc.id)]);
    const again = await importTx(T, '2026-07-05', -total);
    expect((await match(again, [bought(doc.id)], { difference: 'keep_credit' })).warnings.map((w) => w.code)).toEqual(['purchase_credit']);
    expect(await getPurchaseDocument(T.ctx, doc.id)).toMatchObject({ openCents: -total, paid: true });
    await match(await importTx(T, '2026-07-06', total), [bought(doc.id)]);
    expect(await getPurchaseDocument(T.ctx, doc.id)).toMatchObject({ openCents: 0, paid: true });

    const wrong = await purchase();
    await reversePurchaseDocument(T.ctx, { id: wrong.id });
    expect(await refusal(match(await importTx(T, '2026-07-07', -total), [bought(wrong.id)], { difference: 'keep_credit' }))).toMatchObject({ code: 'validation', message: expect.stringContaining('bestaat niet') });
  });

  it('no question about a double payment when the text names an open invoice, or when any open document has this amount', async () => {
    const t = await createTenant('Bank deelbetaling');
    await completeSeller(t.ctx);
    const contact = (await dutchCustomer(t.ctx, { companyName: 'Klant Alfa B.V.' })).id;
    const paid = await finalInvoice(t.ctx, contact);
    await bookBankTransaction(t.ctx, { id: await importTx(t, '2026-06-20', 12_100, 'Klant Alfa B.V.'), booking: { type: 'match', items: [sale(paid.id)] } });
    let day = 20;
    const twice = async (description: string) => (await getBankTransaction(t.ctx, await importTx(t, `2026-06-${++day}`, 12_100, 'Klant Alfa B.V.', description))).paidTwice?.id ?? null;
    const open = await finalInvoice(t.ctx, contact, { amountCents: 20_000 });
    expect(await twice(`Factuur ${open.number} deel 1`)).toBeNull();
    expect(await twice('Zonder nummer')).toBe(paid.id);
    for (let n = 0; n < 5; n++) await finalInvoice(t.ctx, contact, { amountCents: 30_000 + n * 100 });
    await finalInvoice(t.ctx, (await dutchCustomer(t.ctx, { companyName: 'Heel Andere Naam' })).id);
    expect(await twice('Weer zonder nummer')).toBeNull();
  });

  it('a payment back of more than the credit is refused, on a sales invoice and on a purchase document', async () => {
    const inv = await finalInvoice(T.ctx, customer);
    await match(await importTx(T, '2026-07-08', 13_000), [sale(inv.id)], { difference: 'keep_credit' });
    const doc = await purchase();
    await match(await importTx(T, '2026-07-08', -(doc.totalCents! + 900)), [bought(doc.id)], { difference: 'keep_credit' });
    for (const [amount, item] of [[-1500, sale(inv.id)], [1500, bought(doc.id)]] as const) {
      const id = await importTx(T, '2026-07-09', amount);
      expect(await refusal(match(id, [item], { difference: 'keep_credit' }))).toMatchObject({ code: 'validation', message: expect.stringMatching(/tegoed van EUR 9,00.*rest van EUR 6,00 als betalingsverschil/) });
      expect(await entries(id)).toEqual([]);
      await match(id, [item], { difference: 'payment_difference', differenceCents: amount < 0 ? -600 : 600 });
    }
    expect((await getSalesInvoice(T.ctx, inv.id)).openCents).toBe(0);
    expect((await getPurchaseDocument(T.ctx, doc.id)).openCents).toBe(0);
  });

  it('the order of the documents does not matter: the credit lands on the one that has a credit already', async () => {
    for (const [reversed, first, second] of [[false, '2026-07-16', '2026-07-17'], [true, '2026-07-18', '2026-07-19']] as const) {
      const [x, y] = [await finalInvoice(T.ctx, customer), await finalInvoice(T.ctx, customer, { invoiceDate: '2026-06-16', amountCents: 20_000 })];
      await match(await importTx(T, first, 13_000), [sale(x.id)], { difference: 'keep_credit' });
      const items = [sale(x.id), sale(y.id)];
      await match(await importTx(T, second, 24_500), reversed ? items.reverse() : items, { difference: 'keep_credit' });
      expect((await getSalesInvoice(T.ctx, x.id)).openCents).toBe(-1200);
      expect((await getSalesInvoice(T.ctx, y.id)).openCents).toBe(0);
    }
  });

  it('a paid document that gets nothing of the payment is refused by its number', async () => {
    const [p, x] = [await finalInvoice(T.ctx, customer), await finalInvoice(T.ctx, customer)];
    await match(await importTx(T, '2026-07-12', 12_100), [sale(p.id)]);
    await match(await importTx(T, '2026-07-12', 13_000), [sale(x.id)], { difference: 'keep_credit' });
    const id = await importTx(T, '2026-07-13', -900);
    for (const over of [{ difference: 'leave_open' }, { difference: 'payment_difference', differenceCents: 0 }, { difference: 'keep_credit' }]) {
      expect(await refusal(match(id, [sale(p.id), sale(x.id)], over))).toMatchObject({ code: 'validation', message: expect.stringContaining(`Op verkoopfactuur ${p.number} staat niets open`) });
    }
    expect(await entries(id)).toEqual([]);
  });

  it('a credit and a later document of the same amount are settled with a manual entry, without a bank transaction', async () => {
    const settle = async (code: string, lines: { amountCents: number; salesInvoiceId?: string; purchaseDocumentId?: string }[]) => {
      const ledgerAccountId = await accountId(T.administrationId, code);
      const draft = await createManualEntryDraft(T.ctx, { date: '2026-07-15', description: 'Tegoed verrekenen', lines: lines.map((l) => ({ ledgerAccountId, ...l })) });
      return postManualEntry(T.ctx, { id: draft.id });
    };
    const [credit, later] = [await finalInvoice(T.ctx, customer), await finalInvoice(T.ctx, customer)];
    await match(await importTx(T, '2026-07-14', 24_200), [sale(credit.id)], { difference: 'keep_credit' });
    expect((await getSalesInvoice(T.ctx, credit.id)).openCents).toBe(-12_100);
    expect(await settle('1100', [{ amountCents: 12_100, salesInvoiceId: credit.id }, { amountCents: -12_100, salesInvoiceId: later.id }])).toMatchObject({ status: 'posted', warnings: [] });
    for (const i of [credit, later]) expect(await getSalesInvoice(T.ctx, i.id)).toMatchObject({ openCents: 0, paid: true });

    const [paid, next] = [await purchase(), await purchase()];
    const total = paid.totalCents!;
    await match(await importTx(T, '2026-07-14', -2 * total), [bought(paid.id)], { difference: 'keep_credit' });
    expect(await settle('1600', [{ amountCents: -total, purchaseDocumentId: paid.id }, { amountCents: total, purchaseDocumentId: next.id }])).toMatchObject({ status: 'posted', warnings: [] });
    for (const d of [paid, next]) expect(await getPurchaseDocument(T.ctx, d.id)).toMatchObject({ openCents: 0, paid: true });
  });

  it('the paid documents are found by number, name or total, the newest first and a limited number', async () => {
    const t = await createTenant('Bank betaald zoeken');
    await completeSeller(t.ctx);
    const contact = (await dutchCustomer(t.ctx, { companyName: 'Zoekklant BV' })).id;
    const made = [];
    for (let n = 1; n <= MAX_PAID_FOUND + 1; n++) made.push(await finalInvoice(t.ctx, contact, { invoiceDate: `2026-06-${String(n).padStart(2, '0')}` }));
    const open = await finalInvoice(t.ctx, contact, { amountCents: 50_000 });
    const all = await importTx(t, '2026-06-30', 12_100 * made.length);
    await bookBankTransaction(t.ctx, { id: all, booking: { type: 'match', items: made.map((i) => ({ kind: 'sales_invoice' as const, id: i.id })) } });
    const byName = await searchPaidItems(t.ctx, 'zoekklant');
    expect(byName.more).toBe(true);
    expect(byName.items.map((i) => i.id)).toEqual(made.slice(1).reverse().map((i) => i.id));
    expect(byName.items[0]).toMatchObject({ openCents: 0, totalCents: 12_100, overpaid: false });
    expect(await searchPaidItems(t.ctx, made[0]!.number!)).toMatchObject({ more: false, items: [{ id: made[0]!.id }] });
    expect((await searchPaidItems(t.ctx, '121,00')).items).toHaveLength(MAX_PAID_FOUND);
    expect(await searchPaidItems(t.ctx, open.number!)).toEqual({ items: [], more: false });
    expect(await searchPaidItems(t.ctx, ' z ')).toEqual({ items: [], more: false });
    expect((await searchPaidItems(T.ctx, 'zoekklant')).items).toEqual([]);
  });

  it('without VAT returns the credit is still named, without a word about VAT', async () => {
    const t = await createTenant('Bank tegoed zonder btw');
    await completeSeller(t.ctx);
    await updateAdministration(t.ctx, { vatPeriod: 'none' });
    const d = await createSalesInvoiceDraft(t.ctx, { contactId: (await dutchCustomer(t.ctx)).id, invoiceDate: '2026-06-15', lines: [{ description: 'Werk', quantityMilli: 1000, unitPriceCents: 10_000 }] });
    const inv = await finalizeSalesInvoice(t.ctx, { id: d.id });
    const booked = await bookBankTransaction(t.ctx, { id: await importTx(t, '2026-06-20', inv.totalCents + 500), booking: { type: 'match', items: [sale(inv.id)], difference: 'keep_credit' } });
    expect(booked.warnings).toEqual([{ code: 'sales_credit', message: expect.not.stringContaining('btw') }]);
  });
});
