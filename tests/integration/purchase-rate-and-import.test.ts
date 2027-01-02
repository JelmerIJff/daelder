import '../helpers/storage';
import { afterEach, describe, expect, it } from 'vitest';
import { setExtractor } from '../../src/lib/extraction';
import { updateAdministration } from '../../src/services/administration';
import { createContact } from '../../src/services/contacts';
import { bookPurchaseDocument, getPurchaseDocument, updatePurchaseDocumentDraft, uploadPurchaseDocument } from '../../src/services/purchases';
import { getProfitAndLoss, getVatReport } from '../../src/services/reports';
import { createVatCode, updateVatCode } from '../../src/services/vat-codes';
import { accountId, asOwner, createTenant, vatCodeId } from '../helpers/db';
import { answer, extractorAnswers, pdfBytes } from '../helpers/purchases';

// Reverse-charged purchases at 9% (B285) and goods from outside the EU (B286), from the document to the VAT return.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
afterEach(() => setExtractor(null));

const supplier = (name: string, countryCode: string | null) => ({ name, vat_id: null, kvk_number: null, country_code: countryCode, iban: null });
/** EUR 100,00 without VAT on the document. */
const abroad = (o: Partial<ReturnType<typeof answer>> = {}) =>
  answer({ supplier: supplier('Example Cloud', 'IE'), invoice_date: '2026-03-02', delivery_date: null, total_amount: '100.00', amount_due: null, vat_lines: [], vat_treatment: 'reverse_charge', supply_type: 'services', ...o });

async function upload(T: Tenant, a = abroad()) {
  extractorAnswers(a);
  return uploadPurchaseDocument(T.ctx, { filename: 'x.pdf', bytes: pdfBytes() });
}
type Draft = Awaited<ReturnType<typeof upload>>;

const line = async (T: Tenant, account: string, code: string, amountCents: number, vatCents?: number) => ({
  ledgerAccountId: await accountId(T.administrationId, account), vatCodeId: await vatCodeId(T.administrationId, code), amountCents, ...(vatCents === undefined ? {} : { vatCents }),
});
/** Puts another VAT code on the only line of a draft. */
const withCode = async (T: Tenant, d: Draft, code: string) =>
  updatePurchaseDocumentDraft(T.ctx, { id: d.id, lines: [{ ...(await line(T, '4210', code, d.lines[0]!.amountCents!)), description: d.lines[0]!.description }] });
async function book(T: Tenant, d: Draft, name = 'Example Cloud', countryCode = 'IE') {
  if (!d.contactId) await updatePurchaseDocumentDraft(T.ctx, { id: d.id, newSupplier: { companyName: name, countryCode } });
  return bookPurchaseDocument(T.ctx, { id: d.id });
}
/** The rubrics with an amount. */
async function rubrics(T: Tenant, quarter = 1) {
  const r = await getVatReport(T.ctx, { year: 2026, quarter });
  return Object.fromEntries(Object.entries(r.rubrics).filter(([, v]) => v.baseCents !== 0 || v.vatCents !== 0));
}
const codesOf = (d: { warnings: { code: string }[] }) => d.warnings.map((w) => w.code);

