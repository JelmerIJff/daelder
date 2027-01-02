import '../helpers/storage';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bookBankTransaction, importBankFile } from '../../src/services/bank';
import { type VatQuarter, setOwnVatHandled } from '../../src/services/closing';
import { type Ctx } from '../../src/services/context';
import { updatePurchaseDocumentDraft, uploadPurchaseDocument } from '../../src/services/purchases';
import { type DashboardView, type PeriodStatusWithWarnings, type VatReportView } from '../../src/services/reports';
import { ingCsv } from '../helpers/bank';
import { accountId, createTenant, vatCodeId } from '../helpers/db';
import { insertEarly } from '../helpers/early-entry';
import { startAppServer } from '../helpers/http-server';
import { importAuditfile } from '../helpers/ledger-import';
import { miniXaf } from '../helpers/mini-xaf';
import { closeSplitQuarter } from '../helpers/prior-figures';
import { answer, extractorAnswers, pdfBytes } from '../helpers/purchases';
import { completeSeller, dutchCustomer, finalInvoice } from '../helpers/sales';
import { signAccessToken } from '../helpers/tokens';
import { callTool } from '../helpers/without-vat';

// What the MCP tools say about the quarters of an auditfile from 15 February up to and including 30 November 2025, and about a booking
// before its first day.

let server: Awaited<ReturnType<typeof startAppServer>>;
let client: Client;
let ctx: Ctx;
beforeAll(async () => {
  server = await startAppServer();
  ({ ctx } = await createTenant('MCP geïmporteerde periode'));
  await importBankFile(ctx, { filename: 'bank.csv', bytes: ingCsv('NL69TEST0000000095', [{ date: '2025-11-20', amountCents: -1000, name: 'In de import' }, { date: '2025-12-20', amountCents: 500, name: 'Erna' }]) });
  await importAuditfile(ctx, miniXaf({ startDate: '2025-02-15', endDate: '2025-11-30', opening: [['1300', 50000], ['0500', -50000]], vat: true, txs: [{ date: '2025-10-10', lines: [['1300', 12100, 'A'], ['8000', -10000, undefined, 'BTW1'], ['1500', -2100]] }, { date: '2025-10-11', lines: [['1300', 30000, 'A'], ['8000', -30000, undefined, 'BTW2']] }] }), 'mcp.xaf');
  await completeSeller(ctx);
  await finalInvoice(ctx, (await dutchCustomer(ctx)).id, { invoiceDate: '2025-12-10' });
  const token = await signAccessToken({ userId: ctx.userId, administrationId: ctx.administrationId, scope: 'read write' });
  client = new Client({ name: 'daelder-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
});
afterAll(async () => {
  await client?.close();
  await server?.close();
});

const quarter = (q: number) => callTool<VatQuarter>(client, 'get_vat_quarter', { year: 2025, quarter: q });
const status = () => callTool<PeriodStatusWithWarnings>(client, 'get_period_status', { year: 2025 });

it('list_bank_transactions keeps a transaction from before the start apart (B271)', async () => {
  const list = async (s?: string) => (await callTool<{ items: { id: string; bookingDate: string; status: string }[] }>(client, 'list_bank_transactions', s ? { status: s } : {})).items;
  expect((await list()).map((t) => [t.bookingDate, t.status])).toEqual([['2025-12-20', 'unprocessed'], ['2025-11-20', 'before_start']]);
  const [open] = await list('unprocessed');
  expect(open).toMatchObject({ bookingDate: '2025-12-20' });
  expect(await list('processed')).toEqual([]);
  const early = await list('before_start');
  expect(early).toMatchObject([{ bookingDate: '2025-11-20' }]);
  expect(await callTool(client, 'get_dashboard', { date: '2025-12-20' })).toMatchObject({ bank: { unprocessedCount: 1 } });
  const refused = await client.callTool({ name: 'book_bank_transaction', arguments: { id: early[0]!.id, booking: { type: 'private' }, idempotency_key: 'voor-de-start' } });
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused.content)).toContain('validation: Deze transactie is van voor 01-12-2025. Ze zit al in je vorige pakket of in je beginbalans.');
  // The quarter below is closed with nothing left to process.
  await bookBankTransaction(ctx, { id: open!.id, booking: { type: 'private' } });
});

