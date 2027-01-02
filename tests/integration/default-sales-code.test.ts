import '../helpers/storage';
import { beforeEach, describe, expect, it } from 'vitest';
import { updateAdministration } from '../../src/services/administration';
import { updateContact } from '../../src/services/contacts';
import { createProduct } from '../../src/services/products';
import { createCreditNoteDraft, createSalesInvoiceDraft, finalizeSalesInvoice, getSalesInvoice, updateSalesInvoiceDraft } from '../../src/services/sales-invoices';
import { updateVatCode } from '../../src/services/vat-codes';
import { accountId, createTenant, vatCodeId } from '../helpers/db';
import { completeSeller, dutchCustomer, finalInvoice } from '../helpers/sales';

// The code of a sales line that has none (B297), and a product or an explicit code that is archived (B298).

type Tenant = Awaited<ReturnType<typeof createTenant>>;
let T: Tenant;
let customer: string;
const code = (c: string) => vatCodeId(T.administrationId, c);
const archive = async (c: string, archived = true) => updateVatCode(T.ctx, { id: await code(c), archived });
const product = async (c: string, name = 'Workshop') => (await createProduct(T.ctx, { name, unitPriceCents: 10000, vatCodeId: await code(c), revenueAccountId: await accountId(T.administrationId, '8000') })).id;

const line = { description: 'Advies', quantityMilli: 1000, unitPriceCents: 10000 };
type Lines = NonNullable<Parameters<typeof createSalesInvoiceDraft>[1]['lines']>;
const draftWith = (lines: Lines, over: { invoiceDate?: string; deliveryDate?: string } = {}) => createSalesInvoiceDraft(T.ctx, { contactId: customer, invoiceDate: '2026-06-15', ...over, lines });
const codesOf = (inv: { lines: { vatCode: string }[] }) => inv.lines.map((l) => l.vatCode);

beforeEach(async () => {
  T = await createTenant('Standaardcode');
  await completeSeller(T.ctx);
  customer = (await dutchCustomer(T.ctx)).id;
});

describe('a line without a VAT code', () => {
  it('gets the one of the product, else of the contact, else of the revenue account, else V21', async () => {
    const eu = { ...line, revenueAccountId: await accountId(T.administrationId, '8100') };
    const workshop = { productId: await product('V9') };
    expect(codesOf(await draftWith([line, eu, workshop]))).toEqual(['V21', 'VEUD', 'V9']);
    await updateContact(T.ctx, { id: customer, defaultSalesVatCodeId: await code('V0') });
    expect(codesOf(await draftWith([line, eu, workshop]))).toEqual(['V0', 'V0', 'V9']);
  });

  it('skips an archived default, and asks for a code when nothing is left', async () => {
    const workshop = { productId: await product('V9') };
    await updateContact(T.ctx, { id: customer, defaultSalesVatCodeId: await code('V0') });
    await archive('V9');
    expect(codesOf(await draftWith([workshop]))).toEqual(['V0']);
    await archive('V0');
    expect(codesOf(await draftWith([workshop, line]))).toEqual(['V21', 'V21']);
    await archive('V21');
    await expect(draftWith([workshop])).rejects.toMatchObject({ code: 'validation', message: 'Regel 1: kies een btw-code.' });
  });

  it('has no VAT from the day without returns, also when its default is archived (B270)', async () => {
    await updateAdministration(T.ctx, { vatExemptFrom: '2026-07-01' });
    const workshop = { productId: await product('V9') };
    await archive('V9');
    expect(codesOf(await draftWith([line, workshop], { invoiceDate: '2026-07-02' }))).toEqual(['VGEEN', 'VGEEN']);
    expect(codesOf(await draftWith([line, workshop], { invoiceDate: '2026-06-30' }))).toEqual(['V21', 'V21']);
    // The exemption does not cover a supply of before that day.
    expect(codesOf(await draftWith([line], { invoiceDate: '2026-07-02', deliveryDate: '2026-06-20' }))).toEqual(['V21']);
  });
});

describe('a product with an archived code', () => {
  it('has a notice on the draft that names both codes, until the product has another one', async () => {
    const id = await product('V9');
    const before = await draftWith([{ productId: id }]);
    expect(before.notices).toEqual([]);
    await archive('V9');
    // The draft from before keeps the code (B239).
    expect(await getSalesInvoice(T.ctx, before.id)).toMatchObject({ lines: [{ vatCode: 'V9' }], notices: [] });
    const after = await draftWith([{ productId: id }]);
    expect(after).toMatchObject({ lines: [{ vatCode: 'V21', vatRateBps: 2100 }], notices: ['De btw-code V9 van Workshop is gearchiveerd. Op de regel staat nu V21.'] });
    expect((await finalizeSalesInvoice(T.ctx, { id: after.id })).notices).toEqual([]);
  });
});

describe('an archived code that is given', () => {
  it('is refused on a new line, and stays on a line that had it', async () => {
    const v9 = { ...line, vatCodeId: await code('V9') };
    const draft = await draftWith([v9, line]);
    await archive('V9');
    await expect(draftWith([line, v9])).rejects.toMatchObject({ code: 'validation', message: 'Regel 2: btw-code V9 is gearchiveerd. Kies een andere btw-code.' });
    // Another order is no new line.
    expect(codesOf(await updateSalesInvoiceDraft(T.ctx, { id: draft.id, lines: [line, v9] }))).toEqual(['V21', 'V9']);
    await expect(updateSalesInvoiceDraft(T.ctx, { id: draft.id, lines: [v9, v9] })).rejects.toMatchObject({ message: expect.stringMatching(/^Regel 2: btw-code V9 is gearchiveerd/) });
    expect(codesOf(await updateSalesInvoiceDraft(T.ctx, { id: draft.id, lines: [line] }))).toEqual(['V21']);
    await expect(updateSalesInvoiceDraft(T.ctx, { id: draft.id, lines: [v9] })).rejects.toMatchObject({ message: expect.stringMatching(/^Regel 1/) });
  });

  it('stays on a credit note: its lines come from the invoice (B233)', async () => {
    const invoice = await finalInvoice(T.ctx, customer, { code: 'V9' });
    await archive('V9');
    const note = await createCreditNoteDraft(T.ctx, { invoiceId: invoice.id, invoiceDate: '2026-06-20' });
    expect(codesOf(note)).toEqual(['V9']);
    expect(note.notices).toEqual([]);
    const half = { description: 'De helft', quantityMilli: -500, unitPriceCents: 10000, vatCodeId: await code('V9') };
    expect(codesOf(await updateSalesInvoiceDraft(T.ctx, { id: note.id, lines: [half] }))).toEqual(['V9']);
  });
});
