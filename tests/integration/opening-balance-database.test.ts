import '../helpers/storage';
import type pg from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { updateAdministration } from '../../src/services/administration';
import { closeFiscalYear, closeVatQuarter } from '../../src/services/closing';
import { uploadLedgerFile } from '../../src/services/ledger-import';
import { today } from '../../src/core/today';
import { accountId, asOwner, createTenant, inAppTransaction } from '../helpers/db';
import { XAF_40, importAuditfile } from '../helpers/ledger-import';
import { startWith, typedInvoice } from '../helpers/opening-balance';

// Migration 0031: what the database itself refuses of a start with an opening balance. Everything as the app role, past
// the services, so a mistake there cannot get wrong books in.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
type Line = { account: string; cents: number; sale?: string; purchase?: string; vat?: boolean };
const ctxOf = (t: Tenant) => ({ userId: t.userId, administrationId: t.administrationId });

let T: Tenant;
let account: Record<string, string>;
let contact: string;
let auditfile: string;
let n = 0;

beforeAll(async () => {
  T = await createTenant('Start in de database');
  account = Object.fromEntries(await Promise.all(['0500', '0510', '1000', '1100', '1500', '1550', '1600', '8000'].map(async (c) => [c, await accountId(T.administrationId, c)])));
  contact = (await asOwner<{ id: string }>(`insert into contacts (administration_id, company_name) values ($1, 'Klant') returning id`, [T.administrationId])).rows[0]!.id;
  auditfile = (await uploadLedgerFile(T.ctx, { filename: 'a.xaf', bytes: XAF_40 })).documentId;
});

