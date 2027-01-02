import '../helpers/storage';
import { beforeAll, describe, expect, it } from 'vitest';
import { createBookingRule, updateBookingRule } from '../../src/services/bank';
import { createLedgerAccount } from '../../src/services/ledger-accounts';
import { createProduct, updateProduct } from '../../src/services/products';
import { updatePurchaseDocumentDraft, uploadPurchaseDocument } from '../../src/services/purchases';
import { createSalesInvoiceDraft, finalizeSalesInvoice, updateSalesInvoiceDraft } from '../../src/services/sales-invoices';
import { createVatCode, getVatCodeUses, listVatCodes, updateVatCode } from '../../src/services/vat-codes';
import { accountId, createTenant, vatCodeId } from '../helpers/db';
import { answer, extractorAnswers, pdfBytes } from '../helpers/purchases';
import { completeSeller, dutchCustomer } from '../helpers/sales';

type Tenant = Awaited<ReturnType<typeof createTenant>>;

describe('an archived VAT code (B239)', () => {
  let T: Tenant;
  const archive = async (code: string) => updateVatCode(T.ctx, { id: await vatCodeId(T.administrationId, code), archived: true });

  beforeAll(async () => {
    T = await createTenant('Archief BV');
    await completeSeller(T.ctx);
  });

  it.each(['VGEEN', 'IGEEN'])('the code without VAT %s cannot be archived, and can still be renamed', async (code) => {
    await expect(archive(code)).rejects.toMatchObject({ code: 'validation', message: `Btw-code ${code} is niet te archiveren: de app zet hem zelf op regels zonder btw.` });
    const id = await vatCodeId(T.administrationId, code);
    expect(await updateVatCode(T.ctx, { id, name: 'Zonder btw' })).toMatchObject({ name: 'Zonder btw', archived: false });
  });

  it('a sales line without a code does not get an archived V21', async () => {
    const customer = await dutchCustomer(T.ctx);
    const line = { description: 'Advies', quantityMilli: 1000, unitPriceCents: 10000 };
    const before = await createSalesInvoiceDraft(T.ctx, { contactId: customer.id, invoiceDate: '2026-06-15', lines: [line] });
    expect(before.lines[0]).toMatchObject({ vatCode: 'V21' });
    await archive('V21');
    await expect(createSalesInvoiceDraft(T.ctx, { contactId: customer.id, invoiceDate: '2026-06-15', lines: [line] })).rejects.toMatchObject({ code: 'validation', message: 'Regel 1: kies een btw-code.' });
    // What was chosen before stays; a new line cannot get it any more (B298).
    const kept = { ...line, vatCodeId: await vatCodeId(T.administrationId, 'V21') };
    const refused = { code: 'validation', message: 'Regel 1: btw-code V21 is gearchiveerd. Kies een andere btw-code.' };
    await expect(createSalesInvoiceDraft(T.ctx, { contactId: customer.id, invoiceDate: '2026-06-15', lines: [kept] })).rejects.toMatchObject(refused);
    expect((await updateSalesInvoiceDraft(T.ctx, { id: before.id, lines: [{ ...kept, unitPriceCents: 20000 }] })).lines).toMatchObject([{ vatCode: 'V21', unitPriceCents: 20000 }]);
    await expect(updateSalesInvoiceDraft(T.ctx, { id: before.id, lines: [kept, kept] })).rejects.toMatchObject({ message: refused.message.replace('1', '2') });
  });

  it('a purchase proposal keeps the VAT treatment: archiving a code never moves a document to another one', async () => {
    await archive('I21');
    expect((await listVatCodes(T.ctx)).items.map((c) => c.code)).not.toContain('I21');
    extractorAnswers(answer());
    const doc = await uploadPurchaseDocument(T.ctx, { filename: 'factuur.pdf', bytes: pdfBytes() });
    expect(doc.lines).toMatchObject([{ vatCode: 'I21', amountCents: 10000, vatCents: 2100 }]);
  });
});

describe('where a VAT code is still used (B298)', () => {
  it('counts what would bring it again, per administration', async () => {
    const T = await createTenant('Gebruik BV');
    const B = await createTenant('Ander gebruik BV');
    for (const X of [T, B]) await completeSeller(X.ctx);
    const own = async (code: string) => createVatCode(T.ctx, { code, name: 'Eigen', direction: code === 'EIGENI' ? 'purchase' : 'sales', rateBps: 2100, mechanism: 'charged', ...(code === 'EIGENI' ? { deductionRubric: '5b' as const } : { baseRubric: '1a' as const, vatRubric: '1a' as const }) });
    const sales = (await own('EIGENV')).id;
    const purchase = (await own('EIGENI')).id;
    expect(await getVatCodeUses(T.ctx)).not.toHaveProperty(sales);

    const revenueAccountId = await accountId(T.administrationId, '8000');
    const product = async (name: string) => createProduct(T.ctx, { name, unitPriceCents: 10000, vatCodeId: sales, revenueAccountId });
    await product('Een');
    await updateProduct(T.ctx, { id: (await product('Twee')).id, archived: true });
    const customer = await dutchCustomer(T.ctx, { defaultSalesVatCodeId: sales, defaultPurchaseVatCodeId: purchase });
    await createLedgerAccount(T.ctx, { code: '8050', name: 'Lessen', type: 'revenue', defaultVatCodeId: sales });
    const rule = await createBookingRule(T.ctx, { name: 'Les', matchField: 'description', matchValue: 'les', ledgerAccountId: revenueAccountId, vatCodeId: sales });
    await updateBookingRule(T.ctx, { id: rule.id, isActive: false });
    const line = { description: 'Les', quantityMilli: 1000, unitPriceCents: 10000, vatCodeId: sales };
    await createSalesInvoiceDraft(T.ctx, { contactId: customer.id, invoiceDate: '2026-06-15', lines: [line, line] });
    const final = await createSalesInvoiceDraft(T.ctx, { contactId: customer.id, invoiceDate: '2026-06-15', lines: [line] });
    await finalizeSalesInvoice(T.ctx, { id: final.id });
    extractorAnswers(answer());
    const doc = await uploadPurchaseDocument(T.ctx, { filename: 'factuur.pdf', bytes: pdfBytes() });
    const cost = { ledgerAccountId: await accountId(T.administrationId, '4210'), vatCodeId: purchase, amountCents: 5000, vatCents: 1050 };
    await updatePurchaseDocumentDraft(T.ctx, { id: doc.id, lines: [cost, cost] });

    const uses = await getVatCodeUses(T.ctx);
    expect(uses[sales]).toEqual({ products: 1, contacts: 1, ledgerAccounts: 1, bookingRules: 1, salesInvoiceDrafts: 1, purchaseDocumentDrafts: 0 });
    expect(uses[purchase]).toEqual({ products: 0, contacts: 1, ledgerAccounts: 0, bookingRules: 0, salesInvoiceDrafts: 0, purchaseDocumentDrafts: 1 });
    // Another administration sees its own only: its accounts have defaults too.
    const others = await getVatCodeUses(B.ctx);
    expect(Object.keys(others).length).toBeGreaterThan(0);
    expect(Object.keys(others).filter((id) => id in uses)).toEqual([]);
  });
});
