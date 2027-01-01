import '../helpers/storage';
import { describe, expect, it, vi } from 'vitest';
import { KOR_INVOICE_NOTE } from '../../src/core/kor';
import { completeOnboarding, getAdministration, needsOnboarding, updateAdministration } from '../../src/services/administration';
import { listAuditLog } from '../../src/services/audit-log';
import { confirmLedgerImport, previewLedgerImport, uploadLedgerFile } from '../../src/services/ledger-import';
import { createManualEntryDraft, postManualEntry } from '../../src/services/manual-entries';
import { getPeriodStatus } from '../../src/services/reports';
import { createCreditNoteDraft, createSalesInvoiceDraft, finalizeSalesInvoice, getSalesInvoicePdf } from '../../src/services/sales-invoices';
import { VAT_PERIOD_FIXED } from '../../src/services/vat-period';
import { accountId, asOwner, createTenant, vatCodeId } from '../helpers/db';
import { XAF_40, suggestedMapping } from '../helpers/ledger-import';
import { completeSeller, dutchCustomer } from '../helpers/sales';

// B273: the small businesses scheme (KOR) as an answer on the first setup. B274: the sentence about it on invoices.

/** What was rendered, in the place of Chromium. */
const renderer = vi.hoisted(() => ({ html: [] as string[] }));
vi.mock('@/lib/pdf/render', () => ({
  renderPdf: async (html: string) => {
    renderer.html.push(html);
    return new Uint8Array([1]);
  },
}));

type Tenant = Awaited<ReturnType<typeof createTenant>>;
type Input = Parameters<typeof completeOnboarding>[1];

const START = '2026-01-01';
const setup = (t: Tenant, input: Partial<Input>) => completeOnboarding(t.ctx, { legalForm: 'sole_proprietorship', bookkeepingStartDate: START, ...input });
const refused = (p: Promise<unknown>, message: string | RegExp) => expect(p).rejects.toMatchObject({ code: 'validation', message: typeof message === 'string' ? message : expect.stringMatching(message) });
const states = async (t: Tenant, year: number) => (await getPeriodStatus(t.ctx, { year })).quarters.map((q) => q.state);
const summaryOf = async (t: Tenant) =>
  (await asOwner<{ summary: Record<string, unknown> }>(`select summary from audit_log where administration_id = $1 and action = 'administration.onboard'`, [t.administrationId])).rows[0]!.summary;

async function book(t: Tenant, date: string) {
  const lines = [{ ledgerAccountId: await accountId(t.administrationId, '4200'), amountCents: 100 }, { ledgerAccountId: await accountId(t.administrationId, '0510'), amountCents: -100 }];
  return postManualEntry(t.ctx, { id: (await createManualEntryDraft(t.ctx, { date, description: 'Boeking', lines })).id });
}

describe('the scheme from the start of the books', () => {
  it('files no returns and turns on the exemption on invoices', async () => {
    const t = await createTenant('KOR vanaf de start');
    expect(await setup(t, { korFrom: null })).toMatchObject({ vatPeriod: 'none', vatExemptFrom: null, korNoteOnInvoice: true, invoiceFooter: null, bookkeepingStartDate: START });
    expect(await needsOnboarding(t.ctx)).toBe(false);
    expect(await summaryOf(t)).toMatchObject({ korFrom: null });

    await completeSeller(t.ctx, 'KOR vanaf de start');
    const contact = await dutchCustomer(t.ctx);
    const draft = await createSalesInvoiceDraft(t.ctx, { contactId: contact.id, invoiceDate: '2026-02-01', lines: [{ description: 'Advies', unitPriceCents: 50000 }] });
    expect(await finalizeSalesInvoice(t.ctx, { id: draft.id })).toMatchObject({ vatCents: 0, totalCents: 50000 });
  });

  it('is the same for a day on or before the start, of the input or stored', async () => {
    const t = await createTenant('KOR op de start');
    expect(await setup(t, { korFrom: START })).toMatchObject({ vatPeriod: 'none', vatExemptFrom: null, korNoteOnInvoice: true, invoiceFooter: null });
    const stored = await createTenant('KOR voor de start');
    await updateAdministration(stored.ctx, { bookkeepingStartDate: START });
    expect(await completeOnboarding(stored.ctx, { legalForm: 'sole_proprietorship', korFrom: '2025-10-01' })).toMatchObject({ vatPeriod: 'none', vatExemptFrom: null, bookkeepingStartDate: START });
  });

  it('leaves the footer of the user as it is', async () => {
    const t = await createTenant('KOR met voettekst');
    await updateAdministration(t.ctx, { invoiceFooter: 'Bedankt.' });
    expect(await setup(t, { korFrom: null })).toMatchObject({ korNoteOnInvoice: true, invoiceFooter: 'Bedankt.' });
  });
});

