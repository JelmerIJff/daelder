import '../helpers/storage';
import pg from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { closeFiscalYear, closeVatQuarter } from '../../src/services/closing';
import { reverseJournalEntry } from '../../src/services/journal';
import { accountId, asOwner, createTenant, inAppTransaction, ownerUrl, vatCodeId } from '../helpers/db';
import { importAuditfile } from '../helpers/ledger-import';
import { miniXaf } from '../helpers/mini-xaf';

// Migration 0047: what the database itself refuses before the first day of an imported auditfile, and what it lets
// through for an administration that has an entry there from before that rule.

type Tenant = Awaited<ReturnType<typeof createTenant>>;
type Entry = { date: string; vatDate?: string; source?: string; reverses?: string; lines?: [account: string, cents: number, vat?: 'base' | 'vat'][] };

async function withImport(name: string): Promise<Tenant> {
  const T = await createTenant(name);
  await importAuditfile(T.ctx, miniXaf({ startDate: '2025-02-15', endDate: '2025-11-30', opening: [['1300', 50000], ['0500', -50000]], txs: [] }), 'a.xaf');
  return T;
}

/** An entry straight into the tables; numbers from 1000 on, after the ones the services give out. */
async function insert(c: pg.Client, T: Tenant, e: Entry): Promise<string> {
  const r = await c.query<{ id: string }>(
    `insert into journal_entries (administration_id, entry_no, date, vat_date, description, source_type, reverses_entry_id, created_via)
     values ($1, (select greatest(999, max(entry_no)) + 1 from journal_entries where administration_id = $1), $2, $3, 'Test', $4, $5, 'ui') returning id`,
    [T.administrationId, e.date, e.vatDate ?? e.date, e.source ?? 'manual', e.reverses ?? null],
  );
  const v21 = await vatCodeId(T.administrationId, 'V21');
  for (const [i, [code, cents, vat]] of (e.lines ?? [['4900', 100], ['0520', -100]]).entries()) {
    await c.query(
      `insert into journal_lines (administration_id, entry_id, line_no, ledger_account_id, amount_cents, vat_code_id, vat_rubric, vat_component) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [T.administrationId, r.rows[0]!.id, i + 1, await accountId(T.administrationId, code), cents, vat ? v21 : null, vat ? '1a' : null, vat ?? null],
    );
  }
  return r.rows[0]!.id;
}

/** An entry before the import, as an administration can have from before the rule. In one transaction, as other test files use the table too. */
async function insertEarly(T: Tenant, e: Entry): Promise<string> {
  const c = new pg.Client({ connectionString: ownerUrl() });
  await c.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('app.administration_id', $1, true), set_config('app.user_id', $2, true)`, [T.administrationId, T.userId]);
    await c.query('alter table journal_entries disable trigger journal_entries_ledger_import');
    const id = await insert(c, T, e);
    await c.query('set constraints all immediate');
    await c.query('alter table journal_entries enable trigger journal_entries_ledger_import');
    await c.query('commit');
    return id;
  } finally {
    await c.end();
  }
}

describe('before the first day of an imported auditfile', () => {
  let T: Tenant;
  beforeAll(async () => {
    T = await withImport('Database voor de import');
  });
  const attempt = (e: Entry) => inAppTransaction({ userId: T.userId, administrationId: T.administrationId }, async (c) => void (await insert(c, T, e)));

  it.each<[string, Entry, RegExp]>([
    ['the day before', { date: '2025-02-14' }, /Date 2025-02-14 lies before the imported ledger history/],
    ['a year before', { date: '2024-02-14' }, /Date 2024-02-14 lies before the imported ledger history/],
    ['only the VAT date', { date: '2025-12-01', vatDate: '2025-02-14' }, /VAT date 2025-02-14 lies before the imported ledger history/],
    ['the first day of the import', { date: '2025-02-15' }, /holds imported ledger history/],
  ])('refuses an entry: %s', async (_, entry, message) => expect((await attempt(entry))?.message).toMatch(message));

  it('takes an entry on the day after the import', async () => expect(await attempt({ date: '2025-12-01' })).toBeUndefined());

  it('refuses the reversal there of an entry that is not there itself', async () => {
    const r = await asOwner<{ id: string }>(`select id from journal_entries where administration_id = $1 and date = '2025-12-01'`, [T.administrationId]);
    expect((await attempt({ date: '2025-02-14', reverses: r.rows[0]!.id, lines: [['4900', -100], ['0520', 100]] }))?.message).toMatch(/Date 2025-02-14 lies before the imported ledger history/);
  });
});

describe('with an entry there from before the rule', () => {
  it('takes the reversal of that entry, on its own date', async () => {
    const T = await withImport('Tegenboeken voor de import');
    const id = await insertEarly(T, { date: '2024-12-31' });
    expect(await reverseJournalEntry(T.ctx, { entryId: id, date: '2024-12-31' })).toMatchObject({ entryNo: expect.any(Number) });
  });

  it('takes the closing of its VAT quarter and of its year, and the imported year closes after it', async () => {
    const T = await withImport('Afsluiten voor de import');
    await insertEarly(T, { date: '2024-12-31', lines: [['1100', 12100], ['8000', -10000, 'base'], ['1500', -2100, 'vat']] });
    expect(await closeVatQuarter(T.ctx, { year: 2024, quarter: 4 })).toMatchObject({ payableCents: 2100, journalEntryId: expect.any(String) });
    expect(await closeFiscalYear(T.ctx, { year: 2024 })).toMatchObject({ resultCents: 10000, journalEntryId: expect.any(String) });
    await closeVatQuarter(T.ctx, { year: 2025, quarter: 4 });
    expect(await closeFiscalYear(T.ctx, { year: 2025 })).toMatchObject({ year: 2025 });
  });
});