it('list_journal_entries has what the previous package called an entry, and finds it by that number (B288)', async () => {
  const found = await callTool<{ items: unknown[] }>(client, 'list_journal_entries', { search: '2', source_type: 'ledger_import' });
  expect(found.items).toMatchObject([{ date: '2025-10-11', previousJournalId: 'M', previousJournalDescription: 'Memo', previousTransactionNr: '2', lines: [{ previousDocRef: null }, { previousDocRef: null }] }]);
});

it('a draft with a date in the imported period says that it cannot become final (B267)', async () => {
  const text = (what: string) => `Deze datum ligt in de periode die uit je vorige pakket komt, tot en met 30-11-2025. Met deze datum kan ${what} niet definitief worden. Kies een datum vanaf 01-12-2025.`;
  const warning = (what: string) => ({ warnings: expect.arrayContaining([{ code: 'imported_date', message: text(what) }]) });
  const line = { description: 'Werk', quantity_milli: 1000, unit_price_cents: 10000, vat_code_id: await vatCodeId(ctx.administrationId, 'V21') };
  const invoice = await callTool(client, 'create_sales_invoice_draft', { contact_id: (await dutchCustomer(ctx)).id, invoice_date: '2025-11-12', lines: [line], idempotency_key: 'factuur-in-import' });
  expect(invoice).toMatchObject({ correctsQuarter: null, notices: [text('de factuur')] });
  const lines = await Promise.all([['4900', 100], ['0500', -100]].map(async ([code, cents]) => ({ ledger_account_id: await accountId(ctx.administrationId, String(code)), amount_cents: cents })));
  expect(await callTool(client, 'create_manual_entry_draft', { date: '2025-11-12', description: 'In de import', lines, idempotency_key: 'memoriaal-in-import' })).toMatchObject(warning('de boeking'));
  extractorAnswers(answer({ invoice_date: '2025-11-12', delivery_date: null, due_date: null, invoice_number: 'F-concept' }));
  const bought = await uploadPurchaseDocument(ctx, { filename: 'concept.pdf', bytes: pdfBytes() });
  expect(await callTool(client, 'get_purchase_document', { id: bought.id })).toMatchObject(warning('de bon'));
});

describe('the quarters of an imported period', () => {
  it('an imported quarter has no figures and cannot be closed', async () => {
    expect(await quarter(3)).toMatchObject({ state: 'imported', canClose: false, closed: false, vatReturn: null, blockers: null, outsideReturn: null, ownVatNotDeclared: null });
  });

  it('a partly imported quarter can be closed, with the figures of the auditfile as a proposal', async () => {
    expect(await quarter(4)).toMatchObject({ state: 'open', canClose: true, payableCents: 4200, outsideReturn: { reason: 'imported', through: '2025-11-30', message: expect.stringContaining('Hun cijfers tellen mee in deze aangifte. Vergelijk ze') }, prior: { through: '2025-11-30', proposal: true, source: 'auditfile', totalCents: 2100, rubrics: { '1a': { baseCents: 10000, vatCents: 2100 }, '3b': { baseCents: 30000, vatCents: 0 } }, warning: null } });
  });

  it('the VAT report and the dashboard keep the imported part apart', async () => {
    expect(await callTool<VatReportView>(client, 'get_vat_report', { year: 2025, quarter: 4 })).toMatchObject({
      totalCents: 4200,
      parts: { '1a': { quarter: { vatCents: 2100 }, corrections: { vatCents: 0 }, imported: { vatCents: 2100 }, prior: { vatCents: 2100 } } },
      declared: { totalCents: 4200 },
      prior: [{ year: 2025, quarter: 4, through: '2025-11-30', proposal: true, totalCents: 2100, message: null }],
      imported: { totalCents: 2100, message: 'De dagen van 01-10-2025 tot en met 30-11-2025 tellen mee in de aangifte over kwartaal 4 van 2025.' },
    });
    const icp = (await callTool<VatReportView>(client, 'get_vat_report', { year: 2025, quarter: 4 }));
    const notice = 'Op de ICP-lijst staan ook de regels uit de auditfile. De dagen van 01-10-2025 tot en met 30-11-2025 tellen mee in de aangifte over kwartaal 4 van 2025.';
    expect(icp.icp).toMatchObject({ totalCents: 30000, importedNotice: notice });
    expect(icp.notices).toContainEqual({ code: 'icp_imported', message: notice });
    expect(await callTool<VatReportView>(client, 'get_vat_report', { year: 2026, quarter: 1 })).toMatchObject({ imported: null, icp: { importedNotice: null } });
    const d = await callTool<DashboardView>(client, 'get_dashboard', { date: '2025-12-20' });
    expect(d.vat).toMatchObject({ state: 'open', totalCents: 4200, importedTotalCents: 0, outsideReturn: { through: '2025-11-30' } });
    expect(d.previousQuarterVat).toMatchObject({ quarter: 3, state: 'imported' });
  });

  it('the period status says the same, and which quarter the year waits for', async () => {
    const before = await status();
    expect(before.quarters.map((q) => [q.state, q.vatLocked])).toEqual([['imported', false], ['imported', false], ['imported', false], ['open', false]]);
    expect(before.quartersToClose).toEqual([4]);
    await closeSplitQuarter(ctx, { year: 2025, quarter: 4 });
    const after = await status();
    expect(after.quarters.map((q) => q.state)).toEqual(['imported', 'imported', 'imported', 'closed']);
    expect(after.quartersToClose).toEqual([]);
    // The year can be reopened after it is closed, because 31 December is not in the auditfile (B269).
    expect([before.warnings, after.warnings]).toEqual([[], []]);
    expect(await quarter(4)).toMatchObject({ state: 'closed', canClose: false, payableCents: 4200, outsideReturn: { through: '2025-11-30', message: 'De cijfers tot en met 30-11-2025 komen uit je vorige pakket en zitten in deze aangifte.' }, prior: { proposal: false, source: 'auditfile', totalCents: 2100 } });
  });
});

