import '../helpers/storage';
import { beforeAll, describe, expect, it } from 'vitest';
import { getVatReport } from '../../src/services/reports';
import { createTenant } from '../helpers/db';
import { completeSeller, dutchCustomer, finalInvoice } from '../helpers/sales';

// Review finding 16 (phase 6): a drill-down without component reports base and VAT apart.

let T: Awaited<ReturnType<typeof createTenant>>;

beforeAll(async () => {
  T = await createTenant('Drill-down BV');
  await completeSeller(T.ctx);
  await finalInvoice(T.ctx, (await dutchCustomer(T.ctx)).id, { invoiceDate: '2025-02-10', amountCents: 10000 });
});

describe('VAT drill-down totals', () => {
  it('without a component: baseCents and vatCents equal the rubric, totalReportedCents is their sum', async () => {
    const r = await getVatReport(T.ctx, { year: 2025, quarter: 1, drillDown: { rubric: '1a' } });
    expect(r.rubrics['1a']).toEqual({ baseCents: 10000, vatCents: 2100 });
    expect(r.drillDown).toMatchObject({ component: null, baseCents: 10000, vatCents: 2100, totalReportedCents: 12100 });
  });

  it('with a component: the total is that rubric amount, the other part is 0', async () => {
    const r = await getVatReport(T.ctx, { year: 2025, quarter: 1, drillDown: { rubric: '1a', component: 'vat' } });
    expect(r.drillDown).toMatchObject({ component: 'vat', baseCents: 0, vatCents: 2100, totalReportedCents: 2100 });
  });
});