describe('reverse charge at the low rate (B285)', () => {
  it('is proposed at 21% with a note, and the note goes when the code at 9% is chosen', async () => {
    const T = await createTenant('Laag tarief');
    const d = await upload(T);
    expect(d.lines).toMatchObject([{ vatCode: 'IEUD' }]);
    expect(d.vatRateNote).toContain('Bij btw-code IEUD rekent Daelder met 21% btw.');
    expect(d.vatRateNote).toContain('kies dan IEUD9 - Inkoop diensten EU, btw verlegd 9%.');
    expect(d.warnings).toEqual([]);
    expect((await withCode(T, d, 'IEUD9')).vatRateNote).toBeNull();

    const booked = await book(T, d);
    expect(booked).toMatchObject({ status: 'booked', totalCents: 10000, vatRateNote: null });
    expect(await rubrics(T)).toEqual({ '4b': { baseCents: 10000, vatCents: 900 }, '5b': { baseCents: 0, vatCents: 900 } });

    // The supplier keeps the code it was booked with.
    const next = await upload(T, abroad({ invoice_number: 'L-2' }));
    expect(next).toMatchObject({ lines: [{ vatCode: 'IEUD9' }], vatRateNote: null });
  });

  it('both rates come together in the one rubric', async () => {
    const T = await createTenant('Twee tarieven');
    const d = await upload(T);
    await updatePurchaseDocumentDraft(T.ctx, { id: d.id, lines: [await line(T, '4210', 'IVERL', 10000), await line(T, '4210', 'IVERL9', 20000)] });
    await book(T, d);
    expect(await rubrics(T)).toEqual({ '2a': { baseCents: 30000, vatCents: 3900 }, '5b': { baseCents: 0, vatCents: 3900 } });
  });

  it('says nothing about a code that is archived, and nothing on a date without returns (B270)', async () => {
    const T = await createTenant('Laag gearchiveerd');
    const d = await upload(T);
    await updateVatCode(T.ctx, { id: await vatCodeId(T.administrationId, 'IEUD9'), archived: true });
    expect((await getPurchaseDocument(T.ctx, d.id)).vatRateNote).toBeNull();
    await updateVatCode(T.ctx, { id: await vatCodeId(T.administrationId, 'IEUD9'), archived: false });
    await updateVatCode(T.ctx, { id: await vatCodeId(T.administrationId, 'IEUD'), archived: true });
    expect((await getPurchaseDocument(T.ctx, d.id)).vatRateNote).toContain('kies dan IEUD9 - ');
    await updateAdministration(T.ctx, { vatExemptFrom: '2026-01-01' });
    expect((await getPurchaseDocument(T.ctx, d.id)).vatRateNote).toBeNull();
  });

  it('the low rate stays when the country of the supplier becomes known (B275)', async () => {
    const T = await createTenant('Laag en land');
    const d = await upload(T, abroad({ supplier: supplier('Ergens', null) }));
    expect(codesOf(await withCode(T, d, 'IEUD9'))).toContain('supplier_country_unknown');
    const known = await updatePurchaseDocumentDraft(T.ctx, { id: d.id, newSupplier: { companyName: 'Ergens', countryCode: 'US' } });
    expect(known.lines).toMatchObject([{ vatCode: 'IBEUD9' }]);
  });
});