it('an entry of its own with VAT before the imported period is named at its quarter and its year', async () => {
  await insertEarly(ctx as Parameters<typeof insertEarly>[0], { date: '2025-01-10', lines: [['4900', 100000], ['1400', 21000, 'input'], ['0520', -121000]] });
  const q1 = await quarter(1);
  expect(q1).toMatchObject({ state: 'imported', ownVatNotDeclared: { count: 1, netVatCents: -21000, message: expect.stringContaining('per saldo EUR 210,00 terug') } });
  expect((await status()).warnings).toEqual([`Kwartaal 1: ${q1.ownVatNotDeclared!.message}`]);
  // The user deals with it in the app; there is no tool for it. The tools say that it was done (B266).
  await setOwnVatHandled(ctx, { periodStart: '2025-01-01', handled: true, note: 'Suppletie gedaan' });
  expect((await quarter(1)).ownVatNotDeclared).toMatchObject({ count: 1, handled: { note: 'Suppletie gedaan' }, message: expect.stringMatching(/ Afgehandeld op .*Notitie: Suppletie gedaan$/) });
  expect((await status()).warnings).toEqual([]);
});

describe('book_purchase_document', () => {
  it('refuses a date before the imported period or in it, and takes one after it', async () => {
    const upload = async (date: string) => {
      extractorAnswers(answer({ invoice_date: date, delivery_date: null, due_date: null, invoice_number: `F-${date}` }));
      const d = await uploadPurchaseDocument(ctx, { filename: `${date}.pdf`, bytes: pdfBytes() });
      return (await updatePurchaseDocumentDraft(ctx, { id: d.id, newSupplier: { companyName: `Leverancier ${date}` } })).id;
    };
    const book = async (date: string) => client.callTool({ name: 'book_purchase_document', arguments: { id: await upload(date), idempotency_key: `boek-${date}` } });
    const refused = await book('2024-12-31');
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain('validation: Deze datum ligt voor de geïmporteerde periode. Wat daarvoor is gebeurd, zit al in de beginbalans van de auditfile.');
    // Its quarter is closed here by now, and still nothing is asked about a correction.
    const inside = await book('2025-11-12');
    expect(inside.isError).toBe(true);
    expect(JSON.stringify(inside.content)).toContain('validation: Geïmporteerde historie is alleen-lezen; corrigeer met een memoriaalboeking in een open periode.');
    expect(JSON.stringify(inside)).not.toContain('vatCorrection');
    expect((await book('2026-01-05')).isError).toBeFalsy();
  });
});
