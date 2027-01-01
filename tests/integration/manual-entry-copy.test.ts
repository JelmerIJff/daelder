import '../helpers/storage';
import { afterEach, describe, expect, it } from 'vitest';
import { setExtractor } from '../../src/lib/extraction';
import { closeVatQuarter } from '../../src/services/closing';
import { createContact } from '../../src/services/contacts';
import { type Ctx } from '../../src/services/context';
import { attachEntryDocument } from '../../src/services/entry-documents';
import { type ManualEntryLineInput, copyManualEntryToDraft, createManualEntryDraft, getManualEntry, listManualEntries, postManualEntry, reverseManualEntry } from '../../src/services/manual-entries';
import { bookPurchaseDocument, reversePurchaseDocument, updatePurchaseDocumentDraft, uploadPurchaseDocument } from '../../src/services/purchases';
import { accountId, asOwner, createTenant, vatCodeId } from '../helpers/db';
import { createFoundation } from '../helpers/foundation';
import { answer, extractorAnswers, pdfBytes } from '../helpers/purchases';
import { completeSeller, dutchCustomer, finalInvoice, germanCustomer } from '../helpers/sales';

// B272: a final manual entry as a new draft, with its date, description and lines.

type Line = { account: string; cents: number; code?: string; description?: string; contactId?: string; purchaseDocumentId?: string; salesInvoiceId?: string };
afterEach(() => setExtractor(null));

const posted = async (ctx: Ctx, lines: Line[], over: { date?: string; correctsQuarter?: { year: number; quarter: number } } = {}) => {
  const input: ManualEntryLineInput[] = [];
  for (const { account, cents, code, ...rest } of lines) input.push({ ledgerAccountId: await accountId(ctx.administrationId, account), amountCents: cents, ...(code ? { vatCodeId: await vatCodeId(ctx.administrationId, code) } : {}), ...rest });
  const draft = await createManualEntryDraft(ctx, { date: '2026-05-10', description: 'Correctie', lines: input, ...over });
  return postManualEntry(ctx, { id: draft.id });
};
const plain = (amountCents = 100): Line[] => [{ account: '4200', cents: amountCents }, { account: '4210', cents: -amountCents }];
const receipt = async (ctx: Ctx) => {
  extractorAnswers(answer({ invoice_date: '2026-05-02', due_date: '2026-05-02' }));
  const doc = await uploadPurchaseDocument(ctx, { filename: 'bon.pdf', bytes: pdfBytes() });
  const supplier = await createContact(ctx, { companyName: 'Leverancier', isCustomer: false, isSupplier: true });
  await updatePurchaseDocumentDraft(ctx, { id: doc.id, contactId: supplier.id });
  return bookPurchaseDocument(ctx, { id: doc.id });
};

