import '../helpers/storage';
import { describe, expect, it } from 'vitest';
import { updateAdministration } from '../../src/services/administration';
import { bookBankTransaction, importBankFile, listBankTransactions } from '../../src/services/bank';
import { closeVatQuarter } from '../../src/services/closing';
import { getJournalEntry } from '../../src/services/journal';
import { createCreditNoteDraft, finalizeSalesInvoice } from '../../src/services/sales-invoices';
import { ingCsv } from '../helpers/bank';
import { accountId, createTenant } from '../helpers/db';
import { completeSeller, draft, dutchCustomer, finalInvoice, germanCustomer } from '../helpers/sales';

// A receipt in an earlier VAT quarter than the VAT of its invoice: VAT on a prepayment is due when it is received (B284, O33).

async function tenant(name: string) {
  const t = await createTenant(name);
  await completeSeller(t.ctx);
  return { ...t, customer: (await dutchCustomer(t.ctx)).id };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

/** Imports one transaction and matches it to these invoices. */
async function pay(t: Tenant, date: string, amountCents: number, ...invoices: { id: string }[]) {
  await importBankFile(t.ctx, { filename: 'ing.csv', bytes: ingCsv('NL13TEST0123456789', [{ date, amountCents, name: 'Klant BV' }]) });
  const [tx] = (await listBankTransactions(t.ctx, { status: 'unprocessed' })).items;
  return bookBankTransaction(t.ctx, { id: tx!.id, booking: { type: 'match', items: invoices.map(({ id }) => ({ kind: 'sales_invoice' as const, id })) } });
}

describe('a payment in an earlier quarter than the VAT of its invoice (B284)', () => {
  it('gets a warning with both quarters, and is booked as before', async () => {
    const t = await tenant('Vooruitbetaling');
    const inv = await finalInvoice(t.ctx, t.customer, { invoiceDate: '2026-04-02' });
    const booked = await pay(t, '2026-03-28', 12100, inv);
    expect(booked).toMatchObject({ status: 'processed', warnings: [{ code: 'payment_before_invoice', message: expect.stringContaining(`Deze betaling is van 28-03-2026, in het eerste kwartaal van 2026. De btw van factuur ${inv.number} staat in het tweede kwartaal van 2026.`) }] });
    const entry = await getJournalEntry(t.ctx, booked.journalEntryId!);
    expect(entry).toMatchObject({ date: '2026-03-28', vatDate: '2026-03-28' });
    expect(entry.lines.map((l) => [l.ledgerAccountId, l.amountCents])).toEqual([[await accountId(t.administrationId, '1000'), 12100], [await accountId(t.administrationId, '1100'), -12100]]);
  });

  it('names each invoice with VAT, and not one without', async () => {
    const t = await tenant('Vooruitbetaling op meer facturen');
    const german = (await germanCustomer(t.ctx)).id;
    const [a, b, none] = [await finalInvoice(t.ctx, t.customer, { invoiceDate: '2026-04-02' }), await finalInvoice(t.ctx, t.customer, { invoiceDate: '2026-04-03' }), await finalInvoice(t.ctx, german, { code: 'VEUD', invoiceDate: '2026-04-04' })];
    const { warnings } = await pay(t, '2026-03-28', 34200, a, b, none);
    expect(warnings.map((w) => [w.code, /factuur (\S+) /.exec(w.message)![1]])).toEqual([['payment_before_invoice', a.number], ['payment_before_invoice', b.number]]);
  });

  it('looks at the quarter of the VAT, not at the invoice date: a late invoice has its VAT earlier (B232, B250)', async () => {
    const t = await tenant('Te late factuur vooruit betaald');
    const late = { invoiceDate: '2026-04-10', deliveryDate: '2026-02-20' };
    expect((await pay(t, '2026-03-28', 12100, await finalInvoice(t.ctx, t.customer, late))).warnings).toEqual([]);
    const d = await draft(t.ctx, t.customer, late);
    await closeVatQuarter(t.ctx, { year: 2026, quarter: 1 });
    const correction = await finalizeSalesInvoice(t.ctx, { id: d.id, vatCorrection: true });
    expect((await pay(t, '2026-03-29', 12100, correction)).warnings).toEqual([]);
  });

  it('says nothing in the same or a later quarter, for a credit note, or without VAT returns', async () => {
    const t = await tenant('Gewone betaling');
    const make = () => finalInvoice(t.ctx, t.customer, { invoiceDate: '2026-04-20' });
    expect((await pay(t, '2026-04-02', 12100, await make())).warnings).toEqual([]);
    expect((await pay(t, '2026-07-02', 12100, await make())).warnings).toEqual([]);
    // The invoice is settled by its credit note; the other one is paid together with that credit note.
    const [credited, other] = [await finalInvoice(t.ctx, t.customer, { invoiceDate: '2026-04-20', amountCents: 20000 }), await finalInvoice(t.ctx, t.customer, { invoiceDate: '2026-03-20' })];
    expect((await pay(t, '2026-04-21', 24200, credited)).warnings).toEqual([]);
    const note = await createCreditNoteDraft(t.ctx, { invoiceId: credited.id, invoiceDate: '2026-04-22' });
    await finalizeSalesInvoice(t.ctx, { id: note.id });
    expect((await pay(t, '2026-03-28', -12100, { id: note.id }, other)).warnings.map((w) => w.code)).not.toContain('payment_before_invoice');

    const without = await tenant('Zonder aangifte betaald');
    await updateAdministration(without.ctx, { vatPeriod: 'none' });
    const inv = await finalInvoice(without.ctx, without.customer, { code: 'VGEEN', invoiceDate: '2026-04-20' });
    expect((await pay(without, '2026-03-28', 10000, inv)).warnings).toEqual([]);
  });
});