describe('goods from outside the EU (B286)', () => {
  const goods = () => abroad({ supplier: supplier('Overseas Parts', 'US'), vat_treatment: 'none', supply_type: 'goods' });

  it('are proposed without VAT, with a warning that the code for a permit answers', async () => {
    const T = await createTenant('Invoer met vergunning');
    const d = await upload(T, goods());
    expect(d).toMatchObject({ lines: [{ vatCode: 'IGEEN', amountCents: 10000 }], vatRateNote: null });
    expect(codesOf(d)).toEqual(['import_of_goods']);
    const chosen = await withCode(T, d, 'IINV');
    expect(codesOf(chosen)).toEqual([]);
    expect(chosen.vatRateNote).toContain('kies dan IINV9 - ');
    const booked = await book(T, d, 'Overseas Parts', 'US');
    expect(codesOf(booked)).toEqual([]);
    // The next one gets the code of the last time, with the warning that names the day of import; another code answers that.
    const next = await upload(T, { ...goods(), invoice_number: 'V-2', total_amount: '200.00' });
    expect(next.lines).toMatchObject([{ vatCode: 'IINV', amountCents: 20000 }]);
    expect(codesOf(next)).toEqual(['import_of_goods']);
    expect(codesOf(await withCode(T, next, 'IBEUD'))).toEqual([]);
    expect(await rubrics(T)).toEqual({ '4a': { baseCents: 10000, vatCents: 2100 }, '5b': { baseCents: 0, vatCents: 2100 } });
  });

  it.each(['IINV', 'IINV9'])('with a permit, %s lands in the return of the day of import (article 23 paragraph 2)', async (code) => {
    const T = await createTenant(`Invoerdag ${code}`);
    const d = await upload(T, { ...goods(), invoice_date: '2026-03-28' });
    await withCode(T, d, code);
    await updatePurchaseDocumentDraft(T.ctx, { id: d.id, deliveryDate: '2026-04-03' });
    await book(T, d, 'Overseas Parts', 'US');
    expect(await rubrics(T)).toEqual({});
    const vatCents = code === 'IINV' ? 2100 : 900;
    expect(await rubrics(T, 2)).toEqual({ '4a': { baseCents: 10000, vatCents }, '5b': { baseCents: 0, vatCents } });
  });

  it('with a permit, the customs value is in 4a and the supplier gets the amount of the invoice (Wet OB article 19)', async () => {
    const T = await createTenant('Invoer douanewaarde');
    const d = await upload(T, { ...goods(), total_amount: '1000.00' });
    await updatePurchaseDocumentDraft(T.ctx, { id: d.id, lines: [await line(T, '4210', 'IINV', 100000), await line(T, '4210', 'IINV', 10000), await line(T, '4210', 'IGEEN', -10000)] });
    const booked = await book(T, d, 'Overseas Parts', 'US');
    expect(booked).toMatchObject({ status: 'booked', totalCents: 100000, openCents: 100000, warnings: [] });
    expect(await rubrics(T)).toEqual({ '4a': { baseCents: 110000, vatCents: 23100 }, '5b': { baseCents: 0, vatCents: 23100 } });
    expect((await getProfitAndLoss(T.ctx, { year: 2026 })).resultCents).toBe(-100000);
  });

  it('lines that were changed take the remembered import code of the chosen supplier, at the rate they have (B275, B285)', async () => {
    const T = await createTenant('Invoer onthouden');
    const first = await upload(T, goods());
    await withCode(T, first, 'IINV');
    const { contactId } = await book(T, first, 'Overseas Parts', 'US');
    const d = await upload(T, { ...goods(), supplier: supplier('Ergens', null), vat_treatment: 'reverse_charge', invoice_number: 'O-2' });
    await withCode(T, d, 'IEUG9');
    expect((await updatePurchaseDocumentDraft(T.ctx, { id: d.id, contactId })).lines).toMatchObject([{ vatCode: 'IINV9' }]);
  });

  it('the warning describes a code that is archived instead of naming it', async () => {
    const T = await createTenant('Invoer gearchiveerd');
    const d = await upload(T, goods());
    expect(d.warnings[0]!.message).toContain('de code I21 - Inkoop 21%');
    for (const code of ['I21', 'IINV']) await updateVatCode(T.ctx, { id: await vatCodeId(T.administrationId, code), archived: true });
    const message = (await getPurchaseDocument(T.ctx, d.id)).warnings[0]!.message;
    expect(message).not.toMatch(/\b(I21|IINV)\b/);
    expect(message).toContain('een code voor inkoop met 21% aftrekbare btw');
  });

  it('a supplier outside the EU takes the assumed EU code from the lines, also from lines that were changed (B275)', async () => {
    const T = await createTenant('Invoer en land');
    const d = await upload(T, { ...goods(), supplier: supplier('Ergens', null), vat_treatment: 'reverse_charge' });
    expect(d).toMatchObject({ lines: [{ vatCode: 'IEUG' }], extraction: { supplyType: 'goods' } });
    await withCode(T, d, 'IEUG9');
    const known = await updatePurchaseDocumentDraft(T.ctx, { id: d.id, newSupplier: { companyName: 'Ergens', countryCode: 'US' } });
    expect(known.lines).toMatchObject([{ vatCode: 'IGEEN', amountCents: 10000 }]);
    expect(codesOf(known)).toEqual(['import_of_goods']);
  });

  it('without a permit the VAT comes from the document of the carrier: two lines leave only 5b', async () => {
    const T = await createTenant('Invoer via vervoerder');
    await book(T, await upload(T, goods()), 'Overseas Parts', 'US');
    expect(await rubrics(T)).toEqual({});

    const carrier = await upload(T, answer({ supplier: supplier('Vervoer Voorbeeld', 'NL'), invoice_date: '2026-03-05', delivery_date: null, total_amount: '81.50', amount_due: null, vat_lines: [], vat_treatment: 'none', supply_type: 'services' }));
    // EUR 50,00 of transport with EUR 10,50 of VAT, and EUR 21,00 of VAT on the import of EUR 100,00.
    await updatePurchaseDocumentDraft(T.ctx, {
      id: carrier.id,
      newSupplier: { companyName: 'Vervoer Voorbeeld', countryCode: 'NL' },
      lines: [await line(T, '4210', 'I21', 5000, 1050), await line(T, '4300', 'I21', 10000, 2100), await line(T, '4300', 'IGEEN', -10000)],
    });
    const booked = await bookPurchaseDocument(T.ctx, { id: carrier.id });
    expect(booked).toMatchObject({ status: 'booked', subtotalCents: 5000, vatCents: 3150, totalCents: 8150, openCents: 8150 });
    expect(codesOf(booked)).toEqual([]);
    expect(await rubrics(T)).toEqual({ '5b': { baseCents: 0, vatCents: 3150 } });
    const balances = await asOwner<{ code: string; cents: number }>(
      `select a.code, sum(l.amount_cents)::int as cents from journal_lines l join journal_entries e on e.id = l.entry_id join ledger_accounts a on a.id = l.ledger_account_id where e.purchase_document_id = $1 group by a.code order by a.code`,
      [carrier.id],
    );
    expect(balances.rows.filter((r) => r.code.startsWith('4'))).toEqual([{ code: '4210', cents: 5000 }, { code: '4300', cents: 0 }]);
    expect((await getProfitAndLoss(T.ctx, { year: 2026 })).resultCents).toBe(-15000);
  });

  it('from the day without returns it is not said, and booking with the code is refused (B270)', async () => {
    const T = await createTenant('Invoer zonder aangifte');
    await updateAdministration(T.ctx, { vatExemptFrom: '2026-01-01' });
    const d = await upload(T, goods());
    expect(codesOf(d)).not.toContain('import_of_goods');
    await withCode(T, d, 'IINV');
    const contact = await createContact(T.ctx, { companyName: 'Overseas Parts BV', countryCode: 'US', isCustomer: false, isSupplier: true });
    await updatePurchaseDocumentDraft(T.ctx, { id: d.id, contactId: contact.id, lines: [await line(T, '4210', 'IINV', 10000)] });
    await expect(bookPurchaseDocument(T.ctx, { id: d.id })).rejects.toMatchObject({ code: 'validation', message: expect.stringContaining('geen btw-aangifte meer') });
  });
});