describe('a copy of a final manual entry', () => {
  it('has every kind of line: account, amount, description, VAT code, customer, sales invoice and purchase', async () => {
    const { ctx } = await createTenant('Memoriaal kopie');
    await completeSeller(ctx);
    const invoice = await finalInvoice(ctx, (await dutchCustomer(ctx)).id, { invoiceDate: '2026-05-01' });
    const purchase = await receipt(ctx);
    const german = (await germanCustomer(ctx)).id;
    const entry = await posted(ctx, [
      { account: '1100', cents: -1000, salesInvoiceId: invoice.id },
      { account: '1600', cents: 1000, purchaseDocumentId: purchase.id },
      { account: '4200', cents: 10000, code: 'I21', description: 'Hosting' },
      { account: '1400', cents: 2100, code: 'I21' },
      { account: '0510', cents: 37900 },
      { account: '8000', cents: -50000, code: 'VEUD', contactId: german },
    ]);
    const copy = await copyManualEntryToDraft(ctx, { id: entry.id });
    expect(copy).toMatchObject({ status: 'draft', date: '2026-05-10', description: 'Correctie', lines: entry.lines, journalEntryId: null, entryNo: null, reversedOn: null, differenceCents: 0, documents: [] });
    expect(copy.id).not.toBe(entry.id);
    expect(await getManualEntry(ctx, entry.id)).toMatchObject({ status: 'posted', version: entry.version, reversalEntryId: null });
    // It can be posted as it is, as an entry of its own.
    expect((await postManualEntry(ctx, { id: copy.id })).journalEntryId).not.toBe(entry.journalEntryId);
    expect((await asOwner('select action, entity_id from audit_log where administration_id = $1 and action = $2', [ctx.administrationId, 'manual_entry.copy_to_draft'])).rows).toEqual([{ action: 'manual_entry.copy_to_draft', entity_id: copy.id }]);
  });

  it('names the person of an advance in a foundation', async () => {
    const ctx = await createFoundation({ name: 'Stichting met kopie', vatPeriod: 'quarter' });
    const hanna = (await createContact(ctx, { companyName: 'Hanna', isCustomer: false })).id;
    const entry = await posted(ctx, [{ account: '4750', cents: 2500 }, { account: '1650', cents: -2500, contactId: hanna }]);
    expect((await copyManualEntryToDraft(ctx, { id: entry.id })).lines).toEqual(entry.lines);
  });

  it('leaves out the corrected quarter and the documents', async () => {
    const { ctx } = await createTenant('Memoriaal kopie correctie');
    await closeVatQuarter(ctx, { year: 2026, quarter: 1 });
    const entry = await posted(ctx, [{ account: '1400', cents: 2100, code: 'I21' }, { account: '4200', cents: -2100 }], { correctsQuarter: { year: 2026, quarter: 1 } });
    await attachEntryDocument(ctx, { target: { manualEntryId: entry.id }, filename: 'brief.pdf', bytes: pdfBytes() });
    expect(await getManualEntry(ctx, entry.id)).toMatchObject({ correctsQuarter: { year: 2026, quarter: 1 }, documents: [{ filename: 'brief.pdf' }] });
    expect(await copyManualEntryToDraft(ctx, { id: entry.id })).toMatchObject({ correctsQuarter: null, documents: [] });
  });

  it('can be made of an entry that is reversed, also when it refers to a purchase that is reversed since', async () => {
    const { ctx } = await createTenant('Memoriaal kopie na tegenboeken');
    const purchase = await receipt(ctx);
    const entry = await posted(ctx, [{ account: '1600', cents: 1000, purchaseDocumentId: purchase.id }, { account: '0510', cents: -1000 }]);
    await reverseManualEntry(ctx, { id: entry.id, date: '2026-05-11' });
    await reversePurchaseDocument(ctx, { id: purchase.id, date: '2026-05-11' });
    const copy = await copyManualEntryToDraft(ctx, { id: entry.id });
    expect(copy).toMatchObject({ status: 'draft', date: '2026-05-10', lines: entry.lines });
    await expect(postManualEntry(ctx, { id: copy.id })).rejects.toThrow('geboekt inkoopstuk');
  });

  it('gives the same draft for the same key, and another one without', async () => {
    const { ctx } = await createTenant('Memoriaal kopie sleutel');
    const entry = await posted(ctx, plain());
    const first = await copyManualEntryToDraft(ctx, { id: entry.id, idempotencyKey: 'copy-1' });
    expect((await copyManualEntryToDraft(ctx, { id: entry.id, idempotencyKey: 'copy-1' })).id).toBe(first.id);
    expect((await copyManualEntryToDraft(ctx, { id: entry.id })).id).not.toBe(first.id);
    expect((await listManualEntries(ctx, { status: 'draft' })).items).toHaveLength(2);
  });

  it('is refused for a draft and for an entry of another administration', async () => {
    const [mine, theirs] = [await createTenant('Memoriaal kopie A'), await createTenant('Memoriaal kopie B')];
    const draft = await createManualEntryDraft(mine.ctx, { date: '2026-05-10', description: 'Concept' });
    await expect(copyManualEntryToDraft(mine.ctx, { id: draft.id })).rejects.toMatchObject({ code: 'validation', message: 'Alleen een definitieve memoriaalboeking kan naar een nieuw concept worden gekopieerd. Dit is nog een concept: pas het zelf aan.' });
    const entry = await posted(theirs.ctx, plain());
    await expect(copyManualEntryToDraft(mine.ctx, { id: entry.id })).rejects.toMatchObject({ code: 'not_found' });
    expect((await listManualEntries(mine.ctx)).items.map((m) => m.id)).toEqual([draft.id]);
    expect((await listManualEntries(theirs.ctx)).items.map((m) => m.id)).toEqual([entry.id]);
  });
});
