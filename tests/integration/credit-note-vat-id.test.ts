import '../helpers/storage';
import { extractText } from 'unpdf';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { type BuyerSnapshot } from '../../src/lib/pdf/invoice-html';
import { closePdfBrowser } from '../../src/lib/pdf/render';
import { updateContact } from '../../src/services/contacts';
import { getIcpList } from '../../src/services/reports';
import { type SalesInvoice, createCreditNoteDraft, finalizeSalesInvoice, getSalesInvoice, getSalesInvoicePdf } from '../../src/services/sales-invoices';
import { asOwner, createTenant } from '../helpers/db';
import { completeSeller, finalInvoice, germanCustomer } from '../helpers/sales';

// The VAT id on a credit note is that of the invoice it credits (B301, Wet OB 1968 art. 35a lid 1 onder d).

const [A, B] = ['DE123456789', 'DE987654321'];
const Q3 = { year: 2026, quarter: 3 };

afterAll(closePdfBrowser);

describe('the VAT id on a credit note (B301)', () => {
  let ctx: Awaited<ReturnType<typeof createTenant>>['ctx'];
  let customer: string;
  let invoice: SalesInvoice;
  beforeEach(async () => {
    ({ ctx } = await createTenant('Creditfactuur btw-id'));
    await completeSeller(ctx);
    customer = (await germanCustomer(ctx)).id;
    invoice = await finalInvoice(ctx, customer, { code: 'VEUD', invoiceDate: '2026-06-15' });
  });
  const credit = () => createCreditNoteDraft(ctx, { invoiceId: invoice.id, invoiceDate: '2026-07-05' });
  const stored = async (id: string) => (await asOwner<{ buyer: BuyerSnapshot }>('select buyer_snapshot as buyer from sales_invoices where id = $1', [id])).rows[0]!.buyer;
  const icp = async () => (await getIcpList(ctx, Q3)).items.map((i) => [i.vatId, i.servicesCents]);

  it('is that of the invoice, with the name and address of the contact now, and the ICP return takes it off there', async () => {
    await updateContact(ctx, { id: customer, vatId: B, companyName: 'Neue Kunde GmbH', city: 'Hamburg' });
    const note = await credit();
    const notice = `Op deze creditfactuur komt btw-id ${A} van factuur ${invoice.number}. Bij Neue Kunde GmbH staat nu ${B}.`;
    expect(note).toMatchObject({ customerVatId: A, notices: [notice] });
    const printed = async () => (await extractText(new Uint8Array((await getSalesInvoicePdf(ctx, note.id)).bytes), { mergePages: true })).text;
    expect(await printed()).toContain(A);
    expect(await printed()).not.toContain(B);

    expect(await finalizeSalesInvoice(ctx, { id: note.id })).toMatchObject({ status: 'final', customerVatId: A, notices: [] });
    expect(await stored(note.id)).toMatchObject({ vatId: A, companyName: 'Neue Kunde GmbH', city: 'Hamburg' });
    expect(await icp()).toEqual([[A, -10000]]);
    expect(await printed()).toContain(A);
  });

  it('stays when the contact has none any more, so that the credit note can be made final', async () => {
    await updateContact(ctx, { id: customer, vatId: null });
    const note = await credit();
    expect(note.notices).toEqual([`Op deze creditfactuur komt btw-id ${A} van factuur ${invoice.number}. Bij Kunde GmbH staat nu geen btw-id.`]);
    await finalizeSalesInvoice(ctx, { id: note.id });
    expect((await stored(note.id)).vatId).toBe(A);
    expect(await icp()).toEqual([[A, -10000]]);
  });

  it('is that of the contact when the invoice has none, and without one it is refused', async () => {
    await asOwner('alter table sales_invoices disable trigger user');
    try {
      await asOwner(`update sales_invoices set buyer_snapshot = jsonb_set(buyer_snapshot, '{vatId}', 'null') where id = $1`, [invoice.id]);
    } finally {
      await asOwner('alter table sales_invoices enable trigger user');
    }
    await updateContact(ctx, { id: customer, vatId: null });
    const note = await credit();
    expect(note).toMatchObject({ customerVatId: null, notices: [] });
    await expect(finalizeSalesInvoice(ctx, { id: note.id })).rejects.toMatchObject({ code: 'validation', message: expect.stringContaining('btw-id') });
    await updateContact(ctx, { id: customer, vatId: B });
    expect(await getSalesInvoice(ctx, note.id)).toMatchObject({ customerVatId: B, notices: [] });
    await finalizeSalesInvoice(ctx, { id: note.id });
    expect((await stored(note.id)).vatId).toBe(B);
  });
});