describe('the scheme from a later day', () => {
  it('files returns until that day and turns on the exemption on invoices', async () => {
    const t = await createTenant('KOR later');
    await updateAdministration(t.ctx, { invoiceFooter: 'Bedankt.' });
    expect(await setup(t, { korFrom: '2026-07-01' })).toMatchObject({ vatPeriod: 'quarter', vatExemptFrom: '2026-07-01', korNoteOnInvoice: true, invoiceFooter: 'Bedankt.' });
    expect(await states(t, 2026)).toEqual(['open', 'open', 'no_return', 'no_return']);
    expect(await summaryOf(t)).toMatchObject({ korFrom: '2026-07-01' });
  });

  it('works for an administration that had no returns', async () => {
    const t = await createTenant('KOR later na geen');
    await updateAdministration(t.ctx, { vatPeriod: 'none' });
    expect(await setup(t, { korFrom: '2026-07-01' })).toMatchObject({ vatPeriod: 'quarter', vatExemptFrom: '2026-07-01', korNoteOnInvoice: true, invoiceFooter: null });
  });

  it('is the first day of a quarter', async () => {
    const t = await createTenant('KOR halverwege');
    await refused(setup(t, { korFrom: '2026-07-02' }), /eerste dag van een kwartaal/);
    expect(await getAdministration(t.ctx)).toMatchObject({ vatExemptFrom: null });
    expect(await needsOnboarding(t.ctx)).toBe(true);
  });
});

