import '../helpers/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setExtractor } from '../../src/lib/extraction';
import { updateAdministration } from '../../src/services/administration';
import { bookBankTransaction, importBankFile, listBankTransactions, reverseBankBooking } from '../../src/services/bank';
import { closeVatQuarter, getVatQuarter, setVatReturnFiledOn } from '../../src/services/closing';
import { createManualEntryDraft, postManualEntry, reverseManualEntry } from '../../src/services/manual-entries';
import { bookPurchaseDocument, registerPrivatePayment, reversePrivatePayment, reversePurchaseDocument, updatePurchaseDocumentDraft, uploadPurchaseDocument } from '../../src/services/purchases';
import { finalizeSalesInvoice } from '../../src/services/sales-invoices';
import { closeVatSupplement } from '../../src/services/vat-supplement';
import { ingCsv } from '../helpers/bank';
import { accountId, asOwner, createTenant, vatCodeId } from '../helpers/db';
import { answer, extractorAnswers, pdfBytes } from '../helpers/purchases';
import { completeSeller, draft, dutchCustomer } from '../helpers/sales';

// What the user can do with open corrections: per booking once the term has passed (O37), and what to know before the
// choice at closing (O34, O36). Nothing here changes what can be booked or closed.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
type Quarter = { year: number; quarter: number };
type Line = [account: string, amountCents: number, vatCode?: string];