describe('an archived code in a purchase proposal (B298)', () => {
  const charged = (over: Partial<ReturnType<typeof answer>> = {}) => answer(over);
  const archive = async (T: Tenant, code: string) => updateVatCode(T.ctx, { id: await vatCodeId(T.administrationId, code), archived: true });
  const message = (code: string) => `Btw-code ${code} is gearchiveerd. Kies een andere btw-code, of maak het archiveren ongedaan bij Instellingen, Btw-codes.`;
  const ownI21 = (T: Tenant) => createVatCode(T.ctx, { code: 'INK21', name: 'Eigen inkoop', direction: 'purchase', rateBps: 2100, mechanism: 'charged', deductionRubric: '5b' });

  it('gives way to an own code that does the same', async () => {
    const T = await createTenant('Archief met eigen code');
    await ownI21(T);
    await archive(T, 'I21');
    const d = await upload(T, charged());
    expect(d).toMatchObject({ lines: [{ vatCode: 'INK21', amountCents: 10000, vatCents: 2100 }] });
    expect(codesOf(d)).not.toContain('archived_vat_code');
  });

  it('stays without one, with a warning that goes when another code is chosen or the document is booked', async () => {
    const T = await createTenant('Archief zonder eigen code');
    await archive(T, 'I21');
    const d = await upload(T, charged());
    expect(d.lines).toMatchObject([{ vatCode: 'I21' }]);
    expect(d.warnings.filter((w) => w.code === 'archived_vat_code')).toEqual([{ code: 'archived_vat_code', message: message('I21') }]);
    const other = await updatePurchaseDocumentDraft(T.ctx, { id: d.id, lines: [await line(T, '4210', 'IGEEN', 12100)] });
    expect(codesOf(other)).not.toContain('archived_vat_code');
    await updatePurchaseDocumentDraft(T.ctx, { id: d.id, lines: [await line(T, '4210', 'I21', 10000, 2100)] });
    const booked = await book(T, d, 'Leverancier', 'NL');
    expect(booked).toMatchObject({ status: 'booked', lines: [{ vatCode: 'I21' }] });
    expect(codesOf(booked)).not.toContain('archived_vat_code');
  });

  it('a draft from before counts as unchanged: a chosen supplier still brings its account', async () => {
    const T = await createTenant('Archief na het voorstel');
    const d = await upload(T, charged({ supplier: supplier('Iemand', 'NL') }));
    expect(d.lines).toMatchObject([{ vatCode: 'I21' }]);
    await ownI21(T);
    await archive(T, 'I21');
    expect((await getPurchaseDocument(T.ctx, d.id)).warnings).toContainEqual({ code: 'archived_vat_code', message: message('I21') });
    const contact = await createContact(T.ctx, { companyName: 'Winkel', countryCode: 'NL', defaultExpenseAccountId: await accountId(T.administrationId, '4300') });
    const chosen = await updatePurchaseDocumentDraft(T.ctx, { id: d.id, contactId: contact.id });
    expect(chosen.lines).toMatchObject([{ ledgerAccountId: await accountId(T.administrationId, '4300'), vatCode: 'INK21' }]);
  });

  it('follows the country of the supplier to a code that can be chosen (B275)', async () => {
    const T = await createTenant('Archief en land');
    await createVatCode(T.ctx, { code: 'BUITEN', name: 'Eigen dienst', direction: 'purchase', rateBps: 2100, mechanism: 'reverse_charge', baseRubric: '4a', vatRubric: '4a', deductionRubric: '5b', periodBasis: 'delivery_date' });
    await archive(T, 'IBEUD');
    const d = await upload(T, abroad({ supplier: supplier('Ergens', null) }));
    await updatePurchaseDocumentDraft(T.ctx, { id: d.id, lines: [{ ...(await line(T, '4210', 'IEUD', 10000)), description: 'Anders' }] });
    const known = await updatePurchaseDocumentDraft(T.ctx, { id: d.id, newSupplier: { companyName: 'Ergens', countryCode: 'US' } });
    expect(known.lines).toMatchObject([{ description: 'Anders', vatCode: 'BUITEN' }]);
  });
});