describe('the sentence about the exemption on an invoice (B274)', () => {
  const LINE = { description: 'Advies', unitPriceCents: 50000 };
  /** What the invoice keeps: `korNote` in the VAT snapshot, and the footer as the user wrote it. */
  const kept = async (id: string) =>
    (await asOwner<{ note: string | null; footer: string | null }>(`select vat_snapshot->>'korNote' as note, seller_snapshot->>'invoiceFooter' as footer from sales_invoices where id = $1`, [id])).rows[0]!;
  /** A draft, as the setup left the administration; `vatCode` only for an invoice with VAT. */
  const draftOn = async (t: Tenant, invoiceDate: string, vatCode?: string) =>
    createSalesInvoiceDraft(t.ctx, { contactId: (await dutchCustomer(t.ctx)).id, invoiceDate, lines: [{ ...LINE, ...(vatCode ? { vatCodeId: await vatCodeId(t.administrationId, vatCode) } : {}) }] });
  const finalOn = async (...args: Parameters<typeof draftOn>) => finalizeSalesInvoice(args[0].ctx, { id: (await draftOn(...args)).id });
  /** What the preview of a draft prints, without Chromium. */
  const preview = async (t: Tenant, id: string) => {
    renderer.html = [];
    expect((await getSalesInvoicePdf(t.ctx, id)).documentId).toBeNull();
    expect(renderer.html).toHaveLength(1);
    return renderer.html[0]!;
  };

  it('is on an invoice from the day, and not on one with VAT before it', async () => {
    const t = await createTenant('KOR zin per factuur');
    await updateAdministration(t.ctx, { invoiceFooter: 'Bedankt.' });
    await setup(t, { korFrom: '2026-07-01' });
    await completeSeller(t.ctx, 'KOR zin per factuur');
    const before = await finalOn(t, '2026-05-01', 'V21');
    expect(before).toMatchObject({ vatCents: 10500, totalCents: 60500 });
    expect(await kept(before.id)).toEqual({ note: null, footer: 'Bedankt.' });
    const after = await finalOn(t, '2026-08-01');
    expect(after).toMatchObject({ vatCents: 0, totalCents: 50000 });
    expect(await kept(after.id)).toEqual({ note: 'true', footer: 'Bedankt.' });
  });

  it('is on an invoice and a credit note of an administration without returns', async () => {
    const t = await createTenant('KOR zin zonder aangifte');
    await setup(t, { korFrom: null });
    await completeSeller(t.ctx, 'KOR zin zonder aangifte');
    const invoice = await finalOn(t, '2026-02-01');
    expect(await kept(invoice.id)).toEqual({ note: 'true', footer: null });
    const credit = await createCreditNoteDraft(t.ctx, { invoiceId: invoice.id, invoiceDate: '2026-02-02' });
    expect(await kept((await finalizeSalesInvoice(t.ctx, { id: credit.id })).id)).toEqual({ note: 'true', footer: null });
  });

  it('is not on a credit note from the day for an invoice with VAT of before it', async () => {
    const t = await createTenant('KOR zin credit');
    await setup(t, { korFrom: '2026-07-01' });
    await completeSeller(t.ctx, 'KOR zin credit');
    const withVat = await finalOn(t, '2026-05-01', 'V21');
    const draft = await createCreditNoteDraft(t.ctx, { invoiceId: withVat.id, invoiceDate: '2026-08-01' });
    expect(await preview(t, draft.id)).not.toContain(KOR_INVOICE_NOTE);
    const credit = await finalizeSalesInvoice(t.ctx, { id: draft.id });
    expect(credit).toMatchObject({ vatCents: 0 });
    expect(await kept(credit.id)).toEqual({ note: null, footer: null });
    // The credit note of an invoice without VAT does say it.
    const without = await finalOn(t, '2026-08-01');
    const second = await createCreditNoteDraft(t.ctx, { invoiceId: without.id, invoiceDate: '2026-08-02' });
    expect(await preview(t, second.id)).toContain(KOR_INVOICE_NOTE);
    expect(await kept((await finalizeSalesInvoice(t.ctx, { id: second.id })).id)).toEqual({ note: 'true', footer: null });
  });

  it('is not on an invoice with VAT when the administration files returns after all', async () => {
    const t = await createTenant('KOR toch niet');
    await setup(t, { korFrom: null });
    expect(await updateAdministration(t.ctx, { vatPeriod: 'quarter' })).toMatchObject({ korNoteOnInvoice: true });
    await completeSeller(t.ctx, 'KOR toch niet');
    const final = await finalOn(t, '2026-02-01', 'V21');
    expect(final).toMatchObject({ vatCents: 10500 });
    expect(await kept(final.id)).toEqual({ note: null, footer: null });
  });

  it('is not on an invoice without VAT once the setting is off, and stays on the ones that are final', async () => {
    const t = await createTenant('KOR zin uit');
    await setup(t, { korFrom: null });
    await completeSeller(t.ctx, 'KOR zin uit');
    const before = await finalOn(t, '2026-02-01');
    expect(await updateAdministration(t.ctx, { korNoteOnInvoice: false })).toMatchObject({ korNoteOnInvoice: false, vatPeriod: 'none' });
    expect((await listAuditLog(t.ctx, { limit: 1 })).items[0]!.changes[0]!.fields).toEqual([{ column: 'kor_note_on_invoice', name: 'KOR-vermelding op facturen', oldValue: 'ja', newValue: 'nee' }]);
    const after = await finalOn(t, '2026-02-02');
    expect(after).toMatchObject({ vatCents: 0 });
    expect(await kept(after.id)).toEqual({ note: null, footer: null });
    expect(await kept(before.id)).toEqual({ note: 'true', footer: null });
  });

  it('follows the setting in the preview of a draft, and is not in that of a draft with VAT', async () => {
    const t = await createTenant('KOR zin voorbeeld');
    await setup(t, { korFrom: '2026-07-01' });
    await completeSeller(t.ctx, 'KOR zin voorbeeld');
    const [withVat, without] = [await draftOn(t, '2026-05-01', 'V21'), await draftOn(t, '2026-08-01')];
    expect(await preview(t, without.id)).toContain(KOR_INVOICE_NOTE);
    expect(await preview(t, withVat.id)).not.toContain(KOR_INVOICE_NOTE);
    await updateAdministration(t.ctx, { korNoteOnInvoice: false });
    expect(await preview(t, without.id)).not.toContain(KOR_INVOICE_NOTE);
  });
});

