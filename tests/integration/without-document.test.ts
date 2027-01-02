import '../helpers/storage';
import { describe, expect, it, vi } from 'vitest';
import { loadFormOptions } from '../../src/app/(app)/memoriaal/form-data';
import { closeFiscalYear, closeVatQuarter } from '../../src/services/closing';
import { type Ctx } from '../../src/services/context';
import { type ManualEntryLineInput, createManualEntryDraft, getManualEntry, postManualEntry, reverseManualEntry } from '../../src/services/manual-entries';
import { bookPurchaseDocument, updatePurchaseDocumentDraft, uploadPurchaseDocument } from '../../src/services/purchases';
import { getPeriodStatus, listOpenItems } from '../../src/services/reports';
import { getWithoutDocument } from '../../src/services/without-document';
import { accountId, asOwner, createTenant, vatCodeId } from '../helpers/db';
import { startWith } from '../helpers/opening-balance';
import { pdfBytes } from '../helpers/purchases';
import { completeSeller, dutchCustomer, finalInvoice } from '../helpers/sales';

// B280: a prepayment or credit note of before the start stands on debtors or creditors without a document. A manual entry
// can set it off or write it off, and nothing more than that. Invented data only.

const session = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('@/lib/session', () => ({ requireSessionCtx: async () => session.ctx as Ctx }));

type Line = [code: string, amountCents: number, more?: Partial<ManualEntryLineInput>];

/** Started on 1 January 2025 with a prepayment of a customer (121.00 credit) and one to a supplier (60.00 debit). */
async function started(name: string) {
  const T = await createTenant(name);
  await completeSeller(T.ctx, name);
  await startWith(T.ctx, 2025, { '1000': 100_000, '1100': -12_100, '1600': 6_000, '0500': -93_900 }, { acceptedRest: { debtorsCents: -12_100, creditorsCents: 6_000 } });
  const draft = async (date: string, ...lines: Line[]) =>
    createManualEntryDraft(T.ctx, { date, description: 'Verrekening', lines: await Promise.all(lines.map(async ([code, amountCents, more]) => ({ ledgerAccountId: await accountId(T.administrationId, code), amountCents, ...more }))) });
  return {
    ...T,
    draft,
    post: async (date: string, ...lines: Line[]) => postManualEntry(T.ctx, { id: (await draft(date, ...lines)).id }),
    /** What the report shows: what customers owe and what we owe, without a document. */
    left: async (date?: string) => {
      const r = await listOpenItems(T.ctx, date ? { date } : {});
      return [r.receivables.unallocatedCents, r.payables.unallocatedCents];
    },
  };
}

