import '../helpers/storage';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { updateAdministration } from '../../src/services/administration';
import { type Ctx } from '../../src/services/context';
import { closeVatQuarter } from '../../src/services/closing';
import { finalizeSalesInvoice } from '../../src/services/sales-invoices';
import { createTenant, vatCodeId } from '../helpers/db';
import { startAppServer } from '../helpers/http-server';
import { completeSeller, dutchCustomer } from '../helpers/sales';
import { signAccessToken } from '../helpers/tokens';
import { callTool } from '../helpers/without-vat';

// B270: what an MCP client reads about an administration that files no VAT return any more from 1 October 2026.
// Setting that day is a setting, so there is no tool for it.

const FROM = '2026-10-01';

let server: Awaited<ReturnType<typeof startAppServer>>;
let client: Client;
let ctx: Ctx;
/** With returns per quarter and without such a day. */
let other: Client;

async function connect(name: string, from: string | null): Promise<{ client: Client; ctx: Ctx }> {
  const t = await createTenant(name);
  await completeSeller(t.ctx, name);
  await updateAdministration(t.ctx, { bookkeepingStartDate: '2026-01-01' });
  for (const quarter of [1, 2]) await closeVatQuarter(t.ctx, { year: 2026, quarter, filedOn: '2026-07-20' });
  if (from) await updateAdministration(t.ctx, { vatExemptFrom: from });
  const token = await signAccessToken({ userId: t.userId, administrationId: t.administrationId, scope: 'read write' });
  const c = new Client({ name: 'daelder-test', version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return { client: c, ctx: t.ctx };
}

beforeAll(async () => {
  server = await startAppServer();
  ({ client, ctx } = await connect('Geen aangifte MCP', FROM));
  ({ client: other } = await connect('Wel aangifte MCP', null));
}, 120_000);
afterAll(async () => {
  await client?.close();
  await other?.close();
  await server?.close();
});

const states = async (c: Client, year: number) => (await callTool<{ quarters: { state: string }[] }>(c, 'get_period_status', { year })).quarters.map((q) => q.state);

describe('an administration without a VAT return from a day on', () => {
  it('shows the day with the settings', async () => {
    expect(await callTool(client, 'get_administration')).toMatchObject({ vatPeriod: 'quarter', vatExemptFrom: FROM });
    expect(await callTool(other, 'get_administration')).toMatchObject({ vatPeriod: 'quarter', vatExemptFrom: null });
  });

  it('has no return to close from that day on', async () => {
    expect(await states(client, 2026)).toEqual(['closed', 'closed', 'open', 'no_return']);
    expect(await states(other, 2026)).toEqual(['closed', 'closed', 'open', 'open']);
    expect(await callTool(client, 'get_period_status', { year: 2026 })).toMatchObject({ quartersToClose: [3] });
  });

  it('says so for one quarter, without an amount', async () => {
    expect(await callTool(client, 'get_vat_quarter', { year: 2026, quarter: 4 })).toMatchObject({ state: 'no_return', canClose: false, payableCents: null, blockers: null });
    expect(await callTool(client, 'get_vat_quarter', { year: 2026, quarter: 3 })).toMatchObject({ state: 'open', payableCents: 0 });
  });

  it('says so on the dashboard', async () => {
    expect(await callTool(client, 'get_dashboard', { date: '2026-11-15' })).toMatchObject({ vat: { quarter: 4, state: 'no_return' }, previousQuarterVat: { quarter: 3, state: 'open' } });
  });

  it('says so with the VAT report', async () => {
    const notice = { code: 'no_vat_return', message: 'Vanaf 01-10-2026 doe je geen btw-aangifte meer.' };
    expect((await callTool<{ notices: unknown[] }>(client, 'get_vat_report', { year: 2026, quarter: 4 })).notices).toContainEqual(notice);
    expect((await callTool<{ notices: unknown[] }>(client, 'get_vat_report', { year: 2026, quarter: 3 })).notices).not.toContainEqual(notice);
    expect((await callTool<{ notices: unknown[] }>(other, 'get_vat_report', { year: 2026, quarter: 4 })).notices).not.toContainEqual(notice);
  });

  it('says on a draft why an invoice for a supply of before the day cannot become final, and credits an invoice with VAT without it', async () => {
    const customer = await dutchCustomer(ctx);
    const V21 = await vatCodeId(ctx.administrationId, 'V21');
    type Draft = { id: string; totalCents: number; vatCents: number; notices: string[]; lines: { vatCode: string; unitPriceCents: number }[] };
    const draft = (number: string, dates: Record<string, string>) =>
      callTool<Draft>(client, 'create_sales_invoice_draft', { contact_id: customer.id, ...dates, lines: [{ description: 'Advies', unit_price_cents: 10000, vat_code_id: V21 }], idempotency_key: `geen-aangifte-${number}` });
    const late = await draft('1', { invoice_date: '2026-10-15', delivery_date: '2026-09-20' });
    expect(late.notices).toEqual([expect.stringMatching(/^De leverdatum ligt voor 01-10-2026, .* dus hier hoort btw op\./)]);

    const invoice = await draft('2', { invoice_date: '2026-09-15' });
    expect(invoice).toMatchObject({ vatCents: 2100, totalCents: 12100 });
    await finalizeSalesInvoice(ctx, { id: invoice.id });
    const credit = await callTool<Draft>(client, 'create_credit_note_draft', { invoice_id: invoice.id, invoice_date: '2026-10-15', idempotency_key: 'geen-aangifte-3' });
    expect(credit).toMatchObject({ vatCents: 0, totalCents: 12100, lines: [{ vatCode: 'VGEEN' }] });
    expect(credit.notices).toContainEqual(expect.stringMatching(/^Deze creditfactuur heeft geen btw, omdat je vanaf 01-10-2026 geen btw-aangifte meer doet\./));
  });
});