describe('the choice on the first setup', () => {
  it('leaves the sentence off invoices without the scheme', async () => {
    for (const vatPeriod of ['quarter', 'none'] as const) {
      expect(await setup(await createTenant(`Geen KOR ${vatPeriod}`), { vatPeriod })).toMatchObject({ vatPeriod, korNoteOnInvoice: false, invoiceFooter: null });
    }
  });

  it('does not take the scheme and a period together', async () => {
    const t = await createTenant('KOR en periode');
    for (const korFrom of [null, '2026-07-01']) await refused(setup(t, { korFrom, vatPeriod: 'quarter' }), /kleineondernemersregeling/);
    expect(await needsOnboarding(t.ctx)).toBe(true);
  });

  it('is fixed after a booking', async () => {
    const t = await createTenant('KOR na boeking');
    // An administration that has its accounts can book before the setup is done.
    await book(t, '2026-02-01');
    await refused(setup(t, { korFrom: null }), VAT_PERIOD_FIXED);
    expect(await getAdministration(t.ctx)).toMatchObject({ vatPeriod: 'quarter', korNoteOnInvoice: false });
  });

  it('clears a stored day without returns, and checks it against a new start date', async () => {
    const t = await createTenant('Dag bij de inrichting');
    await updateAdministration(t.ctx, { vatExemptFrom: '2026-07-01' });
    await refused(setup(t, { vatPeriod: 'quarter', bookkeepingStartDate: '2026-10-01' }), /Je boekhouding begint op 01-10-2026/);
    expect(await setup(t, { vatPeriod: 'none' })).toMatchObject({ vatPeriod: 'none', vatExemptFrom: null, invoiceFooter: null });
    const kept = await createTenant('Dag blijft staan');
    await updateAdministration(kept.ctx, { vatExemptFrom: '2026-07-01' });
    expect(await setup(kept, { vatPeriod: 'quarter' })).toMatchObject({ vatPeriod: 'quarter', vatExemptFrom: '2026-07-01' });
  });
});

describe('an auditfile with VAT of the year before the scheme', () => {
  it('is refused with the way to do it, and goes in once the day is set', async () => {
    const t = await createTenant('KOR na auditfile');
    await setup(t, { korFrom: null });
    const preview = await uploadLedgerFile(t.ctx, { filename: 'a.xaf', bytes: XAF_40 });
    const message =
      "Deze auditfile heeft boekingen met btw, en deze administratie doet geen btw-aangifte. Zo'n jaar kan Daelder hier niet overnemen. Deed je in dat jaar nog btw-aangifte en daarna niet meer, bijvoorbeeld door de KOR? Kies dan bij Instellingen voor btw-aangifte per kwartaal en vul in vanaf welke dag je geen aangifte meer doet. Dat kan zolang er niets is geboekt.";
    expect(preview.blockers).toEqual([message]);
    await refused(confirmLedgerImport(t.ctx, { documentId: preview.documentId, ...suggestedMapping(preview) }), message);

    await updateAdministration(t.ctx, { vatPeriod: 'quarter', vatExemptFrom: START });
    const again = await previewLedgerImport(t.ctx, { documentId: preview.documentId });
    expect(again.blockers).toEqual([]);
    expect(await confirmLedgerImport(t.ctx, { documentId: preview.documentId, ...suggestedMapping(again) })).toMatchObject({ fiscalYear: 2025 });
    expect(await getAdministration(t.ctx)).toMatchObject({ vatPeriod: 'quarter', vatExemptFrom: START });
    expect(await states(t, 2025)).toEqual(['imported', 'imported', 'imported', 'imported']);
    expect(await states(t, 2026)).toEqual(['no_return', 'no_return', 'no_return', 'no_return']);
    await book(t, '2026-01-15');
  });
});