describe('settling what stands on debtors or creditors without a document', () => {
  it('sets off a prepayment of a customer against a later invoice, in one entry', async () => {
    const T = await started('Vooruitbetaling klant');
    const invoice = await finalInvoice(T.ctx, (await dutchCustomer(T.ctx)).id, { invoiceDate: '2025-02-01', amountCents: 10_000 });
    expect(invoice.totalCents).toBe(12_100);
    expect(await T.left()).toEqual([-12_100, -6_000]);
    const posted = await T.post('2025-02-10', ['1100', 12_100], ['1100', -12_100, { salesInvoiceId: invoice.id }]);
    expect(posted).toMatchObject({ status: 'posted', warnings: [] });
    expect(await T.left()).toEqual([0, -6_000]);
    expect((await listOpenItems(T.ctx)).items).toEqual([]);
    const lines = await asOwner('select amount_cents::int as cents, contact_id is null as nobody, sales_invoice_id from journal_lines where entry_id = $1 order by line_no', [posted.journalEntryId]);
    expect(lines.rows).toEqual([{ cents: 12_100, nobody: true, sales_invoice_id: null }, { cents: -12_100, nobody: false, sales_invoice_id: invoice.id }]);
  });

  it('sets off a prepayment to a supplier against a later receipt, and writes off the rest', async () => {
    const T = await started('Vooruitbetaling leverancier');
    const doc = await uploadPurchaseDocument(T.ctx, { filename: 'bon.pdf', bytes: pdfBytes() });
    await updatePurchaseDocumentDraft(T.ctx, { id: doc.id, contactId: (await dutchCustomer(T.ctx)).id, invoiceNumber: 'F-1', invoiceDate: '2025-02-01', lines: [{ ledgerAccountId: await accountId(T.administrationId, '4200'), vatCodeId: await vatCodeId(T.administrationId, 'IGEEN'), amountCents: 5_000 }] });
    await bookPurchaseDocument(T.ctx, { id: doc.id });
    await T.post('2025-02-10', ['1600', -5_000], ['1600', 5_000, { purchaseDocumentId: doc.id }]);
    expect(await T.left()).toEqual([-12_100, -1_000]);
    await T.post('2025-02-11', ['1600', -1_000], ['4200', 1_000]);
    expect(await T.left()).toEqual([-12_100, 0]);
    expect(await T.left('2025-02-10')).toEqual([-12_100, -1_000]);
  });

  it.each([
    ['past zero', ['1100', 12_101], 'debtors_needs_sales_invoice', /^Regel 1: Een regel op Debiteuren .* Dat is EUR 121,00 credit, dus boek zonder factuur samen hooguit EUR 121,00 debet\.$/],
    ['the wrong way', ['1100', -100], 'debtors_needs_sales_invoice', /hooguit EUR 121,00 debet/],
    ['past zero on creditors', ['1600', -6_001], 'creditors_needs_purchase_document', /^Regel 1: Een regel op Crediteuren .* Dat is EUR 60,00 debet, dus boek zonder bon samen hooguit EUR 60,00 credit\.$/],
    ['the wrong way on creditors', ['1600', 100], 'creditors_needs_purchase_document', /hooguit EUR 60,00 credit/],
  ] as [string, Line, string, RegExp][])('refuses %s, and says so on the draft', async (_, line, code, message) => {
    const T = await started('Te veel');
    const draft = await T.draft('2025-02-10', line, ['4200', -line[1]]);
    expect(draft.warnings).toEqual([{ code: 'without_document', message: expect.stringMatching(message) }]);
    await expect(postManualEntry(T.ctx, { id: draft.id })).rejects.toMatchObject({ code: 'validation', message: expect.stringMatching(message), details: { code, line: 0 } });
    expect(await getManualEntry(T.ctx, draft.id)).toMatchObject({ status: 'draft' });
    expect(await T.left()).toEqual([-12_100, -6_000]);
  });

  it('refuses every such line when there is nothing to settle', async () => {
    const T = await createTenant('Niets zonder factuur');
    const draft = await createManualEntryDraft(T.ctx, { date: '2025-02-10', description: 'Los', lines: [{ ledgerAccountId: await accountId(T.administrationId, '1100'), amountCents: 100 }, { ledgerAccountId: await accountId(T.administrationId, '4200'), amountCents: -100 }] });
    await expect(postManualEntry(T.ctx, { id: draft.id })).rejects.toMatchObject({ message: expect.stringContaining('wat daar al zonder factuur staat, en dat is er niet.') });
  });

  it('two entries at the same time cannot both settle it', async () => {
    const T = await started('Tegelijk');
    const drafts = await Promise.all([1, 2, 3].map(() => T.draft('2025-02-10', ['1100', 12_100], ['4200', -12_100])));
    const results = await Promise.allSettled(drafts.map((d) => postManualEntry(T.ctx, { id: d.id })));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected', 'rejected']);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ message: expect.stringContaining('en dat is er niet') });
    expect((await T.left())[0]).toBe(0);
  });

  it('a reversal brings it back, after which it can be settled again', async () => {
    const T = await started('Terug');
    const posted = await T.post('2025-02-10', ['1100', 12_100], ['4200', -12_100]);
    await reverseManualEntry(T.ctx, { id: posted.id, date: '2025-02-10' });
    expect((await T.left())[0]).toBe(-12_100);
    await T.post('2025-02-11', ['1100', 2_100], ['4200', -2_100]);
    expect((await T.left())[0]).toBe(-10_000);
  });

  it('keeps the balance and the closed period as they are for any entry', async () => {
    const T = await started('Andere regels');
    await expect(T.post('2025-02-10', ['1100', 12_100], ['4200', -12_000])).rejects.toMatchObject({ details: { code: 'invalid_entry' } });
    for (const quarter of [1, 2, 3, 4]) await closeVatQuarter(T.ctx, { year: 2025, quarter });
    await closeFiscalYear(T.ctx, { year: 2025 });
    await expect(T.post('2025-12-31', ['1100', 12_100], ['4200', -12_100])).rejects.toMatchObject({ message: expect.stringContaining('afgesloten') });
    expect(await T.post('2026-01-01', ['1100', 12_100], ['4200', -12_100])).toMatchObject({ status: 'posted' });
  });

  it('the form gets the same figure as the report, of its own administration only', async () => {
    const [T, Other] = [await started('Scherm'), await createTenant('Scherm ander')];
    const expected = [{ ledgerAccountId: await accountId(T.administrationId, '1100'), balanceCents: -12_100 }, { ledgerAccountId: await accountId(T.administrationId, '1600'), balanceCents: 6_000 }];
    session.ctx = T.ctx;
    expect((await loadFormOptions()).withoutDocument.sort((a, b) => a.balanceCents - b.balanceCents)).toEqual(expected);
    expect(await getWithoutDocument(Other.ctx)).toEqual([]);
    await expect(getWithoutDocument({ ...Other.ctx, administrationId: T.administrationId })).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('closing a year with such a balance (B280)', () => {
  it('is named for the year and not for a quarter, and does not hold it up', async () => {
    const T = await started('Jaar sluiten');
    const status = () => getPeriodStatus(T.ctx, { year: 2025 });
    const before = await status();
    expect(before.quarters.map((q) => q.clearingBalances)).toEqual([[], [], [], []]);
    expect(before.clearingBalances).toEqual([
      { ledgerAccountId: await accountId(T.administrationId, '1100'), code: '1100', name: 'Debiteuren', role: 'debtors', date: '2025-12-31', balanceCents: -12_100, message: expect.stringMatching(/^Op 31 december 2025 staat er EUR 121,00 \(credit\) op Debiteuren zonder factuur/) },
      expect.objectContaining({ role: 'creditors', balanceCents: 6_000, message: expect.stringContaining('EUR 60,00 (debet) op Crediteuren zonder bon') }),
    ]);
    await T.post('2025-02-11', ['1600', -6_000], ['4200', 6_000]);
    // An invoice that is open is not a balance without one.
    await finalInvoice(T.ctx, (await dutchCustomer(T.ctx)).id, { invoiceDate: '2025-02-01' });
    expect((await status()).clearingBalances.map((c) => [c.role, c.balanceCents])).toEqual([['debtors', -12_100]]);
    for (const quarter of [1, 2, 3, 4]) await closeVatQuarter(T.ctx, { year: 2025, quarter });
    await closeFiscalYear(T.ctx, { year: 2025 });
    expect((await status()).yearClosed).not.toBeNull();
  });
});