const setClock = (day: string) => vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day}T11:00:00Z`) });
afterEach(() => {
  vi.useRealTimers();
  setExtractor(null);
});

const due = (vat: number, base = Math.round(vat / 0.21)): Line[] => [['0510', base + vat], ['8000', -base, 'V21'], ['1500', -vat, 'V21']];
const input = (vat: number): Line[] => [['1400', vat, 'I21'], ['4200', -vat]];

async function memo(t: Tenant, date: string, lines: Line[], correctsQuarter?: Quarter) {
  const d = await createManualEntryDraft(t.ctx, {
    date,
    description: 'Correctie',
    correctsQuarter,
    lines: await Promise.all(lines.map(async ([account, amountCents, code]) => ({ ledgerAccountId: await accountId(t.administrationId, account), amountCents, ...(code ? { vatCodeId: await vatCodeId(t.administrationId, code) } : {}) }))),
  });
  return postManualEntry(t.ctx, { id: d.id });
}

async function purchase(t: Tenant, date: string, invoiceNumber: string) {
  extractorAnswers(answer({ invoice_date: date, due_date: date, invoice_number: invoiceNumber }));
  const doc = await uploadPurchaseDocument(t.ctx, { filename: 'bon.pdf', bytes: pdfBytes() });
  await updatePurchaseDocumentDraft(t.ctx, { id: doc.id, ...(doc.contactId ? {} : { newSupplier: { companyName: 'Voorbeeld Hosting B.V.', vatId: 'NL000099998B57', countryCode: 'NL' } }) });
  return bookPurchaseDocument(t.ctx, { id: doc.id, vatCorrection: true });
}

describe('an open correction that cannot be declared any more (O37)', () => {
  const old = { year: 2020, quarter: 1 };
  const advice = async (t: Tenant) => {
    const entries = (await getVatQuarter(t.ctx, old)).openCorrections!.entries;
    return (find: Partial<(typeof entries)[number]>) => entries.find((e) => Object.entries(find).every(([k, v]) => e[k as keyof typeof e] === v))?.afterTerm;
  };

  it('says per booking what can be done with it, and nothing while it is in time', async () => {
    setClock('2025-11-05');
    const t = await createTenant('Advies per boeking');
    await updateAdministration(t.ctx, { bookkeepingStartDate: '2020-01-01' });
    await completeSeller(t.ctx);
    await closeVatQuarter(t.ctx, { ...old, filedOn: '2020-04-20' });
    const m = await memo(t, '2025-11-01', due(50000), old);
    const unpaid = await purchase(t, '2020-02-01', 'A-1');
    const paid = await purchase(t, '2020-02-02', 'A-2');
    await registerPrivatePayment(t.ctx, { id: paid.id, date: '2020-02-02' });
    const invoice = await finalizeSalesInvoice(t.ctx, { id: (await draft(t.ctx, (await dutchCustomer(t.ctx)).id, { invoiceDate: '2020-02-03', deliveryDate: '2020-02-03' })).id, vatCorrection: true });
    await importBankFile(t.ctx, { filename: 'ing.csv', bytes: ingCsv('NL13TEST0123456789', [{ date: '2020-02-04', amountCents: -12100, name: 'Voorbeeld Hosting B.V.' }]) });
    const [tx] = (await listBankTransactions(t.ctx, { status: 'unprocessed' })).items;
    await bookBankTransaction(t.ctx, { id: tx!.id, booking: { type: 'direct', ledgerAccountId: await accountId(t.administrationId, '4220'), vatCodeId: await vatCodeId(t.administrationId, 'I21') }, vatCorrection: true });

    const before = (await getVatQuarter(t.ctx, old)).openCorrections!;
    expect(before.entries).toHaveLength(5);
    expect(before.entries.every((e) => e.afterTerm === null)).toBe(true);

    setClock('2026-01-02');
    const of = await advice(t);
    expect(of({ manualEntryId: m.id })).toMatch(/boek deze memoriaalboeking dan tegen/);
    expect(of({ purchaseDocumentId: unpaid.id })).toMatch(/aangegeven, boek dit stuk dan tegen/);
    expect(of({ purchaseDocumentId: paid.id })).toMatch(/draai dan eerst de betaling van dit stuk terug/);
    expect(of({ salesInvoiceId: invoice.id })).toMatch(/^Een verkoopfactuur kun je niet tegenboeken\. Een creditfactuur haalt deze btw uit een latere aangifte, terwijl ze nooit is aangegeven\./);
    expect(of({ bankTransactionId: tx!.id })).toMatch(/boek deze bankboeking dan tegen en verwerk/);
    // The quarter in which they wait says the same.
    expect((await getVatQuarter(t.ctx, { year: 2020, quarter: 2 })).waitingCorrections[0]!.entries.map((e) => e.afterTerm)).toEqual((await getVatQuarter(t.ctx, old)).openCorrections!.entries.map((e) => e.afterTerm));

    await asOwner(`insert into period_locks (administration_id, kind, start_date, end_date) values ($1, 'full', '2021-01-01', '2021-12-31')`, [t.administrationId]);
    expect((await advice(t))({ bankTransactionId: tx!.id })).toMatch(/dan moet de eigenaar eerst boekjaar 2021 heropenen/);
    await expect(reverseBankBooking(t.ctx, { id: tx!.id, vatCorrection: true })).rejects.toMatchObject({ code: 'validation' });
  });

  it('a purchase that the bank paid in a closed fiscal year: names the years that have to be reopened first', async () => {
    setClock('2025-11-05');
    const t = await createTenant('Advies betaling dicht jaar');
    await updateAdministration(t.ctx, { bookkeepingStartDate: '2020-01-01' });
    await closeVatQuarter(t.ctx, { ...old, filedOn: '2020-04-20' });
    const byBank = await purchase(t, '2020-02-01', 'C-1');
    const byPrivate = await purchase(t, '2020-02-02', 'C-2');
    await registerPrivatePayment(t.ctx, { id: byPrivate.id, date: '2022-03-04' });
    await importBankFile(t.ctx, { filename: 'ing.csv', bytes: ingCsv('NL13TEST0123456789', [{ date: '2022-03-04', amountCents: -byBank.totalCents!, name: 'Voorbeeld Hosting B.V.' }]) });
    const [tx] = (await listBankTransactions(t.ctx, { status: 'unprocessed' })).items;
    const booking = { type: 'match' as const, items: [{ kind: 'purchase_document' as const, id: byBank.id }] };
    await bookBankTransaction(t.ctx, { id: tx!.id, booking });

    setClock('2026-01-02');
    const text = async (id: string) => (await advice(t))({ purchaseDocumentId: id });
    const open = 'Kan deze btw niet meer worden aangegeven, draai dan eerst de betaling van dit stuk terug. Boek het stuk daarna tegen, kies in het concept dat klaarstaat de code zonder btw en boek het opnieuw.';
    expect([await text(byBank.id), await text(byPrivate.id)]).toEqual([open, open]);

    const close = (year: number) => asOwner(`insert into period_locks (administration_id, kind, start_date, end_date) values ($1, 'full', $2, $3)`, [t.administrationId, `${year}-01-01`, `${year}-12-31`]);
    // A year before the payment says nothing about it.
    await close(2021);
    expect(await text(byBank.id)).toBe(open);
    await close(2022);
    expect(await text(byBank.id)).toContain(' De betaling staat in het afgesloten boekjaar 2022; maak haar ongedaan nadat de eigenaar dat jaar heeft heropend. Boek het stuk daarna tegen');
    await close(2023);
    expect(await text(byBank.id)).toContain(' De betaling staat in het afgesloten boekjaar 2022; maak haar ongedaan nadat de eigenaar de boekjaren 2022 en 2023 heeft heropend, het laatste jaar eerst. ');
    await expect(reverseBankBooking(t.ctx, { id: tx!.id })).rejects.toMatchObject({ code: 'validation' });
    // A private payment is undone with a later date, so the closed years do not matter.
    expect(await text(byPrivate.id)).toBe(open);
    await reversePrivatePayment(t.ctx, { id: byPrivate.id, date: '2026-01-02' });
  });

  it('a payment that was undone, and booked again in a year that is open, does not count', async () => {
    setClock('2025-11-05');
    const t = await createTenant('Advies betaling ongedaan');
    await updateAdministration(t.ctx, { bookkeepingStartDate: '2020-01-01' });
    await closeVatQuarter(t.ctx, { ...old, filedOn: '2020-04-20' });
    const doc = await purchase(t, '2020-02-01', 'D-1');
    await importBankFile(t.ctx, { filename: 'ing.csv', bytes: ingCsv('NL13TEST0123456789', ['2022-03-04', '2023-03-04'].map((date) => ({ date, amountCents: -doc.totalCents!, name: 'Voorbeeld Hosting B.V.' }))) });
    const { items } = await listBankTransactions(t.ctx, { status: 'unprocessed' });
    const [first, second] = [...items].sort((a, b) => a.bookingDate.localeCompare(b.bookingDate));
    const booking = { type: 'match' as const, items: [{ kind: 'purchase_document' as const, id: doc.id }] };
    await bookBankTransaction(t.ctx, { id: first!.id, booking });
    await reverseBankBooking(t.ctx, { id: first!.id });
    await bookBankTransaction(t.ctx, { id: second!.id, booking });
    await asOwner(`insert into period_locks (administration_id, kind, start_date, end_date) values ($1, 'full', '2022-01-01', '2022-12-31')`, [t.administrationId]);
    setClock('2026-01-02');
    expect((await advice(t))({ purchaseDocumentId: doc.id })).not.toContain('afgesloten boekjaar');
  });

  it('what it says can be done: reversed and booked again without VAT, nothing is left to declare', async () => {
    setClock('2025-11-05');
    const t = await createTenant('Advies opgevolgd');
    await updateAdministration(t.ctx, { bookkeepingStartDate: '2020-01-01' });
    await closeVatQuarter(t.ctx, { ...old, filedOn: '2020-04-20' });
    const noVat = await vatCodeId(t.administrationId, 'IGEEN');
    const m = await memo(t, '2025-11-01', input(5000), old);
    const unpaid = await purchase(t, '2020-02-01', 'B-1');
    const paid = await purchase(t, '2020-02-02', 'B-2');
    await registerPrivatePayment(t.ctx, { id: paid.id, date: '2020-02-02' });
    await importBankFile(t.ctx, { filename: 'ing.csv', bytes: ingCsv('NL13TEST0123456789', [{ date: '2020-02-04', amountCents: -4840, name: 'Andere Partij' }]) });
    const [tx] = (await listBankTransactions(t.ctx, { status: 'unprocessed' })).items;
    const costs = { type: 'direct' as const, ledgerAccountId: await accountId(t.administrationId, '4220') };
    await bookBankTransaction(t.ctx, { id: tx!.id, booking: { ...costs, vatCodeId: await vatCodeId(t.administrationId, 'I21') }, vatCorrection: true });

    setClock('2026-01-02');
    await reverseManualEntry(t.ctx, { id: m.id, date: '2026-01-02', vatCorrection: true });
    await memo(t, '2026-01-02', [['4200', 5000], ['0510', -5000]]);
    await expect(reversePurchaseDocument(t.ctx, { id: paid.id, vatCorrection: true })).rejects.toMatchObject({ message: expect.stringContaining('terug') });
    await reversePrivatePayment(t.ctx, { id: paid.id, date: '2026-01-02' });
    for (const doc of [unpaid, paid]) {
      const again = await reversePurchaseDocument(t.ctx, { id: doc.id, vatCorrection: true });
      const { ledgerAccountId } = again.lines[0]!;
      await updatePurchaseDocumentDraft(t.ctx, { id: again.id, lines: [{ description: 'Hosting', ledgerAccountId, vatCodeId: noVat, amountCents: 12100 }] });
      expect(await bookPurchaseDocument(t.ctx, { id: again.id })).toMatchObject({ status: 'booked', correctsQuarter: null });
    }
    await reverseBankBooking(t.ctx, { id: tx!.id, vatCorrection: true });
    await bookBankTransaction(t.ctx, { id: tx!.id, booking: { ...costs, vatCodeId: noVat } });
    const after = (await getVatQuarter(t.ctx, old)).openCorrections!;
    expect(after).toMatchObject({ netVatCents: 0, verdict: 'nothing_to_declare' });
    expect(after.entries.every((e) => e.afterTerm === null)).toBe(true);
  });

  it('a correction that was reversed needs nothing more, and the reversal of declared VAT cannot be reversed', async () => {
    setClock('2025-11-05');
    const t = await createTenant('Advies tegenboeking');
    await updateAdministration(t.ctx, { bookkeepingStartDate: '2020-01-01' });
    const declared = await memo(t, '2020-02-01', due(8400));
    await closeVatQuarter(t.ctx, { ...old, filedOn: '2020-04-20' });
    const undone = await memo(t, '2025-11-01', due(4200), old);
    await reverseManualEntry(t.ctx, { id: undone.id, date: '2025-11-02', vatCorrection: true });
    await reverseManualEntry(t.ctx, { id: declared.id, date: '2025-11-02', vatCorrection: true });
    setClock('2026-01-02');
    const { entries, termNotice } = (await getVatQuarter(t.ctx, old)).openCorrections!;
    expect(termNotice).toMatch(/BelastingTelefoon/);
    expect(entries.map((e) => [e.manualEntryId, e.afterTerm])).toEqual(
      expect.arrayContaining([
        [undone.id, null],
        [declared.id, 'Een tegenboeking kun je niet zelf weer tegenboeken. Vraag de BelastingTelefoon wat je moet doen.'],
      ]),
    );
    expect(entries.filter((e) => e.afterTerm !== null)).toHaveLength(1);
  });
});

describe('before the choice at closing (O34, O36)', () => {
  const [Q1, Q2, Q3, Q4] = [1, 2, 3, 4].map((quarter) => ({ year: 2026, quarter })) as [Quarter, Quarter, Quarter, Quarter];
  async function books(name: string) {
    const t = await createTenant(name);
    await updateAdministration(t.ctx, { bookkeepingStartDate: '2026-01-01' });
    await closeVatQuarter(t.ctx, { ...Q1, filedOn: '2026-04-20' });
    return t;
  }
  const waiting = async (t: Tenant, q: Quarter) => (await getVatQuarter(t.ctx, q)).waitingCorrections[0]!;

  it('names what went along before, and the doubt above EUR 1.000 together; the choice stays', async () => {
    setClock('2026-12-20');
    const t = await books('Eerder meegenomen');
    await memo(t, '2026-04-10', due(60000), Q1);
    expect(await waiting(t, Q2)).toMatchObject({ choiceNeeded: true, joinedEarlierCents: 0, filedBefore: null, choiceNotices: [] });
    await closeVatQuarter(t.ctx, { ...Q2, corrections: [{ ...Q1, include: true }] });
    await memo(t, '2026-07-10', due(50000), Q1);
    expect(await waiting(t, Q3)).toMatchObject({
      verdict: 'may_join',
      choiceNeeded: true,
      netVatCents: 50000,
      joinedEarlierCents: 60000,
      choiceNotices: ['Op Q1 2026 ging eerder al EUR 600,00 (te betalen) mee. Samen is het meer dan EUR 1.000. De Belastingdienst zegt niet of de grens per correctie of per kwartaal geldt; bij twijfel maak je een suppletie.'],
    });
    expect(await closeVatQuarter(t.ctx, { ...Q3, corrections: [{ ...Q1, include: true }] })).toMatchObject({ payableCents: 50000 });
    // Two returns now, and it is the balance that counts.
    await memo(t, '2026-10-10', input(30000), Q1);
    expect(await waiting(t, Q4)).toMatchObject({ joinedEarlierCents: 110000, choiceNotices: ['Op Q1 2026 ging eerder al EUR 1.100,00 (te betalen) mee.'] });
  });

  it('a correction that went along and was reversed afterwards no longer counts as what went along, whether its reversal waits or went along too', async () => {
    setClock('2026-12-20');
    const t = await books('Meegenomen en tegengeboekt');
    const wrong = await memo(t, '2026-04-10', due(90000), Q1);
    await closeVatQuarter(t.ctx, { ...Q2, corrections: [{ ...Q1, include: true }] });
    // Booked again with the right amount, before the reversal: together more than EUR 1.000.
    await memo(t, '2026-07-10', due(95000), Q1);
    expect(await waiting(t, Q3)).toMatchObject({ netVatCents: 95000, joinedEarlierCents: 90000, choiceNotices: [expect.stringContaining('Samen is het meer dan EUR 1.000.')] });
    // The reversal corrects the return in which the correction went along (B254).
    await reverseManualEntry(t.ctx, { id: wrong.id, date: '2026-07-11', vatCorrection: true });
    expect((await getVatQuarter(t.ctx, Q3)).waitingCorrections).toMatchObject([
      { ...Q1, netVatCents: 95000, joinedEarlierCents: 0, choiceNotices: [] },
      { ...Q2, netVatCents: -90000, joinedEarlierCents: 0, choiceNotices: [] },
    ]);
    await closeVatQuarter(t.ctx, { ...Q3, corrections: [{ ...Q1, include: true }, { ...Q2, include: true }] });
    await memo(t, '2026-10-10', due(4000), Q1);
    expect(await waiting(t, Q4)).toMatchObject({ netVatCents: 4000, joinedEarlierCents: 95000, choiceNotices: ['Op Q1 2026 ging eerder al EUR 950,00 (te betalen) mee.'] });
  });

  it('a correction that was reversed before it went along: the two went along together and come to nothing', async () => {
    setClock('2026-12-20');
    const t = await books('Tegengeboekt en meegenomen');
    const undone = await memo(t, '2026-04-10', due(90000), Q1);
    await reverseManualEntry(t.ctx, { id: undone.id, date: '2026-04-11', vatCorrection: true });
    await memo(t, '2026-04-12', due(30000), Q1);
    await closeVatQuarter(t.ctx, { ...Q2, corrections: [{ ...Q1, include: true }] });
    await memo(t, '2026-07-10', due(50000), Q1);
    expect(await waiting(t, Q3)).toMatchObject({ netVatCents: 50000, joinedEarlierCents: 30000, choiceNotices: ['Op Q1 2026 ging eerder al EUR 300,00 (te betalen) mee.'] });
  });

  it('a supplement that was filed: the objection, and its VAT did not go along in a return', async () => {
    setClock('2026-12-20');
    const t = await books('Suppletie ingediend');
    await closeVatQuarter(t.ctx, Q2);
    await memo(t, '2026-07-10', due(150000), Q1);
    // Above the limit there is nothing to choose.
    expect(await waiting(t, Q3)).toMatchObject({ verdict: 'supplement', choiceNeeded: false, choiceNotices: [] });
    const s = await closeVatSupplement(t.ctx, Q1);
    await setVatReturnFiledOn(t.ctx, { vatReturnId: s.vatReturnId, filedOn: '2026-12-20' });
    await memo(t, '2026-07-11', due(2100), Q1);
    expect(await waiting(t, Q3)).toMatchObject({
      choiceNeeded: true,
      joinedEarlierCents: 0,
      filedBefore: { supplementNo: 1, filedOn: '2026-12-20', byObjection: true },
      choiceNotices: ['Over Q1 2026 is al een suppletie ingediend. De Belastingdienst zegt dat je een ingediende suppletie wijzigt met een bezwaar, en ook dat een klein bedrag mee mag in de volgende aangifte.'],
    });
  });
});
