import '../helpers/storage';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { updateAdministration } from '../../src/services/administration';
import { closeVatQuarter } from '../../src/services/closing';
import { createTenant } from '../helpers/db';
import { startAppServer } from '../helpers/http-server';
import { completeSeller } from '../helpers/sales';
import { signAccessToken } from '../helpers/tokens';
import { callTool } from '../helpers/without-vat';

// B270: what an MCP client reads about an administration that files no VAT return any more from 1 October 2026.
// Setting that day is a setting, so there is no tool for it.

const FROM = '2026-10-01';

let server: Awaited<ReturnType<typeof startAppServer>>;
let client: Client;
/** With returns per quarter and without such a day. */
let other: Client;

async function connect(name: string, from: string | null): Promise<Client> {
  const t = await createTenant(name);
  await completeSeller(t.ctx, name);
  await updateAdministration(t.ctx, { bookkeepingStartDate: '2026-01-01' });
  for (const quarter of [1, 2]) await closeVatQuarter(t.ctx, { year: 2026, quarter, filedOn: '2026-07-20' });
  if (from) await updateAdministration(t.ctx, { vatExemptFrom: from });
  const token = await signAccessToken({ userId: t.userId, administrationId: t.administrationId, scope: 'read write' });
  const c = new Client({ name: 'daelder-test', version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}

beforeAll(async () => {
  server = await startAppServer();
  client = await connect('Geen aangifte MCP', FROM);
  other = await connect('Wel aangifte MCP', null);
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
});