interface Start {
  period?: [string, string];
  entryCount?: number;
  document?: string | null;
  format?: string;
}
async function start(c: pg.Client, o: Start = {}): Promise<string> {
  const [from, to] = o.period ?? ['2024-01-01', '2024-12-31'];
  const r = await c.query<{ id: string }>(
    `insert into ledger_imports (administration_id, document_id, format, fiscal_year, period_start, period_end, account_mapping, vat_code_mapping, entry_count, created_via)
     values ($1, $2, $3, 2024, $4, $5, '{}', '{}', $6, 'ui') returning id`,
    [T.administrationId, o.document ?? null, o.format ?? 'opening_balance', from, to, o.entryCount ?? 0],
  );
  return r.rows[0]!.id;
}
async function entry(c: pg.Client, importId: string | null, lines: Line[], o: { date?: string; vatDate?: string; source?: string } = {}): Promise<string> {
  const r = await c.query<{ id: string }>(
    `insert into journal_entries (administration_id, entry_no, date, vat_date, description, source_type, ledger_import_id, created_via) values ($1, $2, $3, $4, 'Beginbalans', $5, $6, 'ui') returning id`,
    [T.administrationId, 1000 + ++n, o.date ?? '2025-01-01', o.vatDate ?? o.date ?? '2025-01-01', o.source ?? 'opening_balance', importId],
  );
  let no = 0;
  for (const l of lines) {
    await c.query(
      `insert into journal_lines (administration_id, entry_id, line_no, ledger_account_id, amount_cents, contact_id, sales_invoice_id, purchase_document_id, vat_rubric, vat_component)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [T.administrationId, r.rows[0]!.id, ++no, account[l.account], l.cents, l.sale || l.purchase ? contact : null, l.sale ?? null, l.purchase ?? null, l.vat ? '1a' : null, l.vat ? 'vat' : null],
    );
  }
  return r.rows[0]!.id;
}
async function sale(c: pg.Client, importId: string, o: { date?: string; total?: number; number?: string } = {}): Promise<string> {
  const total = o.total ?? 12100;
  const r = await c.query<{ id: string }>(
    `insert into sales_invoices (administration_id, kind, status, number, contact_id, invoice_date, due_date, subtotal_cents, vat_cents, total_cents, seller_snapshot, buyer_snapshot, vat_snapshot, is_imported, ledger_import_id, finalized_at)
     values ($1, 'invoice', 'final', $2, $3, $4, $4, $5, 0, $5, '{}', '{}', '{}', true, $6, now()) returning id`,
    [T.administrationId, o.number ?? `DB-${++n}`, contact, o.date ?? '2024-12-02', total, importId],
  );
  return r.rows[0]!.id;
}
async function bill(c: pg.Client, importId: string, total = 5000): Promise<string> {
  const r = await c.query<{ id: string }>(
    `insert into purchase_documents (administration_id, status, contact_id, invoice_number, invoice_date, due_date, currency, subtotal_cents, vat_cents, total_cents, is_imported, ledger_import_id, booked_at)
     values ($1, 'booked', $2, $3, '2024-12-02', '2024-12-02', 'EUR', $4, 0, $4, true, $5, now()) returning id`,
    [T.administrationId, contact, `I-${++n}`, total, importId],
  );
  return r.rows[0]!.id;
}
const attempt = (fn: (c: pg.Client) => Promise<void>) => inAppTransaction(ctxOf(T), fn);
const BALANCE: Line[] = [{ account: '1000', cents: 10000 }, { account: '0500', cents: -10000 }];

describe('a start that is not right does not commit', () => {
  it.each<[string, RegExp, (c: pg.Client) => Promise<void>]>([
    ['no entry', /has 0 entries, expected 1/, async (c) => void (await start(c))],
    ['two entries', /2 opening entries, expected 0 and at most 1/, async (c) => {
      const id = await start(c);
      await entry(c, id, BALANCE);
      await entry(c, id, BALANCE);
    }],
    ['an auditfile as its document', /ledger_imports_source_check/, async (c) => void (await start(c, { document: auditfile }))],
    ['an auditfile format without a document', /needs a document of kind ledger_file/, async (c) => void (await start(c, { format: 'xaf_4_0' }))],
    ['part of a year', /ledger_imports_source_check/, async (c) => void (await start(c, { period: ['2024-01-01', '2024-06-30'] }))],
    ['entries counted as history', /ledger_imports_source_check/, async (c) => void (await start(c, { entryCount: 1 }))],
    ['another day', /only created by that import, inside its period/, async (c) => void (await entry(c, await start(c), BALANCE, { date: '2025-01-02' }))],
    ['inside the year before', /only created by that import, inside its period/, async (c) => void (await entry(c, await start(c), BALANCE, { date: '2024-12-31' }))],
    ['a VAT date in another period', /only created by that import, inside its period/, async (c) => void (await entry(c, await start(c), BALANCE, { vatDate: '2025-04-01' }))],
    ['an ordinary booking as part of the start', /only created by that import, inside its period/, async (c) => void (await entry(c, await start(c), BALANCE, { source: 'ledger_import' }))],
    ['revenue', /lines that do not belong on it/, async (c) => void (await entry(c, await start(c), [{ account: '1000', cents: 10000 }, { account: '8000', cents: -10000 }]))],
    ['an account that closes at year end', /lines that do not belong on it/, async (c) => void (await entry(c, await start(c), [{ account: '1000', cents: 10000 }, { account: '0510', cents: -10000 }]))],
    ['VAT to pay, which would get in the first return', /lines that do not belong on it/, async (c) => void (await entry(c, await start(c), [{ account: '1000', cents: 10000 }, { account: '1500', cents: -10000 }]))],
    ['a VAT rubric', /vat|lines that do not belong on it/i, async (c) => void (await entry(c, await start(c), [{ account: '1000', cents: 10000 }, { account: '1550', cents: -10000, vat: true }]))],
    ['a sum that is not 0', /balance|sum/i, async (c) => void (await entry(c, await start(c), [{ account: '1000', cents: 10000 }, { account: '0500', cents: -9999 }]))],
    ['an invoice that is not in the entry', /not in the journal|open|documents/i, async (c) => {
      const id = await start(c);
      await sale(c, id);
      await entry(c, id, BALANCE);
    }],
    ['more open than the total', /documents whose open amount or date is wrong/, async (c) => {
      const id = await start(c);
      const s = await sale(c, id);
      await entry(c, id, [{ account: '1100', cents: 12101, sale: s }, { account: '0500', cents: -12101 }]);
    }],
    ['an invoice the wrong way round', /documents whose open amount or date is wrong/, async (c) => {
      const id = await start(c);
      const s = await sale(c, id);
      await entry(c, id, [{ account: '1100', cents: -100, sale: s }, { account: '0500', cents: 100 }]);
    }],
    ['an invoice of after the start', /documents whose open amount or date is wrong/, async (c) => {
      const id = await start(c);
      const s = await sale(c, id, { date: '2025-01-01' });
      await entry(c, id, [{ account: '1100', cents: 100, sale: s }, { account: '0500', cents: -100 }]);
    }],
    ['a sales invoice partly on creditors', /lines for a document that is not its open item/, async (c) => {
      const id = await start(c);
      const s = await sale(c, id);
      await entry(c, id, [{ account: '1100', cents: 200, sale: s }, { account: '1600', cents: -100, sale: s }, { account: '0500', cents: -100 }]);
    }],
    ['a purchase partly on debtors', /lines for a document that is not its open item/, async (c) => {
      const id = await start(c);
      const b = await bill(c, id);
      await entry(c, id, [{ account: '1600', cents: -200, purchase: b }, { account: '1100', cents: 100, purchase: b }, { account: '0500', cents: 100 }]);
    }],
    ['two starts at once', /already has a ledger import/, async (c) => {
      await entry(c, await start(c), BALANCE);
      await start(c);
    }],
  ])('%s', async (_name, message, fn) => {
    expect((await attempt(fn))?.message).toMatch(message);
    expect((await asOwner('select 1 from ledger_imports where administration_id = $1', [T.administrationId])).rowCount).toBe(0);
  });

  it('an administration with an earlier booking', async () => {
    const err = await attempt(async (c) => {
      await entry(c, null, BALANCE, { date: '2024-12-31', source: 'manual' });
      await start(c);
    });
    expect(err?.message).toMatch(/journal entries on or before 2024-12-31|manual/);
  });
});

describe('a start on a day that cannot take it', () => {
  // The same statements in every year, so that only the year is wrong.
  const startIn = (t: Tenant, year: number) => inAppTransaction(ctxOf(t), async (c) => {
    const li = await c.query<{ id: string }>(
      `insert into ledger_imports (administration_id, document_id, format, fiscal_year, period_start, period_end, account_mapping, vat_code_mapping, entry_count, created_via)
       values ($1, null, 'opening_balance', $2, make_date($2, 1, 1), make_date($2, 12, 31), '{}', '{}', 0, 'ui') returning id`, [t.administrationId, year - 1]);
    const e = await c.query<{ id: string }>(
      `insert into journal_entries (administration_id, entry_no, date, vat_date, description, source_type, ledger_import_id, created_via) values ($1, 777, make_date($2, 1, 1), make_date($2, 1, 1), 'Beginbalans', 'opening_balance', $3, 'ui') returning id`,
      [t.administrationId, year, li.rows[0]!.id]);
    await c.query('insert into journal_lines (administration_id, entry_id, line_no, ledger_account_id, amount_cents) values ($1, $2, 1, $3, 100), ($1, $2, 2, $4, -100)', [t.administrationId, e.rows[0]!.id, await accountId(t.administrationId, '1000'), await accountId(t.administrationId, '0500')]);
    await c.query('set constraints all immediate');
    await c.query('rollback');
    await c.query('begin');
  });

  it('a closed year, or a year before it', async () => {
    const t = await createTenant('Start in gesloten jaar');
    await updateAdministration(t.ctx, { bookkeepingStartDate: '2025-01-01' });
    expect(await startIn(t, 2025)).toBeUndefined();
    for (const quarter of [1, 2, 3, 4]) await closeVatQuarter(t.ctx, { year: 2025, quarter });
    await closeFiscalYear(t.ctx, { year: 2025 });
    expect((await startIn(t, 2025))?.message).toMatch(/Period of 2025-01-01 is closed/);
    expect((await startIn(t, 2024))?.message).toMatch(/lies before a closed fiscal year/);
  });

  it('a year that has not begun', async () => {
    const t = await createTenant('Start in de toekomst');
    const next = Number(today().slice(0, 4)) + 1;
    expect(await startIn(t, next - 1)).toBeUndefined();
    for (const year of [next, 2101]) expect((await startIn(t, year))?.message).toMatch(new RegExp(`Opening balance refused: ${year - 1} is not over`));
  });
});

describe('a start that was made', () => {
  let S: Tenant;
  let importId: string;
  let invoice: string;
  let purchase: string;
  let entryId: string;

  beforeAll(async () => {
    // The same helper statements also make a good start: the refusals above are about what is wrong in them.
    const ok = await attempt(async (c) => {
      const id = await start(c);
      const s = await sale(c, id);
      const b = await bill(c, id);
      await entry(c, id, [{ account: '1100', cents: 12100, sale: s }, { account: '1600', cents: -5000, purchase: b }, { account: '0500', cents: -7100 }]);
      await c.query('set constraints all immediate');
      await c.query('rollback');
      await c.query('begin');
    });
    expect(ok).toBeUndefined();

    S = await createTenant('Start vast');
    const r = await startWith(S.ctx, 2025, { '1000': 1000, '1100': 12100, '1600': -12100, '0500': -1000 }, { sales: [typedInvoice('V-1', 12100)], purchases: [typedInvoice('I-1', 12100, { contactName: 'Leverancier' })] });
    importId = r.ledgerImportId;
    entryId = r.journalEntryId;
    invoice = (await asOwner<{ id: string }>('select id from sales_invoices where administration_id = $1', [S.administrationId])).rows[0]!.id;
    purchase = (await asOwner<{ id: string }>('select id from purchase_documents where administration_id = $1', [S.administrationId])).rows[0]!.id;
    T = S;
    account = Object.fromEntries(await Promise.all(Object.keys(account).map(async (c) => [c, await accountId(S.administrationId, c)])));
    contact = (await asOwner<{ id: string }>('select id from contacts where administration_id = $1 limit 1', [S.administrationId])).rows[0]!.id;
  });

  it.each<[string, RegExp, (c: pg.Client) => Promise<unknown>]>([
    ['changing the start', /permission denied|immutable|not allowed|append-only/i, (c) => c.query('update ledger_imports set fiscal_year = 2023 where id = $1', [importId])],
    ['removing the start', /permission denied|immutable|not allowed|append-only/i, (c) => c.query('delete from ledger_imports where id = $1', [importId])],
    ['changing the entry', /permission denied|immutable|not allowed|append-only/i, (c) => c.query(`update journal_entries set date = '2025-02-01' where id = $1`, [entryId])],
    ['adding a line', /./, (c) => c.query('insert into journal_lines (administration_id, entry_id, line_no, ledger_account_id, amount_cents) values ($1, $2, 90, $3, 1)', [S.administrationId, entryId, account['1000']])],
    ['a second start', /already has a ledger import/, (c) => start(c)],
    ['a later entry of the start', /only created by that import/, (c) => entry(c, importId, BALANCE)],
    ['a later invoice of the start', /import/i, (c) => sale(c, importId)],
    ['a later purchase of the start', /import/i, (c) => bill(c, importId)],
    ['a booking in the year before', /before the opening balance/, (c) => entry(c, null, BALANCE, { date: '2024-12-31', source: 'manual' })],
    ['a booking years before', /before the opening balance/, (c) => entry(c, null, BALANCE, { date: '2020-05-01', source: 'manual' })],
    ['a VAT date before the start', /VAT date 2024-12-31 lies before the opening balance/, (c) => entry(c, null, BALANCE, { vatDate: '2024-12-31', source: 'manual' })],
    ['a year close of the year before', /before the opening balance|closing/i, (c) => entry(c, null, BALANCE, { date: '2024-12-31', source: 'year_close' })],
    ...(['opening_balance', 'manual'] as const).map((source): [string, RegExp, (c: pg.Client) => Promise<unknown>] => [`a reversal of the opening entry as ${source}`, /source_ref_check|An opening balance cannot be reversed/, async (c) => {
      const id = (await c.query<{ id: string }>(`insert into journal_entries (administration_id, entry_no, date, vat_date, description, source_type, reverses_entry_id, created_via) values ($1, 9999, '2025-02-01', '2025-02-01', 'x', $3, $2, 'ui') returning id`, [S.administrationId, entryId, source])).rows[0]!.id;
      // The mirror image, so that only being a reversal of the start is wrong.
      await c.query(`insert into journal_lines (administration_id, entry_id, line_no, ledger_account_id, amount_cents, contact_id, sales_invoice_id, purchase_document_id) select administration_id, $2, line_no, ledger_account_id, -amount_cents, contact_id, sales_invoice_id, purchase_document_id from journal_lines where entry_id = $1`, [entryId, id]);
    }]),
    ['another total on the invoice', /./, (c) => c.query('update sales_invoices set subtotal_cents = 1, total_cents = 1, vat_cents = 0 where id = $1', [invoice])],
    ['removing the invoice', /./, (c) => c.query('delete from sales_invoices where id = $1', [invoice])],
    ['reversing the purchase', /purchase_documents_imported_check|import/i, (c) => c.query(`update purchase_documents set status = 'reversed' where id = $1`, [purchase])],
    ['removing the purchase', /./, (c) => c.query('delete from purchase_documents where id = $1', [purchase])],
  ])('%s is refused', async (_name, message, fn) => {
    expect((await attempt(async (c) => void (await fn(c))))?.message).toMatch(message);
  });

  it('is not visible for another administration, which cannot write into it either', async () => {
    const other = await createTenant('Start buren');
    let seen = -1;
    const err = await inAppTransaction(ctxOf(other), async (c) => {
      const r = await c.query('select id from ledger_imports union all select id from sales_invoices union all select id from purchase_documents');
      seen = r.rowCount ?? 0;
      await start(c);
    });
    expect(seen).toBe(0);
    expect(err?.message).toMatch(/outside the active administration|row-level security/);
  });

  it('an auditfile still works as before next to it, and takes no document of another kind', async () => {
    const x = await createTenant('Auditfile ernaast');
    const r = await importAuditfile(x.ctx);
    expect(r.result.entryCount).toBe(120);
    const row = await asOwner<{ format: string; document_id: string | null }>('select format, document_id from ledger_imports where administration_id = $1', [x.administrationId]);
    expect(row.rows[0]).toMatchObject({ format: 'xaf_4_0', document_id: r.preview.documentId });
  });
});
